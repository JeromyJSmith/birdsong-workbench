// plots.js — Canvas2D plotting for Birdsong Workbench.
// Browser-native only: no libraries, no WebGL. All drawing is event-driven
// (nothing here runs a continuous animation loop).

import {
  pitchColor, PITCH_MIN_HZ, PITCH_MAX_HZ, NEUTRAL_COLOR, pulseState, pulseRadius, advancePulseClock, anyPulse,
  lastAtOrBefore, isVoicedHz, binIndex, BINS_PER_OCTAVE,
} from './tones.js';

/* ------------------------------------------------------------------ helpers */

export const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function trimZeros(s) {
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}
/** "4.2 kHz" / "820 Hz" / "—" */
export function fmtHz(v) {
  if (!isNum(v)) return '—';
  return Math.abs(v) >= 1000 ? `${trimZeros((v / 1000).toFixed(2))} kHz` : `${Math.round(v)} Hz`;
}
/** Compact axis tick: "500", "2k", "10k". */
export function fmtHzTick(v) {
  return v >= 1000 ? `${trimZeros((v / 1000).toFixed(1))}k` : `${Math.round(v)}`;
}
export function fmtSec(v, digits = 2) {
  return isNum(v) ? `${v.toFixed(digits)} s` : '—';
}
export function fmtFixed(v, digits) {
  return isNum(v) ? v.toFixed(digits) : '—';
}

/** Read colours/fonts from the CSS custom properties so CSS stays the source of truth. */
export function readTheme(root = document.documentElement) {
  const cs = getComputedStyle(root);
  const g = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  return {
    ink: g('--ink-1', '#0b1411'),
    ink0: g('--ink-0', '#070d0b'),
    line: g('--line', '#1c2d26'),
    lineStrong: g('--line-strong', '#2b4338'),
    text: g('--text', '#d8e3da'),
    muted: g('--muted', '#8fa498'),
    faint: g('--faint', '#5d7367'),
    lime: g('--lime', '#d3ee86'),
    limeDim: g('--lime-dim', '#7da25a'),
    amber: g('--amber', '#f4b53f'),
    mist: g('--mist', '#a9c9d6'),
    mono: g('--font-mono', 'ui-monospace, Menlo, Consolas, monospace'),
  };
}

/** Size the canvas backing store to its CSS box and return a ready context. */
function fit(canvas) {
  const r = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width));
  const h = Math.max(1, Math.round(r.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const bw = Math.round(w * dpr);
  const bh = Math.round(h * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h, dpr };
}

function monoFont(theme, px, weight = 400) {
  return `${weight} ${px}px ${theme.mono}`;
}

const TIME_STEPS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
function timeTicks(t0, t1, pxWidth, targetPx = 84) {
  const span = Math.max(1e-6, t1 - t0);
  const raw = span / Math.max(1, pxWidth / targetPx);
  const step = TIME_STEPS.find((s) => s >= raw) || TIME_STEPS[TIME_STEPS.length - 1];
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
  const out = [];
  for (let t = Math.ceil(t0 / step - 1e-9) * step; t <= t1 + 1e-9; t += step) out.push({ t, label: t.toFixed(decimals) });
  return out;
}

/* ------------------------------------------------------------ 3D feature map */

const BOX_EDGES = [
  [[-1, -1, -1], [1, -1, -1]], [[-1, 1, -1], [1, 1, -1]], [[-1, -1, 1], [1, -1, 1]], [[-1, 1, 1], [1, 1, 1]],
  [[-1, -1, -1], [-1, 1, -1]], [[1, -1, -1], [1, 1, -1]], [[-1, -1, 1], [-1, 1, 1]], [[1, -1, 1], [1, 1, 1]],
  [[-1, -1, -1], [-1, -1, 1]], [[1, -1, -1], [1, -1, 1]], [[-1, 1, -1], [-1, 1, 1]], [[1, 1, -1], [1, 1, 1]],
];
const CAMERA_DISTANCE = 3.6;
const DEFAULT_VIEW = { yaw: -0.65, pitch: 0.38, zoom: 1 };
/** Quiet camera angle presets (zoom is left alone). Pitch is clamped to +-1.45 rad by orbit(). */
export const CAMERA_PRESETS = {
  perspective: { yaw: DEFAULT_VIEW.yaw, pitch: DEFAULT_VIEW.pitch },
  front: { yaw: 0, pitch: 0 },
  top: { yaw: 0, pitch: 1.45 },
  side: { yaw: Math.PI / 2, pitch: 0 },
};

/* -------------------------------------------------------------------- comet */

/** PCA comet: the tail spans about this many recent *pitch changes* (visual grouping, not note/syllable detection). */
export const COMET_CHANGES = 5;
/** Hard cap on the tail's age in *source* seconds, so a held note or silence never leaves old lines behind. */
export const COMET_MAX_AGE_S = 1.5;
/** A tail is never shorter than this (source s) while frames exist, so a very fast trill still draws a visible path. */
export const COMET_MIN_TAIL_S = 0.3;
/** Hard cap on drawn tail segments, however dense the analysis frames are (real frames are skipped evenly, never invented). */
export const COMET_MAX_SEGMENTS = 160;
/** A forward jump larger than this between two clock updates is a seek, not playback: the tail restarts. */
export const COMET_JUMP_S = 0.25;
/** Debounce: F0 must leave its current semitone band by this many semitones ... */
export const COMET_HYST_SEMITONES = 0.5;
/** ... and at least this many voiced frames in a row must agree on the new pitch (within COMET_AGREE_SEMITONES) ... */
export const COMET_MIN_FRAMES = 2;
export const COMET_AGREE_SEMITONES = 1.5;
/** ... with at most this much unvoiced time between them (source s), before it counts as a change. */
export const COMET_CAND_GAP_S = 0.25;

/** Median positive step of a sorted time axis (0 if none). */
function medianStep(times) {
  const d = [];
  const n = times ? times.length : 0;
  for (let i = 1; i < n; i++) if (isNum(times[i]) && isNum(times[i - 1]) && times[i] > times[i - 1]) d.push(times[i] - times[i - 1]);
  if (!d.length) return 0;
  d.sort((a, b) => a - b);
  return d[d.length >> 1];
}
/** Largest step between neighbouring frames that is still one continuous stretch of analysis. */
export const cometGapS = (times) => Math.max(0.1, 3 * medianStep(times));

/**
 * Frame indices where the estimated pitch visibly moved to another fixed semitone band (tones.js binIndex).
 * Only confident voiced F0 counts; unvoiced / null / NaN / 0 frames are not a pitch and never create a change.
 * Debounce: the pitch must be outside the current band by hysteresisSt, and minFrames voiced frames in a row must
 * agree on the new pitch (within agreeSt, unvoiced stretches up to candGapS allowed between them). Any voiced frame
 * back inside the band cancels the pending change, so jitter around a band edge cannot burn through the tail.
 * A change is stamped at the first frame that left the band. This groups the *drawing* only; it is not syllable or
 * musical-note detection.
 */
export function pitchChangeFrames(times, f0, {
  hysteresisSt = COMET_HYST_SEMITONES, minFrames = COMET_MIN_FRAMES, agreeSt = COMET_AGREE_SEMITONES, candGapS = COMET_CAND_GAP_S,
} = {}) {
  const out = [];
  const n = Math.min(times ? times.length : 0, f0 ? f0.length : 0);
  let cur = null;      // committed semitone band
  let cand = null;     // pending change: { first, last, st, count }
  for (let i = 0; i < n; i++) {
    const f = f0[i];
    if (!isVoicedHz(f) || !isNum(times[i])) continue; // not a pitch: neither a change nor a cancel
    const st = BINS_PER_OCTAVE * Math.log2(f / PITCH_MIN_HZ);
    if (cur === null) { cur = binIndex(f); continue; }
    if (st >= cur - hysteresisSt && st < cur + 1 + hysteresisSt) { cand = null; continue; }
    if (cand && times[i] - times[cand.last] <= candGapS && Math.abs(st - cand.st) <= agreeSt) { cand.last = i; cand.count++; cand.st = st; }
    else cand = { first: i, last: i, st, count: 1 };
    if (cand.count >= minFrames) { out.push(cand.first); cur = binIndex(f); cand = null; }
  }
  return out;
}

/**
 * Frames of the comet at source time t: { head, idx, startT } with idx = [head, …older] (newest first, only real
 * frames of the recording, none after t). The tail reaches back to the frame before the COMET_CHANGES-th most recent
 * pitch change (given as frame indices in `changes`), but never less than minTailS, never more than maxAgeS of source
 * time, and never before floorT (where playback resumed or was last sought to). It stops at gaps in the frames.
 * If more than maxSegments frames fall in that span, real frames are skipped evenly (head always kept).
 * idx = [] when there is nothing to draw (no data, t beyond the last frame by more than a gap, non-finite input).
 */
export function cometTrail(times, t, {
  changes = [], nChanges = COMET_CHANGES, maxAgeS = COMET_MAX_AGE_S, minTailS = COMET_MIN_TAIL_S,
  floorT = -Infinity, maxSegments = COMET_MAX_SEGMENTS, gapS = cometGapS(times),
} = {}) {
  const none = { head: -1, idx: [], startT: NaN };
  if (!times || !times.length || !isNum(t)) return none;
  const head = lastAtOrBefore(times, t);
  if (head < 0 || !isNum(times[head]) || t - times[head] > gapS) return none;
  // newest-first: the nChanges-th most recent change at or before the head
  let k = -1, lo = 0, hi = changes.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (changes[mid] <= head) { k = mid; lo = mid + 1; } else hi = mid - 1; }
  const kth = k - (nChanges - 1);
  let startT = -Infinity;
  if (kth >= 0) { const c = changes[kth]; startT = isNum(times[c - 1]) ? times[c - 1] : times[c]; }
  startT = Math.min(startT, t - minTailS);                 // never a stub
  startT = Math.max(startT, t - maxAgeS, isNum(floorT) ? floorT : -Infinity); // never old, never before the seek/resume point
  const all = [head];
  for (let i = head - 1; i >= 0; i--) {
    const ti = times[i];
    if (!isNum(ti) || ti < startT || ti > t) break;
    if (!(times[i + 1] - ti <= gapS)) break;
    all.push(i);
  }
  let idx = all;
  if (all.length > maxSegments + 1) { // even decimation of real frames, head kept
    idx = [];
    const step = (all.length - 1) / maxSegments;
    for (let j = 0; j < maxSegments; j++) idx.push(all[Math.round(j * step)]);
    idx.push(all[all.length - 1]);
  }
  return { head, idx, startT };
}

/** Tail look at a given age; the tail spans spanS (head = age 0, oldest end = spanS): opacity and width taper to 0. */
export function cometLook(age, spanS = COMET_MAX_AGE_S) {
  const u = clamp(1 - age / Math.max(1e-6, spanS), 0, 1);
  return { alpha: Math.min(1, 1.15 * u ** 1.35), width: 0.5 + 4.2 * u ** 1.5 };
}

/** The same colour with an alpha, for gradient stops ("hsl(h, s%, l%)" -> "hsla(h, s%, l%, a)"). Unknown formats pass through. */
export function colorAlpha(col, a) {
  const m = /^hsl\(([^)]*)\)$/.exec(col || '');
  return m ? `hsla(${m[1]}, ${clamp(a, 0, 1).toFixed(3)})` : col;
}

/**
 * Perspective-projected scatter with trajectory, drag orbit, wheel/pinch zoom,
 * nearest-point picking and keyboard orbit. Canvas2D only.
 *
 * opts.onPick(index)   — user clicked/tapped near a point (a frame index, or a node index in node mode)
 * opts.onStep(delta)   — keyboard "[" / "]" requested a frame step
 * opts.onCamera(name)  — 'custom' after a user orbit, 'perspective' after a reset (keeps a preset selector honest)
 */
export class FeatureMap {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.opts = opts;
    this.theme = readTheme();
    this.view = { ...DEFAULT_VIEW };
    this.n = 0;
    this.pts = new Float32Array(0);
    this.screen = new Float32Array(0);
    this.voiced = null;
    this.times = null;
    this.labels = null;
    this.active = -1;
    this.size = { w: 1, h: 1 };
    this._raf = 0;
    this._pointers = new Map();
    this._gesture = null;
    this.colors = null;      // per-point CSS colour (frame views)
    this.scales = null;      // per-point size multiplier (frame views)
    this.nodes = null;       // [{r, color, hits, label}] in tone-node mode (points are the nodes)
    this.trail = true;
    this.comet = false;      // PCA: short fading pitch-coloured comet instead of the permanent path
    this._cometGap = 0.1;
    this._cometHead = -1;
    this._cometChanges = [];  // frame indices of debounced pitch changes (PCA comet tail length)
    this.activeLabel = null;
    this.allHits = [];
    this.clock = { t: 0, floorT: 0, playing: false };
    this._pulsing = false;
    this.reducedMotion = !!globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', (e) => {
      this.reducedMotion = e.matches;
      this.requestDraw();
    });

    canvas.addEventListener('pointerdown', (e) => this._down(e));
    canvas.addEventListener('pointermove', (e) => this._move(e));
    canvas.addEventListener('pointerup', (e) => this._up(e));
    canvas.addEventListener('pointercancel', (e) => this._cancel(e));
    canvas.addEventListener('wheel', (e) => this._wheel(e), { passive: false });
    canvas.addEventListener('keydown', (e) => this._key(e));
    canvas.addEventListener('focus', () => this.requestDraw());
    canvas.addEventListener('blur', () => this.requestDraw());
  }

  /**
   * points: [[x,y,z]…]; voiced: boolean[]; times: number[] (seconds);
   * labels: {x,y,z: {name, lo?, hi?}}; uniform: one shared scale (PCA) vs per-axis.
   */
  setData({
    points, voiced = null, times = null, labels = null, uniform = false,
    colors = null, scales = null, nodes = null, trail = true, comet = false, activeLabel = null, allHits = [], f0 = null,
  }) {
    const n = points ? points.length : 0;
    this.n = n;
    this.voiced = voiced;
    this.times = times;
    this.labels = labels;
    this.colors = colors;
    this.scales = scales;
    this.nodes = nodes;
    this.comet = !!comet && !nodes;
    this.trail = !!trail && !nodes && !this.comet;
    this._cometGap = cometGapS(times);
    this._cometHead = -1;
    this._cometChanges = this.comet && times && f0 ? pitchChangeFrames(times, f0) : [];
    // a new data set / mode never inherits tail history: the comet starts from the current time
    if (this.comet) this.clock = { t: this.clock.t, floorT: this.clock.t, playing: this.clock.playing };
    this.activeLabel = activeLabel;
    this.allHits = allHits;
    this._pulsing = false;
    const mn = [Infinity, Infinity, Infinity];
    const mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) {
      const p = points[i];
      if (!Array.isArray(p)) continue;
      for (let k = 0; k < 3; k++) {
        const v = p[k];
        if (isNum(v)) {
          if (v < mn[k]) mn[k] = v;
          if (v > mx[k]) mx[k] = v;
        }
      }
    }
    const centre = [0, 0, 0];
    const half = [1, 1, 1];
    for (let k = 0; k < 3; k++) {
      if (mx[k] >= mn[k]) {
        centre[k] = (mx[k] + mn[k]) / 2;
        half[k] = (mx[k] - mn[k]) / 2 || 1;
      }
    }
    if (uniform) {
      const h = Math.max(...half.map((v, k) => (mx[k] >= mn[k] ? v : 0))) || 1;
      half[0] = half[1] = half[2] = h;
    }
    this.pts = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const p = Array.isArray(points[i]) ? points[i] : [];
      for (let k = 0; k < 3; k++) {
        const v = p[k];
        this.pts[i * 3 + k] = isNum(v) ? (v - centre[k]) / half[k] : NaN;
      }
    }
    this.screen = new Float32Array(n * 4);
    if (this.active >= n) this.active = -1;
    this.requestDraw();
  }

  setActive(index) {
    const next = Number.isInteger(index) && index >= 0 && index < this.n ? index : -1;
    if (next !== this.active) {
      this.active = next;
      this.requestDraw();
    }
  }

  resetView() {
    this.view = { ...DEFAULT_VIEW };
    this.opts.onCamera?.('perspective');
    this.requestDraw();
  }

  /** Jump to a named camera angle; zoom is preserved and the user can orbit afterwards. */
  setCamera(name) {
    const p = CAMERA_PRESETS[name];
    if (!p) return false;
    this.view.yaw = p.yaw;
    this.view.pitch = p.pitch;
    this.requestDraw();
    return true;
  }

  orbit(dyaw, dpitch) {
    this.view.yaw += dyaw;
    this.view.pitch = clamp(this.view.pitch + dpitch, -1.45, 1.45);
    this.opts.onCamera?.('custom');
    this.requestDraw();
  }

  /**
   * Playback clock (source/media time). Only schedules a redraw while a hit pulse is (or just was) visible;
   * the app's existing tick drives this, there is no timer or loop here.
   */
  setClock(t, playing) {
    const was = this.clock.playing;
    this.clock = advancePulseClock(this.clock, t, playing, this.comet ? COMET_JUMP_S : undefined);
    if (this.nodes && (this._pulsing || anyPulse(this.allHits, t, this.clock))) this.requestDraw();
    // comet: redraw per clock tick only while playing (plus the one draw that clears the tail on pause/seek)
    else if (this.comet && !this.reducedMotion && (this.clock.playing || was)) this.requestDraw();
  }

  /** Forget the comet's history from source time t on (any seek, however small; loop; mode change). Draws once. */
  resetComet(t = this.clock.t) {
    if (!this.comet) return;
    const c = isNum(t) ? t : this.clock.t;
    this.clock = { t: c, floorT: c, playing: this.clock.playing };
    this.requestDraw();
  }

  zoomBy(factor) {
    this.view.zoom = clamp(this.view.zoom * factor, 0.45, 4);
    this.requestDraw();
  }

  resize() {
    this.requestDraw();
  }

  requestDraw() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this.draw();
    });
  }

  /* -- interaction -- */
  _down(e) {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
    this.canvas.setPointerCapture?.(e.pointerId);
    this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this._pointers.size === 1) {
      this._gesture = { moved: 0, sx: e.clientX, sy: e.clientY, touch: e.pointerType !== 'mouse' };
    } else if (this._pointers.size === 2) {
      const [a, b] = [...this._pointers.values()];
      this._gesture = { pinch: Math.hypot(a.x - b.x, a.y - b.y), moved: 99 };
    }
  }

  _move(e) {
    const p = this._pointers.get(e.pointerId);
    if (!p || !this._gesture) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    if (this._pointers.size === 2 && this._gesture.pinch) {
      const [a, b] = [...this._pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d > 0) this.zoomBy(d / this._gesture.pinch);
      this._gesture.pinch = d;
      return;
    }
    if (this._pointers.size === 1) {
      this._gesture.moved += Math.abs(dx) + Math.abs(dy);
      if (this._gesture.moved > 5) this.orbit(dx * 0.008, dy * 0.008);
    }
  }

  _up(e) {
    const g = this._gesture;
    const had = this._pointers.delete(e.pointerId);
    this.canvas.releasePointerCapture?.(e.pointerId);
    if (had && g && g.moved <= 5 && this._pointers.size === 0) {
      const rect = this.canvas.getBoundingClientRect();
      const idx = this.pick(e.clientX - rect.left, e.clientY - rect.top, g.touch ? 26 : 16);
      if (idx >= 0) this.opts.onPick?.(idx);
    }
    if (this._pointers.size === 0) this._gesture = null;
  }

  _cancel(e) {
    this._pointers.delete(e.pointerId);
    if (this._pointers.size === 0) this._gesture = null;
  }

  _wheel(e) {
    if (!this.n) return;
    e.preventDefault();
    this.zoomBy(Math.exp(-e.deltaY * 0.0012));
  }

  _key(e) {
    const big = e.shiftKey ? 3 : 1;
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft': this.orbit(-0.08 * big, 0); break;
      case 'ArrowRight': this.orbit(0.08 * big, 0); break;
      case 'ArrowUp': this.orbit(0, -0.08 * big); break;
      case 'ArrowDown': this.orbit(0, 0.08 * big); break;
      case '+': case '=': this.zoomBy(1.15); break;
      case '-': case '_': this.zoomBy(1 / 1.15); break;
      case '0': case 'Home': this.resetView(); break;
      case '[': this.opts.onStep?.(-1); break;
      case ']': this.opts.onStep?.(1); break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  }

  /** Nearest projected point within `radius` CSS px, or -1. Uses the last drawn projection. */
  pick(px, py, radius = 16) {
    let best = -1;
    let bestD = radius * radius;
    if (this.nodes) {
      // nodes are discs: nearest edge wins, within a small slack outside the disc
      let bestE = Infinity;
      for (let i = 0; i < this.n; i++) {
        const sx = this.screen[i * 4];
        if (!Number.isFinite(sx)) continue;
        const e = Math.hypot(sx - px, this.screen[i * 4 + 1] - py) - this.nodes[i].r;
        if (e <= radius * 0.5 && e < bestE) { bestE = e; best = i; }
      }
      return best;
    }
    for (let i = 0; i < this.n; i++) {
      const sx = this.screen[i * 4];
      if (!Number.isFinite(sx)) continue;
      const dx = sx - px;
      const dy = this.screen[i * 4 + 1] - py;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  /* -- drawing -- */
  _projector(w, h) {
    const { yaw, pitch, zoom } = this.view;
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const f = 1.25 * Math.min(w * 0.85, h) * zoom;
    return (x, y, z, out) => {
      const x1 = x * cy + z * sy;
      const z1 = -x * sy + z * cy;
      const y1 = y * cp - z1 * sp;
      const z2 = y * sp + z1 * cp;
      const k = f / (CAMERA_DISTANCE - z2);
      out[0] = w / 2 + x1 * k;
      out[1] = h / 2 - y1 * k;
      out[2] = z2;
      out[3] = k;
    };
  }

  draw() {
    const t = this.theme;
    const { ctx, w, h } = fit(this.canvas);
    this.size = { w, h };
    const P = this._projector(w, h);
    const a = [0, 0, 0, 0];
    const b = [0, 0, 0, 0];
    const line = (p, q) => {
      P(p[0], p[1], p[2], a);
      P(q[0], q[1], q[2], b);
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
    };

    // floor grid (y = -1) and bounding box (PCA comet: very quiet, the tracer is the subject)
    const quiet = this.comet ? 0.45 : 1;
    ctx.lineWidth = 1;
    ctx.strokeStyle = t.line;
    ctx.globalAlpha = quiet;
    ctx.beginPath();
    for (let i = -4; i <= 4; i++) {
      const v = i / 4;
      line([v, -1, -1], [v, -1, 1]);
      line([-1, -1, v], [1, -1, v]);
    }
    ctx.stroke();
    ctx.strokeStyle = t.lineStrong;
    ctx.globalAlpha = this.comet ? 0.35 : 1;
    ctx.beginPath();
    for (const [p, q] of BOX_EDGES) line(p, q);
    ctx.stroke();
    ctx.globalAlpha = this.comet ? 0.5 : 1;

    // axes along the three front-bottom edges
    const axes = [
      { from: [-1, -1, -1], to: [1, -1, -1], key: 'x' },
      { from: [-1, -1, -1], to: [-1, 1, -1], key: 'y' },
      { from: [-1, -1, -1], to: [-1, -1, 1], key: 'z' },
    ];
    ctx.strokeStyle = t.limeDim;
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    for (const ax of axes) line(ax.from, ax.to);
    ctx.stroke();
    ctx.font = monoFont(t, 11);
    ctx.textBaseline = 'middle';
    const centre = [0, 0, 0, 0];
    P(0, 0, 0, centre);
    let loRow = 0; // the three axis minimums share one corner: stack them so the text never overprints
    for (const ax of axes) {
      const lab = this.labels?.[ax.key];
      if (!lab) continue;
      P(ax.to[0], ax.to[1], ax.to[2], b);
      this._label(ctx, `${ax.key} ${lab.name || ''}${lab.hi ? ` ${lab.hi}` : ''}`.trim(), b[0], b[1], b[0] - centre[0], b[1] - centre[1], t.text);
      if (lab.lo) {
        P(ax.from[0], ax.from[1], ax.from[2], a);
        this._label(ctx, lab.lo, a[0], a[1] + 12 * loRow, a[0] - centre[0], a[1] - centre[1], t.muted);
        loRow++;
      }
    }

    ctx.globalAlpha = 1;
    // project all points
    const n = this.n;
    const out = [0, 0, 0, 0];
    const order = [];
    for (let i = 0; i < n; i++) {
      const x = this.pts[i * 3], y = this.pts[i * 3 + 1], z = this.pts[i * 3 + 2];
      if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
        this.screen[i * 4] = NaN;
        continue;
      }
      P(x, y, z, out);
      this.screen[i * 4] = out[0];
      this.screen[i * 4 + 1] = out[1];
      this.screen[i * 4 + 2] = out[2];
      this.screen[i * 4 + 3] = out[3];
      order.push(i);
    }

    // trajectory: dim whole path, brighter for the part played so far
    const strokePath = (from, to) => {
      ctx.beginPath();
      let open = false;
      for (let i = from; i <= to && i < n; i++) {
        const sx = this.screen[i * 4];
        if (!Number.isFinite(sx)) { open = false; continue; }
        if (!open) { ctx.moveTo(sx, this.screen[i * 4 + 1]); open = true; } else ctx.lineTo(sx, this.screen[i * 4 + 1]);
      }
      ctx.stroke();
    };
    // comet: about COMET_CHANGES recent pitch changes (capped by source age), real frames, never a whole-recording path
    let comet = null;
    if (this.comet && this.clock.playing && !this.reducedMotion) {
      const ct = cometTrail(this.times, this.clock.t, { changes: this._cometChanges, floorT: this.clock.floorT, gapS: this._cometGap });
      if (ct.head >= 0 && Number.isFinite(this.screen[ct.head * 4])) comet = ct;
    }
    this._cometHead = comet ? comet.head : -1;
    if (this.trail) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = t.lime;
      ctx.globalAlpha = 0.16;
      strokePath(0, n - 1);
      if (this.active > 0) {
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = 1.25;
        strokePath(0, this.active);
      }
    }

    // points, far to near
    order.sort((i, j) => this.screen[i * 4 + 2] - this.screen[j * 4 + 2]);
    const scale0 = 1.25 * Math.min(w, h) * this.view.zoom / CAMERA_DISTANCE;
    ctx.fillStyle = t.lime;
    let pulsing = false;
    if (this.nodes) {
      // tone nodes: area = voiced time (fixed by the model), pulse = hit at the playback clock
      const clk = this.clock;
      for (const i of order) {
        const nd = this.nodes[i];
        const depth = clamp((this.screen[i * 4 + 2] + 1.75) / 3.5, 0, 1);
        const sx = this.screen[i * 4], sy = this.screen[i * 4 + 1];
        const ps = pulseState(nd.hits, clk.t, { playing: clk.playing, floorT: clk.floorT, reducedMotion: this.reducedMotion });
        if (ps.flash) pulsing = true;
        const r = pulseRadius(nd.r, ps.amount);
        ctx.fillStyle = nd.color;
        ctx.strokeStyle = nd.color;
        ctx.globalAlpha = 0.34 + 0.4 * depth + 0.2 * ps.amount;
        ctx.beginPath();
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 0.55 + 0.4 * depth;
        ctx.lineWidth = 1.25;
        ctx.stroke();
        if (ps.amount > 0) {
          ctx.globalAlpha = 0.5 * ps.amount;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(sx, sy, r + 3 + 9 * (1 - ps.amount), 0, Math.PI * 2);
          ctx.stroke();
        } else if (ps.flash) { // reduced motion: static highlight, no size change
          ctx.globalAlpha = 0.9;
          ctx.strokeStyle = t.text;
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(sx, sy, r + 3, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
      // centre-frequency labels on the largest few nodes
      ctx.font = monoFont(t, 10.5);
      ctx.textBaseline = 'middle';
      ctx.fillStyle = t.text;
      for (const i of order) {
        const nd = this.nodes[i];
        if (!nd.label) continue;
        const sx = this.screen[i * 4], sy = this.screen[i * 4 + 1];
        const tw = ctx.measureText(nd.label).width;
        ctx.textAlign = 'left';
        ctx.fillText(nd.label, clamp(sx - tw / 2, 4, w - 4 - tw), clamp(sy - nd.r - 8, 8, h - 8));
      }
    } else {
      let lastFill = '';
      for (const i of order) {
        const depth = clamp((this.screen[i * 4 + 2] + 1.75) / 3.5, 0, 1); // 0 far .. 1 near
        const voiced = this.voiced ? !!this.voiced[i] : true;
        const k = this.screen[i * 4 + 3] / scale0;
        const r = clamp(2.1 * k, 1.1, 4.6) * (voiced ? 1 : 0.7) * (this.scales ? this.scales[i] : 1);
        const fill = this.colors ? this.colors[i] : t.lime;
        if (fill !== lastFill) { ctx.fillStyle = fill; lastFill = fill; }
        ctx.globalAlpha = (0.28 + 0.65 * depth) * (voiced ? 1 : 0.4) * (this.comet ? 0.36 : 1);
        ctx.beginPath();
        ctx.arc(this.screen[i * 4], this.screen[i * 4 + 1], r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    this._pulsing = pulsing;

    if (this.comet) {
      // PCA: glowing orb + tapered connected tracer; no ring, drop line or start/end markers (other modes keep theirs)
      const col = (i) => (this.colors && this.colors[i]) || NEUTRAL_COLOR;
      if (comet) {
        const ct = this.clock.t;
        const span = Math.max(COMET_MIN_TAIL_S * 0.5, ct - comet.startT);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        for (let k = comet.idx.length - 1; k >= 1; k--) { // oldest segment first, newest on top
          const a2 = comet.idx[k], b2 = comet.idx[k - 1];
          const xa = this.screen[a2 * 4], xb = this.screen[b2 * 4];
          if (!Number.isFinite(xa) || !Number.isFinite(xb)) continue;
          const look = cometLook(ct - (this.times[a2] + this.times[b2]) / 2, span);
          if (look.alpha <= 0.01) continue;
          ctx.globalAlpha = look.alpha;
          ctx.lineWidth = look.width;
          ctx.strokeStyle = col(b2);
          ctx.beginPath();
          ctx.moveTo(xa, this.screen[a2 * 4 + 1]);
          ctx.lineTo(xb, this.screen[b2 * 4 + 1]);
          ctx.stroke();
        }
        ctx.lineCap = 'butt';
        ctx.lineJoin = 'miter';
      }
      const hi = comet ? comet.head : this.active;
      if (hi >= 0 && Number.isFinite(this.screen[hi * 4])) {
        const hx = this.screen[hi * 4], hy = this.screen[hi * 4 + 1];
        const c = col(hi);
        const voicedHead = this.voiced ? !!this.voiced[hi] : true;
        ctx.save();
        if (!this.reducedMotion) { // soft pitch-coloured halo (radial gradient; no shadowBlur)
          const R = voicedHead ? 21 : 15;
          const g = ctx.createRadialGradient(hx, hy, 0, hx, hy, R);
          g.addColorStop(0, colorAlpha(c, voicedHead ? 0.9 : 0.5));
          g.addColorStop(0.4, colorAlpha(c, voicedHead ? 0.4 : 0.2));
          g.addColorStop(1, colorAlpha(c, 0));
          ctx.globalAlpha = 1;
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(hx, hy, R, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.globalAlpha = 1; // solid core
        ctx.fillStyle = c;
        ctx.beginPath();
        ctx.arc(hx, hy, this.reducedMotion ? 5 : 6.8, 0, Math.PI * 2);
        ctx.fill();
        if (!this.reducedMotion) { // small near-white hot centre
          const g2 = ctx.createRadialGradient(hx, hy, 0, hx, hy, 3.4);
          g2.addColorStop(0, 'rgba(255,255,255,0.95)');
          g2.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.fillStyle = g2;
          ctx.beginPath();
          ctx.arc(hx, hy, 3.4, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
        const text = this.activeLabel ? this.activeLabel(hi) : this.times && isNum(this.times[hi]) ? `${this.times[hi].toFixed(2)} s` : '';
        if (text) { // small, quiet current time
          ctx.font = monoFont(t, 10.5);
          ctx.textBaseline = 'middle';
          const off = 16;
          const right = hx + off + ctx.measureText(text).width > w - 4;
          ctx.textAlign = right ? 'right' : 'left';
          ctx.globalAlpha = 0.8;
          ctx.fillStyle = t.muted;
          ctx.fillText(text, hx + (right ? -off : off), clamp(hy - 10, 8, h - 8));
          ctx.textAlign = 'left';
          ctx.globalAlpha = 1;
        }
      }
    }

    // start / end markers (not on the PCA comet view)
    ctx.font = monoFont(t, 10.5);
    if (order.length && !this.nodes && !this.comet) {
      this._marker(ctx, order.includes(0) ? 0 : order[0], 'start', t.muted);
      const last = n - 1;
      if (Number.isFinite(this.screen[last * 4])) this._marker(ctx, last, 'end', t.muted);
    }

    // active frame: drop line to the floor + ring (every mode except the PCA comet, which draws its own orb)
    const ai = this.comet ? -1 : this.active;
    if (ai >= 0 && Number.isFinite(this.screen[ai * 4])) {
      const accent = t.amber;
      const x = this.pts[ai * 3], y = this.pts[ai * 3 + 1], z = this.pts[ai * 3 + 2];
      P(x, -1, z, b);
      const sx = this.screen[ai * 4], sy = this.screen[ai * 4 + 1];
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      ctx.globalAlpha = 0.55;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(b[0], b[1]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.fillStyle = accent;
      ctx.beginPath();
      const nr = this.nodes ? this.nodes[ai].r : 0;
      ctx.arc(sx, sy, this.nodes ? 3 : 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(sx, sy, this.nodes ? nr + 5 : 9, 0, Math.PI * 2);
      ctx.stroke();
      const text = this.activeLabel ? this.activeLabel(ai) : this.times && isNum(this.times[ai]) ? `${this.times[ai].toFixed(2)} s` : '';
      if (text) {
        const off = (this.nodes ? nr + 5 : 9) + 4;
        ctx.font = monoFont(t, 11, 600);
        ctx.textBaseline = 'middle';
        const right = sx + off + ctx.measureText(text).width > w - 4;
        ctx.textAlign = right ? 'right' : 'left';
        ctx.fillStyle = accent;
        ctx.fillText(text, sx + (right ? -off : off), clamp(sy - off + 2, 8, h - 8));
        ctx.textAlign = 'left';
      }
    }

    if (document.activeElement === this.canvas) {
      ctx.strokeStyle = t.amber;
      ctx.lineWidth = 2;
      ctx.strokeRect(1, 1, w - 2, h - 2);
    }
  }

  _label(ctx, text, x, y, dx, dy, color) {
    const len = Math.hypot(dx, dy) || 1;
    const ox = (dx / len) * 8;
    const oy = (dy / len) * 8;
    const right = dx < -2;
    const W = this.size.w;
    const gut = 4;
    const tw = Math.min(ctx.measureText(text).width, W - 2 * gut);
    // anchor so the whole string [x0, x0 + tw] stays inside the canvas
    const ax = x + ox;
    const x0 = clamp(right ? ax - tw : ax, gut, W - gut - tw);
    ctx.textAlign = 'left';
    ctx.fillStyle = color;
    ctx.fillText(text, x0, clamp(y + oy, 8, this.size.h - 8), W - 2 * gut);
  }

  _marker(ctx, i, text, color) {
    const sx = this.screen[i * 4], sy = this.screen[i * 4 + 1];
    if (!Number.isFinite(sx)) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    ctx.arc(sx, sy, 5.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.fillText(text, clamp(sx + 9, 2, this.size.w - 34), clamp(sy + 11, 8, this.size.h - 6));
    ctx.globalAlpha = 1;
  }
}

/** Compact absolute-pitch colour key: the same pitchColor() the map uses, 65 Hz .. 10 kHz on a log scale. */
export function drawPitchLegend(canvas, theme = readTheme()) {
  const { ctx, w, h } = fit(canvas);
  const x0 = 1, bw = Math.max(1, w - 2), bh = 7;
  const steps = Math.max(8, Math.min(96, bw));
  for (let i = 0; i < steps; i++) {
    const hz = PITCH_MIN_HZ * (PITCH_MAX_HZ / PITCH_MIN_HZ) ** ((i + 0.5) / steps);
    ctx.fillStyle = pitchColor(hz);
    ctx.fillRect(x0 + (i / steps) * bw, 1, bw / steps + 0.6, bh);
  }
  ctx.font = monoFont(theme, 10);
  ctx.textBaseline = 'top';
  ctx.fillStyle = theme.muted;
  ctx.strokeStyle = theme.lineStrong;
  const span = Math.log(PITCH_MAX_HZ / PITCH_MIN_HZ);
  for (const hz of [100, 300, 1000, 3000, 10000]) {
    const x = x0 + (Math.log(hz / PITCH_MIN_HZ) / span) * bw;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, bh + 1);
    ctx.lineTo(Math.round(x) + 0.5, bh + 4);
    ctx.stroke();
    ctx.textAlign = hz === PITCH_MAX_HZ ? 'right' : 'center';
    ctx.fillText(fmtHzTick(hz), hz === PITCH_MAX_HZ ? w - 1 : x, bh + 5);
  }
  void h;
}
export { NEUTRAL_COLOR };

/* ---------------------------------------------------------------- spectrogram */

// ink -> deep pine -> moss -> pale lime -> bone
const SPEC_STOPS = [
  [0.0, [8, 14, 12]],
  [0.25, [17, 52, 43]],
  [0.5, [62, 124, 90]],
  [0.75, [170, 212, 106]],
  [1.0, [242, 250, 205]],
];
const SPEC_LUT = (() => {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const v = i / 255;
    let s = 0;
    while (s < SPEC_STOPS.length - 2 && v > SPEC_STOPS[s + 1][0]) s++;
    const [v0, c0] = SPEC_STOPS[s];
    const [v1, c1] = SPEC_STOPS[s + 1];
    const f = clamp((v - v0) / (v1 - v0), 0, 1);
    for (let k = 0; k < 3; k++) lut[i * 3 + k] = c0[k] + (c1[k] - c0[k]) * f;
  }
  return lut;
})();

/**
 * Accept db as [freq][time] (BUILD.md) and tolerate [time][freq].
 * Returns {nt, nf, times, freqs, data: Float32Array(nf*nt, freq-major), floor, ceil, fmin, fmax} or null.
 */
export function normalizeSpectrogram(s) {
  if (!s || !Array.isArray(s.db) || !Array.isArray(s.time_s) || !Array.isArray(s.frequency_hz)) return null;
  const nt = s.time_s.length;
  const nf = s.frequency_hz.length;
  if (!nt || !nf || !s.db.length || !Array.isArray(s.db[0])) return null;
  const floor = isNum(s.floor_db) ? s.floor_db : -80;
  const ceil = isNum(s.ceiling_db) && s.ceiling_db > floor ? s.ceiling_db : floor + 80;
  let freqMajor;
  if (s.db.length === nf && s.db[0].length === nt) freqMajor = true;
  else if (s.db.length === nt && s.db[0].length === nf) freqMajor = false;
  else return null;
  const data = new Float32Array(nf * nt);
  for (let f = 0; f < nf; f++) {
    for (let i = 0; i < nt; i++) {
      const v = freqMajor ? s.db[f]?.[i] : s.db[i]?.[f];
      data[f * nt + i] = isNum(v) ? v : floor;
    }
  }
  const freqs = Float64Array.from(s.frequency_hz, (v) => (isNum(v) ? v : 0));
  const times = Float64Array.from(s.time_s, (v) => (isNum(v) ? v : 0));
  let fmin = freqs.find((v) => v > 0) || 1;
  let fmax = freqs[nf - 1];
  if (!(fmax > fmin)) fmax = fmin * 2;
  return { nt, nf, times, freqs, data, floor, ceil, fmin, fmax };
}

function nearestIndex(sorted, v) {
  let lo = 0, hi = sorted.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= v) lo = mid; else hi = mid;
  }
  return Math.abs(sorted[lo] - v) <= Math.abs(sorted[hi] - v) ? lo : hi;
}

const LEFT = 58;
const RIGHT = 14;
const WAVE_PAD_Y = 8;
const SPEC_TOP = 6;
const SPEC_BOTTOM = 36;
const FREQ_TICKS = [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
const AMP_STEPS = [1, 0.5, 0.25, 0.1, 0.05, 0.025, 0.01, 0.005, 0.0025, 0.001];

/** Waveform + logarithmic spectrogram sharing one time axis. */
export class Timeline {
  constructor({ wave, spec, stack }) {
    this.wave = wave;
    this.spec = spec;
    this.stack = stack;
    this.theme = readTheme();
    this.t0 = 0;
    this.t1 = 1;
    this.waveform = null;
    this.s = null; // normalized spectrogram
    this.f0 = null;
    this.events = [];
    this.showF0 = true;
    this.width = 1;
    this._off = null;
    this._offKey = '';
  }

  /**
   * d: {t0, t1, waveform, spectrogram, f0Times, f0Values, hop, events}
   * spectrogram is the raw result object; it is normalized here.
   */
  setData(d) {
    this.t0 = d.t0;
    this.t1 = d.t1 > d.t0 ? d.t1 : d.t0 + 1;
    this.waveform = d.waveform && Array.isArray(d.waveform.time_s) && d.waveform.time_s.length ? d.waveform : null;
    this.s = normalizeSpectrogram(d.spectrogram);
    this.f0 = d.f0Times && d.f0Values ? { times: d.f0Times, values: d.f0Values, hop: d.hop || 0 } : null;
    this.events = Array.isArray(d.events) ? d.events : [];
    this._offKey = '';
    this.draw();
  }

  clear() {
    this.waveform = null;
    this.s = null;
    this.f0 = null;
    this.events = [];
    this._offKey = '';
    this.draw();
  }

  setShowF0(on) {
    this.showF0 = !!on;
    this.draw();
  }

  resize() {
    this.draw();
  }

  get plotWidth() {
    return Math.max(1, this.width - LEFT - RIGHT);
  }

  /** CSS px from the stack's left edge. */
  xOf(t) {
    return LEFT + ((t - this.t0) / (this.t1 - this.t0)) * this.plotWidth;
  }

  timeAt(clientX) {
    const r = this.stack.getBoundingClientRect();
    const frac = (clientX - r.left - LEFT) / Math.max(1, r.width - LEFT - RIGHT);
    return this.t0 + clamp(frac, 0, 1) * (this.t1 - this.t0);
  }

  /** {t, hz?, db?} for a pointer position; hz/db only over the spectrogram plot area. */
  probe(clientX, clientY) {
    const t = this.timeAt(clientX);
    const out = { t };
    const s = this.s;
    if (!s) return out;
    const r = this.spec.getBoundingClientRect();
    const top = r.top + SPEC_TOP;
    const hgt = r.height - SPEC_TOP - SPEC_BOTTOM;
    if (clientY >= top && clientY <= top + hgt && hgt > 0) {
      const frac = (clientY - top) / hgt;
      const hz = Math.exp(Math.log(s.fmax) - frac * (Math.log(s.fmax) - Math.log(s.fmin)));
      out.hz = hz;
      const fi = nearestIndex(s.freqs, hz);
      const ti = nearestIndex(s.times, t);
      out.db = s.data[fi * s.nt + ti];
    }
    return out;
  }

  draw() {
    const w = this.wave.getBoundingClientRect().width;
    this.width = Math.max(1, Math.round(w));
    this._drawWave();
    this._drawSpec();
  }

  _timeGrid(ctx, ticks, top, bottom) {
    ctx.strokeStyle = this.theme.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const k of ticks) {
      const x = Math.round(this.xOf(k.t)) + 0.5;
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
    }
    ctx.stroke();
  }

  _drawWave() {
    const t = this.theme;
    const { ctx, w, h } = fit(this.wave);
    const ticks = timeTicks(this.t0, this.t1, this.plotWidth);
    const top = WAVE_PAD_Y;
    const bottom = h - WAVE_PAD_Y;
    const mid = (top + bottom) / 2;
    ctx.fillStyle = t.ink;
    ctx.fillRect(LEFT, 0, this.plotWidth, h);
    this._timeGrid(ctx, ticks, 0, h);

    const wf = this.waveform;
    let peak = 0;
    if (wf) {
      for (let i = 0; i < wf.time_s.length; i++) {
        const lo = wf.min?.[i], hi = wf.max?.[i];
        if (isNum(lo)) peak = Math.max(peak, Math.abs(lo));
        if (isNum(hi)) peak = Math.max(peak, Math.abs(hi));
      }
    }
    const ampMax = peak > 0 ? AMP_STEPS.filter((a) => a >= peak * 1.02).pop() || 1 : 1;
    const half = (bottom - top) / 2;

    // centre line + amplitude ticks
    ctx.strokeStyle = t.lineStrong;
    ctx.beginPath();
    ctx.moveTo(LEFT, Math.round(mid) + 0.5);
    ctx.lineTo(w - RIGHT, Math.round(mid) + 0.5);
    ctx.stroke();
    ctx.font = monoFont(t, 10.5);
    ctx.fillStyle = t.muted;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(`+${ampMax}`, LEFT - 6, top + 4);
    ctx.fillText('0', LEFT - 6, mid);
    ctx.fillText(`−${ampMax}`, LEFT - 6, bottom - 4);
    ctx.save();
    ctx.translate(10, mid);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillText('Amplitude (FS)', 0, 0);
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(LEFT, 0, this.plotWidth, h);
    ctx.clip();
    if (wf) {
      const n = wf.time_s.length;
      const colW = Math.max(1, (this.plotWidth / n) * 0.9);
      ctx.fillStyle = t.lime;
      ctx.globalAlpha = 0.85;
      for (let i = 0; i < n; i++) {
        const ti = wf.time_s[i], lo = wf.min?.[i], hi = wf.max?.[i];
        if (!isNum(ti) || !isNum(lo) || !isNum(hi)) continue;
        const yHi = mid - (clamp(hi, -ampMax, ampMax) / ampMax) * half;
        const yLo = mid - (clamp(lo, -ampMax, ampMax) / ampMax) * half;
        ctx.fillRect(this.xOf(ti) - colW / 2, yHi, colW, Math.max(1, yLo - yHi));
      }
      ctx.globalAlpha = 1;
    }
    // event proposals: thin strip along the bottom
    ctx.fillStyle = t.limeDim;
    for (const ev of this.events) {
      if (!isNum(ev.start_s) || !isNum(ev.end_s)) continue;
      const x0 = this.xOf(ev.start_s);
      const x1 = this.xOf(ev.end_s);
      ctx.fillRect(x0, h - 5, Math.max(2, x1 - x0), 3);
    }
    ctx.restore();

    if (!wf) {
      ctx.fillStyle = t.muted;
      ctx.textAlign = 'center';
      ctx.fillText('No waveform', LEFT + this.plotWidth / 2, mid);
    }
    ctx.strokeStyle = t.lineStrong;
    ctx.strokeRect(LEFT + 0.5, 0.5, this.plotWidth - 1, h - 1);
  }

  _buildSpecImage(ph) {
    const s = this.s;
    const key = `${s.nt}x${ph}`;
    if (this._off && this._offKey === key) return this._off;
    const off = this._off || document.createElement('canvas');
    off.width = s.nt;
    off.height = ph;
    const octx = off.getContext('2d');
    const img = octx.createImageData(s.nt, ph);
    const d = img.data;
    const lnMin = Math.log(s.fmin);
    const lnMax = Math.log(s.fmax);
    const range = s.ceil - s.floor || 1;
    for (let y = 0; y < ph; y++) {
      const hz = Math.exp(lnMax - ((y + 0.5) / ph) * (lnMax - lnMin));
      const row = nearestIndex(s.freqs, hz) * s.nt;
      for (let i = 0; i < s.nt; i++) {
        const k = clamp(Math.round(((s.data[row + i] - s.floor) / range) * 255), 0, 255) * 3;
        const o = (y * s.nt + i) * 4;
        d[o] = SPEC_LUT[k];
        d[o + 1] = SPEC_LUT[k + 1];
        d[o + 2] = SPEC_LUT[k + 2];
        d[o + 3] = 255;
      }
    }
    octx.putImageData(img, 0, 0);
    this._off = off;
    this._offKey = key;
    return off;
  }

  _drawSpec() {
    const t = this.theme;
    const { ctx, w, h, dpr } = fit(this.spec);
    const top = SPEC_TOP;
    const bottom = h - SPEC_BOTTOM;
    const ph = Math.max(1, bottom - top);
    const s = this.s;
    ctx.fillStyle = t.ink0;
    ctx.fillRect(LEFT, top, this.plotWidth, ph);

    if (s) {
      const img = this._buildSpecImage(Math.max(1, Math.round(ph * dpr)));
      const dt = s.nt > 1 ? (s.times[s.nt - 1] - s.times[0]) / (s.nt - 1) : this.t1 - this.t0;
      const x0 = this.xOf(s.times[0] - dt / 2);
      const x1 = this.xOf(s.times[s.nt - 1] + dt / 2);
      ctx.save();
      ctx.beginPath();
      ctx.rect(LEFT, top, this.plotWidth, ph);
      ctx.clip();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'low';
      ctx.drawImage(img, x0, top, Math.max(1, x1 - x0), ph);
      ctx.restore();
    } else {
      ctx.fillStyle = t.muted;
      ctx.font = monoFont(t, 11);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No spectrogram', LEFT + this.plotWidth / 2, top + ph / 2);
    }

    // grid + axes
    const ticks = timeTicks(this.t0, this.t1, this.plotWidth);
    ctx.globalAlpha = 0.35;
    this._timeGrid(ctx, ticks, top, bottom);
    ctx.globalAlpha = 1;
    ctx.font = monoFont(t, 10.5);
    ctx.textBaseline = 'top';
    ctx.textAlign = 'center';
    ctx.fillStyle = t.muted;
    for (const k of ticks) ctx.fillText(k.label, this.xOf(k.t), bottom + 5);
    ctx.fillText('Time (s, source timeline)', LEFT + this.plotWidth / 2, bottom + 19);

    if (s) {
      const lnMin = Math.log(s.fmin), lnMax = Math.log(s.fmax);
      const yOfHz = (hz) => top + ((lnMax - Math.log(hz)) / (lnMax - lnMin)) * ph;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.strokeStyle = t.text;
      ctx.globalAlpha = 0.14;
      ctx.beginPath();
      const shown = FREQ_TICKS.filter((f) => f > s.fmin * 1.04 && f < s.fmax * 0.98);
      for (const f of shown) {
        const y = Math.round(yOfHz(f)) + 0.5;
        ctx.moveTo(LEFT, y);
        ctx.lineTo(w - RIGHT, y);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = t.muted;
      for (const f of shown) ctx.fillText(fmtHzTick(f), LEFT - 6, yOfHz(f));
      ctx.save();
      ctx.translate(10, top + ph / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center';
      ctx.fillText('Frequency (Hz, log)', 0, 0);
      ctx.restore();

      // F0 trace (null = unvoiced = gap)
      if (this.showF0 && this.f0) {
        const { times, values, hop } = this.f0;
        ctx.save();
        ctx.beginPath();
        ctx.rect(LEFT, top, this.plotWidth, ph);
        ctx.clip();
        ctx.strokeStyle = t.mist;
        ctx.fillStyle = t.mist;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        let prev = -1;
        for (let i = 0; i < values.length; i++) {
          const v = values[i];
          if (!isNum(v) || v <= 0) { prev = -1; continue; }
          const x = this.xOf(times[i]);
          const y = yOfHz(clamp(v, s.fmin, s.fmax));
          const contiguous = prev >= 0 && times[i] - times[prev] <= (hop || 0.05) * 2.5;
          if (contiguous) ctx.lineTo(x, y); else ctx.moveTo(x, y);
          prev = i;
        }
        ctx.stroke();
        for (let i = 0; i < values.length; i++) {
          const v = values[i];
          if (isNum(v) && v > 0) ctx.fillRect(this.xOf(times[i]) - 1, yOfHz(clamp(v, s.fmin, s.fmax)) - 1, 2, 2);
        }
        ctx.restore();
      }

      // colour bar when there is room
      if (this.plotWidth > 520) {
        const bw = 90;
        const bx = w - RIGHT - bw - 48;
        const by = bottom + 21;
        const grad = ctx.createLinearGradient(bx, 0, bx + bw, 0);
        for (let i = 0; i <= 8; i++) {
          const k = Math.round((i / 8) * 255) * 3;
          grad.addColorStop(i / 8, `rgb(${SPEC_LUT[k]},${SPEC_LUT[k + 1]},${SPEC_LUT[k + 2]})`);
        }
        ctx.fillStyle = grad;
        ctx.fillRect(bx, by, bw, 6);
        ctx.fillStyle = t.muted;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${Math.round(s.floor)}`, bx - 4, by + 3);
        ctx.textAlign = 'left';
        ctx.fillText(`${Math.round(s.ceil)} dB`, bx + bw + 4, by + 3);
      }
    }
    ctx.strokeStyle = t.lineStrong;
    ctx.strokeRect(LEFT + 0.5, top + 0.5, this.plotWidth - 1, ph - 1);
  }
}

/* ----------------------------------------------------------------- histogram */

const H_LEFT = 46;
const H_RIGHT = 10;
const H_TOP = 14;
const H_BOTTOM = 40;

/** Bin-per-cell bar chart with real edge labels, markers and honest empty states. */
export class Histogram {
  constructor(canvas) {
    this.canvas = canvas;
    this.theme = readTheme();
    this.spec = null;
  }

  /**
   * spec: {edges, values, xLabel, yLabel, fmtEdge, empty: string|null,
   *        markers: [{value, label, kind:'now'|'ref'}]}
   */
  setData(spec) {
    this.spec = spec;
    this.draw();
  }

  resize() {
    this.draw();
  }

  draw() {
    const t = this.theme;
    const { ctx, w, h } = fit(this.canvas);
    const pw = Math.max(1, w - H_LEFT - H_RIGHT);
    const ph = Math.max(1, h - H_TOP - H_BOTTOM);
    ctx.fillStyle = t.ink;
    ctx.fillRect(H_LEFT, H_TOP, pw, ph);
    ctx.font = monoFont(t, 10.5);
    const s = this.spec;
    const edges = s?.edges;
    const vals = s?.values;
    const k = Array.isArray(vals) ? vals.length : 0;
    const valid = !!s && !s.empty && Array.isArray(edges) && edges.length === k + 1 && k > 0;

    ctx.strokeStyle = t.line;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < 4; i++) {
      const y = Math.round(H_TOP + (ph * i) / 4) + 0.5;
      ctx.moveTo(H_LEFT, y);
      ctx.lineTo(H_LEFT + pw, y);
    }
    ctx.stroke();

    if (!valid) {
      ctx.fillStyle = t.muted;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(s?.empty || 'No data', H_LEFT + pw / 2, H_TOP + ph / 2, pw - 12);
    } else {
      const v = vals.map((x) => (isNum(x) && x > 0 ? x : 0));
      const max = Math.max(...v, 0) || 1;
      const cell = pw / k;
      ctx.fillStyle = t.lime;
      ctx.globalAlpha = 0.85;
      for (let i = 0; i < k; i++) {
        const bh = (v[i] / max) * ph;
        if (bh <= 0) continue;
        ctx.fillRect(H_LEFT + i * cell + 0.5, H_TOP + ph - bh, Math.max(1, cell - 1), bh);
      }
      ctx.globalAlpha = 1;

      // y axis: 0 and max
      ctx.fillStyle = t.muted;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const fmtY = s.fmtY || ((x) => (Number.isInteger(x) ? String(x) : x.toPrecision(2)));
      ctx.fillText(fmtY(max), H_LEFT - 6, H_TOP + 6);
      ctx.fillText('0', H_LEFT - 6, H_TOP + ph);

      // x ticks at real bin edges
      const fmtE = s.fmtEdge || ((x) => String(Math.round(x * 100) / 100));
      const want = clamp(Math.floor(pw / 62), 2, 6);
      ctx.textBaseline = 'top';
      ctx.textAlign = 'center';
      ctx.strokeStyle = t.lineStrong;
      for (let j = 0; j < want; j++) {
        const idx = Math.round((j * k) / (want - 1));
        const x = H_LEFT + (idx / k) * pw;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, H_TOP + ph);
        ctx.lineTo(Math.round(x) + 0.5, H_TOP + ph + 4);
        ctx.stroke();
        ctx.fillStyle = t.muted;
        ctx.textAlign = j === 0 ? 'left' : j === want - 1 ? 'right' : 'center';
        ctx.fillText(fmtE(edges[idx]), clamp(x, H_LEFT, H_LEFT + pw), H_TOP + ph + 6);
      }

      // markers
      let row = 0;
      for (const m of s.markers || []) {
        if (!isNum(m.value)) continue;
        const pos = this._pos(edges, m.value);
        if (pos < 0) continue;
        const x = H_LEFT + pos * pw;
        ctx.strokeStyle = m.kind === 'now' ? t.amber : t.text;
        ctx.lineWidth = m.kind === 'now' ? 1.75 : 1;
        ctx.setLineDash(m.kind === 'now' ? [] : [4, 3]);
        ctx.beginPath();
        ctx.moveTo(x, H_TOP);
        ctx.lineTo(x, H_TOP + ph);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = m.kind === 'now' ? t.amber : t.text;
        ctx.textBaseline = 'top';
        const right = x > H_LEFT + pw * 0.65;
        ctx.textAlign = right ? 'right' : 'left';
        ctx.fillText(m.label, x + (right ? -4 : 4), H_TOP + 2 + row * 12, 120);
        row++;
      }
    }

    ctx.fillStyle = t.muted;
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'center';
    if (s?.xLabel) ctx.fillText(s.xLabel, H_LEFT + pw / 2, h - 2, pw);
    if (s?.yLabel) {
      ctx.save();
      ctx.translate(10, H_TOP + ph / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.textBaseline = 'top';
      ctx.fillText(s.yLabel, 0, 0, ph);
      ctx.restore();
    }
    ctx.strokeStyle = t.lineStrong;
    ctx.strokeRect(H_LEFT + 0.5, H_TOP + 0.5, pw - 1, ph - 1);
  }

  /** Fractional position 0..1 across the bin cells for a value; -1 if outside the edges. */
  _pos(edges, value) {
    const k = edges.length - 1;
    if (!(value >= edges[0]) || !(value <= edges[k])) return -1;
    let lo = 0, hi = k;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (edges[mid] <= value) lo = mid; else hi = mid;
    }
    const span = edges[lo + 1] - edges[lo];
    return (lo + (span > 0 ? (value - edges[lo]) / span : 0)) / k;
  }
}
