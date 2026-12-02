// Birdsong Workbench science lab: exploratory DSP / maths illustrations. Not translation, not inference of meaning.
// Pure functions are exported first (no DOM at import). The ScienceLab class touches the DOM only when constructed.
import { pitchColor } from './tones.js';
import { SCIENCE_SOURCES, SCIENCE_CAVEAT, NOT_INSTALLED_NOTE } from './science-data.js';

export const SCIENCE_VERSION = 1;
export const PHI = (1 + Math.sqrt(5)) / 2;
export const GOLDEN_ANGLE = 2 * Math.PI * (1 - 1 / PHI); // ~2.39996 rad = 137.508 deg
export const BAND_LO_HZ = 65;
export const BAND_HI_HZ = 10000;
export const VOICING_MIN = 0.5;
export const MAX_Q = 12;
export const MAX_P = 96;
export const MAX_RATIO = 32;
export const MAX_FRAMES = 3200;
export const CAVEAT = 'Geometric mappings do not establish animal meaning or sacred biological laws.';
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const gcd = (a, b) => (b ? gcd(b, a % b) : a);

/* ------------------------------------------------------------------ ratios */

/** Nearest p/q with q<=maxQ and 1<=p<=maxP, by absolute cents error (ties: smaller q). Null for non-positive x. */
export function nearestRational(x, maxQ = MAX_Q, maxP = MAX_P) {
  if (!isNum(x) || x <= 0) return null;
  let best = null;
  // Exhaustive (12 x 96 candidates): "nearest in cents" is honoured literally; rounding p*q linearly is not the same
  // as rounding in log space, so floor/ceil of x*q are both considered by simply trying every p.
  for (let q = 1; q <= maxQ; q++) {
    for (let p = 1; p <= maxP; p++) {
      if (gcd(p, q) !== 1) continue;
      const cents = 1200 * Math.log2(x / (p / q));
      if (!best || Math.abs(cents) < Math.abs(best.cents) - 1e-9) best = { p, q, cents };
    }
  }
  return best;
}

/** Exact ratio B/A, nearest small rational and deviation in cents. Never returns NaN/Infinity. */
export function ratioInfo(a, b) {
  if (!isNum(a) || !isNum(b) || a <= 0 || b <= 0) return { ok: false, error: 'Enter two finite frequencies greater than 0 Hz.' };
  const ratio = b / a;
  if (!isNum(ratio) || ratio <= 0) return { ok: false, error: 'Ratio is out of numeric range.' };
  const r = nearestRational(ratio);
  if (!r) return { ok: false, error: 'Ratio is out of numeric range.' };
  return { ok: true, a, b, ratio, p: r.p, q: r.q, cents: r.cents, exact: Math.abs(r.cents) < 1e-6 };
}

export const PRESETS = [
  { id: '1:1', label: '1:1', ratio: 1 }, { id: '2:1', label: '2:1', ratio: 2 }, { id: '3:2', label: '3:2', ratio: 1.5 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 }, { id: '5:4', label: '5:4', ratio: 1.25 },
  { id: 'phi', label: 'φ (golden, irrational)', ratio: PHI },
];

/** Expected harmonic positions n*A (n=1..count), `shown` false above the Nyquist limit when given. Predictions only. */
export function harmonicLadder(a, nyquist = null, count = 8) {
  if (!isNum(a) || a <= 0) return [];
  const out = [];
  for (let n = 1; n <= count; n++) {
    const hz = n * a;
    out.push({ n, hz, shown: !(isNum(nyquist) && nyquist > 0) || hz <= nyquist });
  }
  return out;
}

/**
 * Synthetic Lissajous x=sin(2π A t+phase), y=sin(2π B t). Time is normalised so the slower input makes one cycle per
 * unit; rational ratios run one full closed period (q slow cycles), irrational/other ones run `cycles` (4) as a finite
 * preview. >=24 vertices per fastest cycle (bounded) avoids aliasing.
 */
export function lissajousPoints(a, b, phaseDeg = 0, { cycles = 4, maxPoints = 6000 } = {}) {
  const info = ratioInfo(a, b);
  if (!info.ok) return { ok: false, error: info.error, points: [] };
  const hi = Math.max(a, b), lo = Math.min(a, b);
  const span = hi / lo;
  if (span > MAX_RATIO) return { ok: false, error: `Ratio is beyond ${MAX_RATIO}:1; preview not drawn.`, points: [] };
  const rr = nearestRational(span);
  const closed = Math.abs(rr.cents) < 1e-6;
  const dur = closed ? Math.max(rr.q, 1) : cycles;
  const fx = a / lo, fy = b / lo;
  const n = clamp(Math.ceil(dur * Math.max(fx, fy) * 24), 200, maxPoints);
  const ph = (isNum(phaseDeg) ? phaseDeg : 0) * Math.PI / 180;
  const points = [];
  for (let i = 0; i <= n; i++) {
    const t = (dur * i) / n;
    points.push([Math.sin(2 * Math.PI * fx * t + ph), Math.sin(2 * Math.PI * fy * t)]);
  }
  return { ok: true, closed, duration: dur, points, kind: closed ? (rr.q === 1 ? 'closed (integer ratio)' : `closed (exact rational ${rr.p}:${rr.q})`) : 'finite preview (closure not assumed)' };
}

/** Golden-angle lens: k-th sample at angle k*GOLDEN_ANGLE, radius sqrt(k). Real samples only, evenly thinned to max. */
export function goldenAngleLens(samples, { max = 600 } = {}) {
  const src = (samples || []).filter((s) => s && isNum(s.hz) && s.hz > 0);
  const step = src.length > max ? src.length / max : 1;
  const picked = [];
  for (let i = 0; i < Math.min(src.length, max); i++) picked.push(src[Math.floor(i * step)]);
  const rmax = Math.sqrt(Math.max(picked.length, 1));
  return picked.map((s, i) => {
    const k = i + 1, ang = k * GOLDEN_ANGLE, r = Math.sqrt(k) / rmax;
    return { k, x: r * Math.cos(ang), y: r * Math.sin(ang), hz: s.hz, t: s.t };
  });
}

/* --------------------------------------------------------------- sequences */

/** Band index 0..nb-1 on fixed log bands 65..10000 Hz; -1 for anything outside/invalid. */
export function bandOf(hz, nb = 12) {
  if (!isNum(hz) || hz < BAND_LO_HZ || hz >= BAND_HI_HZ) return -1;
  return Math.min(nb - 1, Math.floor((nb * Math.log(hz / BAND_LO_HZ)) / Math.log(BAND_HI_HZ / BAND_LO_HZ)));
}
export const bandEdgeHz = (i, nb = 12) => BAND_LO_HZ * (BAND_HI_HZ / BAND_LO_HZ) ** (i / nb);

/** Pull frames out of a schema-1 result. Defensive: returns empty arrays for anything malformed. */
export function extractFrames(result) {
  const fr = result && result.frames;
  const empty = { times: [], f0: [], prob: [], hop: 0.01, nyquist: null, offset: 0 };
  if (!fr || !Array.isArray(fr.time_s) || !Array.isArray(fr.f0_hz)) return empty;
  const n = Math.min(fr.time_s.length, fr.f0_hz.length);
  const prob = Array.isArray(fr.voicing_probability) ? fr.voicing_probability : [];
  const cfg = (result && result.config) || {};
  const sr = isNum(cfg.sample_rate) && cfg.sample_rate > 0 ? cfg.sample_rate : null;
  const hop = sr && isNum(cfg.hop_length) && cfg.hop_length > 0 ? cfg.hop_length / sr : 0.01;
  return { times: fr.time_s.slice(0, n), f0: fr.f0_hz.slice(0, n), prob: prob.slice(0, n), hop, nyquist: sr ? sr / 2 : null };
}

/** Confident frame: finite time, f0 finite >0, and voicing probability >= 0.5. */
export const frameValid = (t, f, p) => isNum(t) && isNum(f) && f > 0 && isNum(p) && p >= VOICING_MIN;

/** Band per frame (-1 where invalid). Capped at MAX_FRAMES by keeping the first MAX_FRAMES frames. */
export function frameBands(fr, nb = 12, maxFrames = MAX_FRAMES) {
  const n = Math.min(fr.times.length, maxFrames);
  const bands = new Array(n), ok = new Array(n);
  for (let i = 0; i < n; i++) {
    ok[i] = frameValid(fr.times[i], fr.f0[i], fr.prob[i]);
    bands[i] = ok[i] ? bandOf(fr.f0[i], nb) : -1;
  }
  return { bands, n };
}

/** Voiced runs: maximal [start,end] index ranges of in-band frames with no time gap > 1.5 hop. Never bridges gaps. */
export function voicedRuns(bands, times, hop = 0.01) {
  const runs = [];
  let s = -1;
  for (let i = 0; i < bands.length; i++) {
    const cont = s >= 0 && bands[i] >= 0 && times[i] - times[i - 1] <= hop * 1.5 && times[i] > times[i - 1];
    if (bands[i] < 0) { if (s >= 0) runs.push([s, i - 1]); s = -1; } else if (!cont) { if (s >= 0) runs.push([s, i - 1]); s = i; }
  }
  if (s >= 0) runs.push([s, bands.length - 1]);
  return runs;
}

/** Counts of adjacent frame transitions within runs, row probabilities P(next|current), total. */
export function transitionMatrix(bands, runs, nb = 12) {
  const counts = Array.from({ length: nb }, () => new Array(nb).fill(0));
  let total = 0;
  for (const [s, e] of runs) for (let i = s; i < e; i++) { counts[bands[i]][bands[i + 1]]++; total++; }
  const rowSums = counts.map((r) => r.reduce((x, y) => x + y, 0));
  const probs = counts.map((r, i) => r.map((c) => (rowSums[i] ? c / rowSums[i] : 0)));
  return { counts, rowSums, probs, total, nb };
}

/** Conditional entropy H(next|current) in bits from counts; 0 for empty. Always finite. */
export function conditionalEntropy(m) {
  if (!m || !m.total) return 0;
  let h = 0;
  for (let i = 0; i < m.nb; i++) {
    if (!m.rowSums[i]) continue;
    for (let j = 0; j < m.nb; j++) {
      const c = m.counts[i][j];
      if (c) h -= (c / m.total) * Math.log2(c / m.rowSums[i]);
    }
  }
  return h;
}

export function mulberry32(seed) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One seeded shuffle of band order inside each voiced run (runs/gaps and per-run band counts are preserved). */
export function shuffleWithinRuns(bands, runs, seed) {
  const rnd = mulberry32(seed);
  const out = bands.slice();
  for (const [s, e] of runs) {
    for (let i = e; i > s; i--) {
      const j = s + Math.floor(rnd() * (i - s + 1));
      const tmp = out[i]; out[i] = out[j]; out[j] = tmp;
    }
  }
  return out;
}

/** Source time (seconds) of the first OBSERVED from->to transition, or null. Shuffled views never invent times. */
export function firstObservedTime(bands, runs, times, from, to) {
  for (const [s, e] of runs) for (let i = s; i < e; i++) if (bands[i] === from && bands[i + 1] === to) return times[i];
  return null;
}

/** Full sequence analysis. view: 'observed' | 'shuffled'. */
export function analyzeSequences(result, { nb = 12, view = 'observed', seed = 1 } = {}) {
  const fr = extractFrames(result);
  const { bands, n } = frameBands(fr, nb);
  const runs = voicedRuns(bands, fr.times, fr.hop);
  const observed = transitionMatrix(bands, runs, nb);
  const shown = view === 'shuffled' ? transitionMatrix(shuffleWithinRuns(bands, runs, seed), runs, nb) : observed;
  return {
    nb, n, truncated: fr.times.length > n, runs: runs.length, view, seed, observed, shown,
    entropyBits: conditionalEntropy(shown), observedEntropyBits: conditionalEntropy(observed),
    seekTime: (from, to) => firstObservedTime(bands, runs, fr.times, from, to),
  };
}

/** Active confident f0 at source time t (nearest frame within 1.5 hop), or null when unvoiced/unknown. */
export function activePitchAt(fr, t) {
  const n = fr.times.length;
  if (!n || !isNum(t)) return null;
  let lo = 0, hi = n - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (fr.times[mid] < t) lo = mid + 1; else hi = mid; }
  let best = -1, bd = Infinity;
  for (const i of [lo - 1, lo]) if (i >= 0 && i < n && isNum(fr.times[i]) && Math.abs(fr.times[i] - t) < bd) { bd = Math.abs(fr.times[i] - t); best = i; }
  if (best < 0 || bd > fr.hop * 1.5 || !frameValid(fr.times[best], fr.f0[best], fr.prob[best])) return null;
  return fr.f0[best];
}

export const DEFAULT_SETTINGS = { a: 440, b: 660, phase: 0, preset: '3:2', geometry: 'lissajous', bands: 12, view: 'observed', seed: 1 };

/** Strict JSON-safe export of lab settings and numeric basis. */
export function buildExport(settings, basis = {}) {
  const s = { ...DEFAULT_SETTINGS, ...settings };
  const info = ratioInfo(s.a, s.b);
  return JSON.parse(JSON.stringify({
    version: SCIENCE_VERSION,
    note: 'Exploratory maths/DSP illustration; reference Hz are user-entered, not measured; no meaning inferred.',
    settings: { a_hz: isNum(s.a) ? s.a : null, b_hz: isNum(s.b) ? s.b : null, phase_deg: isNum(s.phase) ? s.phase : 0, preset: s.preset,
      geometry: s.geometry, bands: s.bands, view: s.view, seed: s.seed >>> 0 },
    seed: s.seed >>> 0,
    basis: { ratio: info.ok ? { b_over_a: info.ratio, p: info.p, q: info.q, cents_vs_pq: info.cents } : null,
      band_range_hz: [BAND_LO_HZ, BAND_HI_HZ], voicing_min: VOICING_MIN, max_frames: MAX_FRAMES,
      transitions: basis.transitions ?? null, runs: basis.runs ?? null, entropy_bits: isNum(basis.entropy) ? basis.entropy : null,
      shuffle: s.view === 'shuffled' ? 'one seeded within-run shuffle; illustrative, not a significance test' : null },
  }));
}

/* ------------------------------------------------------------------- UI */

const css = (name, fb) => (typeof getComputedStyle === 'function' ? getComputedStyle(document.documentElement).getPropertyValue(name).trim() : '') || fb;
function el(tag, props = {}, kids = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else if (k in e && k !== 'list') e[k] = v; else e.setAttribute(k, v);
  }
  for (const c of [].concat(kids)) if (c) e.append(c);
  return e;
}

export class ScienceLab {
  constructor(anchor, { onSeek = null, onChange = null } = {}) {
    this.onSeek = onSeek; this.onChange = onChange;
    this.s = { ...DEFAULT_SETTINGS };
    this.fr = extractFrames(null); this.result = null; this.activeHz = null; this.seq = null; this.cell = [0, 0];
    this.tab = 'math'; this.cleanups = [];
    this._build();
    anchor.parentNode.insertBefore(this.root, anchor);
    if (typeof ResizeObserver === 'function') {
      // Draw mutates canvas height, which resizes the observed body. So the callback only schedules one
      // animation frame (outside the observer delivery) and redraws only when the width really changed.
      let raf = 0, lastW = -1;
      const ro = new ResizeObserver(() => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          const w = Math.round(this.body.getBoundingClientRect().width);
          if (w === lastW) return;
          lastW = w; this._draw();
        });
      });
      ro.observe(this.body);
      this.cleanups.push(() => { ro.disconnect(); if (raf) cancelAnimationFrame(raf); raf = 0; });
    }
  }

  _build() {
    const R = (id, label, min, max, step, key) => {
      const inp = el('input', { type: 'number', min, max, step, value: String(this.s[key]), id: `science-${id}`, class: 'science-num' });
      inp.addEventListener('input', () => { this.s[key] = parseFloat(inp.value); this.s.preset = ''; this._sync(); this._changed(); });
      return [el('label', { class: 'science-field', htmlFor: inp.id, text: label }), inp];
    };
    this.inA = R('a', 'A (Hz, mathematical reference)', 0, 1e6, 'any', 'a');
    this.inB = R('b', 'B (Hz, mathematical reference)', 0, 1e6, 'any', 'b');
    this.useA = el('button', { type: 'button', class: 'science-btn', text: 'Use active pitch as A' });
    this.useB = el('button', { type: 'button', class: 'science-btn', text: 'Use active pitch as B' });
    this.useA.addEventListener('click', () => this._use('a')); this.useB.addEventListener('click', () => this._use('b'));
    this.preset = el('select', { id: 'science-preset', class: 'science-sel', 'aria-label': 'Preset ratio' },
      [el('option', { value: '', text: 'Custom A/B' }), ...PRESETS.map((p) => el('option', { value: p.id, text: p.label }))]);
    this.preset.value = this.s.preset;
    this.preset.addEventListener('change', () => {
      const p = PRESETS.find((x) => x.id === this.preset.value);
      if (p) { this.s.preset = p.id; this.s.b = this.s.a * p.ratio; this._sync(); this._changed(); }
    });
    this.phase = el('input', { type: 'range', min: 0, max: 360, step: 1, value: '0', id: 'science-phase', 'aria-label': 'Phase in degrees' });
    this.phaseOut = el('output', { class: 'science-out', text: '0°' });
    this.phase.addEventListener('input', () => { this.s.phase = +this.phase.value; this.phaseOut.textContent = `${this.s.phase}°`; this._draw(); this._changed(); });
    this.geo = el('select', { id: 'science-geometry', class: 'science-sel', 'aria-label': 'Geometry' },
      [el('option', { value: 'lissajous', text: 'Lissajous (synthetic)' }), el('option', { value: 'golden', text: 'Golden-angle lens (real voiced pitch)' })]);
    this.geo.addEventListener('change', () => { this.s.geometry = this.geo.value; this._draw(); this._changed(); });
    this.readout = el('p', { class: 'science-read', 'aria-live': 'polite' });
    this.note = el('p', { class: 'science-note' });
    this.cMath = el('canvas', { class: 'science-canvas', role: 'img', 'aria-label': 'Ratio geometry' });
    this.cLadder = el('canvas', { class: 'science-canvas science-short', role: 'img', 'aria-label': 'Expected harmonic ladder' });
    const row = (...k) => el('div', { class: 'science-row' }, k.flat());
    this.pMath = el('div', { class: 'science-panel' }, [
      el('p', { class: 'science-note', text: 'A and B are mathematical reference values, not measured from the recording, unless you press "Use active pitch".' }),
      row(this.inA, this.useA), row(this.inB, this.useB),
      row(el('label', { class: 'science-field', htmlFor: 'science-preset', text: 'Preset' }), this.preset),
      row(el('label', { class: 'science-field', htmlFor: 'science-phase', text: 'Phase' }), this.phase, this.phaseOut),
      row(el('label', { class: 'science-field', htmlFor: 'science-geometry', text: 'Geometry' }), this.geo),
      this.readout, this.cMath, this.note,
      el('p', { class: 'science-note', text: 'Expected harmonics f_n = n·A (n=1..8): predicted positions, not detected partials. A non-integer ratio does not prove a common fundamental.' }),
      this.cLadder,
    ]);
    this.nbSel = el('select', { id: 'science-bands', class: 'science-sel', 'aria-label': 'Band count' },
      [el('option', { value: '12', text: '12 bands' }), el('option', { value: '24', text: '24 bands' })]);
    this.viewSel = el('select', { id: 'science-view', class: 'science-sel', 'aria-label': 'View' },
      [el('option', { value: 'observed', text: 'Observed' }), el('option', { value: 'shuffled', text: 'Seeded shuffle' })]);
    this.seedIn = el('input', { type: 'number', min: 0, step: 1, value: '1', id: 'science-seed', class: 'science-num', 'aria-label': 'Shuffle seed' });
    this.newSeed = el('button', { type: 'button', class: 'science-btn', text: 'New shuffle' });
    this.nbSel.addEventListener('change', () => { this.s.bands = +this.nbSel.value; this.cell = [0, 0]; this._seq(); this._changed(); });
    this.viewSel.addEventListener('change', () => { this.s.view = this.viewSel.value; this._seq(); this._changed(); });
    this.seedIn.addEventListener('input', () => { this.s.seed = Math.max(0, Math.floor(+this.seedIn.value) || 0); this._seq(); this._changed(); });
    this.newSeed.addEventListener('click', () => { this.s.seed = (Math.random() * 1e9) >>> 0; this.seedIn.value = String(this.s.seed); this.viewSel.value = this.s.view = 'shuffled'; this._seq(); this._changed(); });
    this.cSeq = el('canvas', { class: 'science-canvas', tabIndex: 0, role: 'application', 'aria-label': 'Pitch-band transition heatmap. Arrow keys move, Enter seeks to the first observed transition.' });
    this.seqRead = el('p', { class: 'science-read', 'aria-live': 'polite' });
    this.seqBtn = el('button', { type: 'button', class: 'science-btn', text: 'Seek first observed transition' });
    this.seqBtn.addEventListener('click', () => this._seekCell());
    this.cSeq.addEventListener('click', (e) => { const r = this.cSeq.getBoundingClientRect(); this._pick(e.clientX - r.left, e.clientY - r.top); this._seekCell(); });
    this.cSeq.addEventListener('keydown', (e) => {
      const nb = this.s.bands, d = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key];
      if (d) { e.preventDefault(); this.cell = [clamp(this.cell[0] + d[0], 0, nb - 1), clamp(this.cell[1] + d[1], 0, nb - 1)]; this._seqInfo(); this._draw(); }
      else if (e.key === 'Enter') { e.preventDefault(); this._seekCell(); }
    });
    this.pSeq = el('div', { class: 'science-panel', hidden: true }, [
      el('p', { class: 'science-note', text: 'Adjacent-frame pitch-band transitions P(next band | current band) from confident pYIN frames (prob ≥ 0.5). Frames are not syllables or words; unvoiced and time gaps are never bridged. Method sketch only, not the CETI coda model or a learned animal-language model.' }),
      el('div', { class: 'science-row' }, [this.nbSel, this.viewSel, el('label', { class: 'science-field', htmlFor: 'science-seed', text: 'Seed' }), this.seedIn, this.newSeed]),
      this.cSeq, this.seqRead, this.seqBtn,
      el('p', { class: 'science-note', text: 'Frame autocorrelation: frames are not independent trials; one shuffle is illustrative, not a significance test.' }),
    ]);
    const list = el('ul', { class: 'science-list' });
    for (const s of SCIENCE_SOURCES) {
      const a = el('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer', text: s.title });
      const alt = s.altUrl ? [el('div', { class: 'science-note' }, [`${s.altLabel}: `, el('a', { href: s.altUrl, target: '_blank', rel: 'noopener noreferrer', text: s.altUrl })])] : [];
      list.append(el('li', {}, [
        el('span', { class: 'science-tag', text: s.year ? `${s.label} · ${s.year}` : s.label }), ' ', a, ...alt,
        el('div', { class: 'science-note', text: `Type: ${s.kind}.` }),
        el('div', { text: `Finding: ${s.finding}` }), el('div', { class: 'science-note', text: `Limit: ${s.limit}` }),
      ]));
    }
    this.pRes = el('div', { class: 'science-panel', hidden: true }, [
      el('p', { class: 'science-note', text: 'Evidence levels vary by entry (see each Limit): mostly abstracts or metadata, a few selected sections read, no source read in full, videos not watched. A bounded sample checked 2026-12-01, not a comprehensive review. Sound classification, structural patterns, contextual function and meaning are different claims.' }),
      el('p', { class: 'science-note', text: NOT_INSTALLED_NOTE }), list, el('p', { text: SCIENCE_CAVEAT }),
    ]);
    const tabs = [['math', 'Ratios & geometry', this.pMath], ['seq', 'Sequences', this.pSeq], ['res', 'Research', this.pRes]];
    this.tabBtns = {};
    const bar = el('div', { class: 'science-tabs', role: 'tablist' });
    for (const [id, label, panel] of tabs) {
      const b = el('button', { type: 'button', role: 'tab', class: 'science-tab', text: label, 'aria-selected': String(id === this.tab) });
      b.addEventListener('click', () => { this.tab = id; for (const [i2, , p2] of tabs) { p2.hidden = i2 !== id; this.tabBtns[i2].setAttribute('aria-selected', String(i2 === id)); } this._draw(); });
      this.tabBtns[id] = b; bar.append(b);
    }
    this.body = el('div', { class: 'science-body' }, [bar, this.pMath, this.pSeq, this.pRes, el('p', { class: 'science-caveat', text: CAVEAT })]);
    this.root = el('details', { id: 'science-lab', class: 'science-lab' }, [el('summary', { text: 'Science lab: ratios, harmonics, sequences' }), this.body]);
    this.root.addEventListener('toggle', () => { if (this.root.open) { this._seq(); this._draw(); } });
    this._sync(false); this._updateButtons();
  }

  _changed() { if (this.onChange) this.onChange(); }
  _use(k) { if (this.activeHz == null) return; this.s[k] = this.activeHz; this.s.preset = ''; this._sync(); this._changed(); }
  _sync(draw = true) {
    this.inA[1].value = isNum(this.s.a) ? String(+this.s.a.toPrecision(7)) : '';
    this.inB[1].value = isNum(this.s.b) ? String(+this.s.b.toPrecision(7)) : '';
    this.preset.value = this.s.preset || '';
    if (draw) this._draw();
  }
  _updateButtons() {
    const off = this.activeHz == null;
    for (const b of [this.useA, this.useB]) { b.disabled = off; b.title = off ? 'No confident voiced pitch at the current time' : `Use ${this.activeHz.toFixed(1)} Hz`; }
  }

  /** Cheap: tracks active pitch; redraws nothing. */
  setTime(t) {
    const hz = activePitchAt(this.fr, t);
    if (hz === this.activeHz) return;
    this.activeHz = hz; this._updateButtons();
  }

  setData(result) {
    this.result = result || null; this.fr = extractFrames(result); this.activeHz = null; this.cell = [0, 0];
    this._updateButtons(); this.seq = null;
    if (this.root.open) { this._seq(); this._draw(); }
  }

  getState() { return buildExport(this.s, { transitions: this.seq ? this.seq.shown.total : null, runs: this.seq ? this.seq.runs : null, entropy: this.seq ? this.seq.entropyBits : null }); }
  destroy() { for (const f of this.cleanups) f(); this.cleanups = []; this.root.remove(); }

  _seq() {
    this.seq = analyzeSequences(this.result, { nb: this.s.bands, view: this.s.view, seed: this.s.seed });
    this._seqInfo(); this._draw();
  }
  _seekCell() {
    const t = this.seq ? this.seq.seekTime(this.cell[0], this.cell[1]) : null;
    if (t != null && this.onSeek) this.onSeek(t);
  }
  _pick(x, y) {
    const g = this._grid; if (!g) return;
    const nb = this.s.bands;
    this.cell = [clamp(Math.floor((y - g.y0) / g.cs), 0, nb - 1), clamp(Math.floor((x - g.x0) / g.cs), 0, nb - 1)];
    this._seqInfo(); this._draw();
  }
  _seqInfo() {
    const q = this.seq, [i, j] = this.cell;
    if (!q || !q.shown.total) {
      this.seqRead.textContent = 'No confident adjacent voiced frames in this input: nothing to count.'; this.seqBtn.disabled = true; return;
    }
    const m = q.shown, hz = (b) => `${Math.round(bandEdgeHz(b, q.nb))}–${Math.round(bandEdgeHz(b + 1, q.nb))} Hz`;
    const t = q.seekTime(i, j);
    this.seqBtn.disabled = t == null;
    this.seqRead.textContent = `${q.view === 'shuffled' ? `Shuffled (seed ${q.seed})` : 'Observed'}: ${hz(i)} → ${hz(j)}: ${m.counts[i][j]} of ${m.rowSums[i]} (P=${m.probs[i][j].toFixed(2)}). `
      + `${m.total} transitions in ${q.runs} runs${q.truncated ? ' (first 3200 frames)' : ''}; H(next|current) = ${q.entropyBits.toFixed(2)} bits. `
      + (t == null ? 'No observed transition in this cell, so seeking is disabled.' : `First observed at ${t.toFixed(2)} s.`);
  }

  _ctx(c, h) {
    const dpr = (typeof devicePixelRatio === 'number' && devicePixelRatio) || 1;
    const w = Math.max(c.clientWidth || 300, 120);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); c.style.height = `${h}px`; }
    const g = c.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
    g.fillStyle = css('--ink-1', '#0b1411'); g.fillRect(0, 0, w, h);
    return { g, w, h };
  }

  _draw() {
    if (!this.root.open) return;
    if (this.tab === 'math') { this._drawMath(); this._drawLadder(); } else if (this.tab === 'seq') this._drawSeq();
  }

  _drawMath() {
    const info = ratioInfo(this.s.a, this.s.b);
    const { g, w, h } = this._ctx(this.cMath, 260);
    if (!info.ok) { this.readout.textContent = info.error; g.fillStyle = css('--err', '#f08a70'); g.fillText(info.error, 8, 20); this.note.textContent = ''; return; }
    this.readout.textContent = `B/A = ${info.ratio.toFixed(6)}; nearest p/q (q≤12) = ${info.p}/${info.q}; deviation ${info.cents.toFixed(2)} cents (${info.exact ? 'exact' : 'approximation'}: not proof of consonance or meaning).`;
    const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 10;
    g.strokeStyle = css('--line', '#1c2d26'); g.strokeRect(cx - R, cy - R, 2 * R, 2 * R);
    if (this.s.geometry === 'golden') {
      const samples = [];
      const f = this.fr;
      for (let i = 0; i < Math.min(f.times.length, MAX_FRAMES); i++) if (frameValid(f.times[i], f.f0[i], f.prob[i])) samples.push({ hz: f.f0[i], t: f.times[i] });
      const pts = goldenAngleLens(samples);
      this.note.textContent = pts.length
        ? `Golden-angle lens: ${pts.length} real confident pitch frames in time order (k = order, angle k·137.5°, radius ∝ √k, colour = pitch). A generative mapping: illustrative only, NOT botanical or anatomical evidence.`
        : 'Golden-angle lens needs real confident voiced frames; none loaded. Nothing is invented.';
      for (const p of pts) { g.fillStyle = pitchColor(p.hz); g.beginPath(); g.arc(cx + p.x * R, cy + p.y * R, 2.2, 0, 7); g.fill(); }
      return;
    }
    const L = lissajousPoints(this.s.a, this.s.b, this.s.phase);
    if (!L.ok) { this.note.textContent = L.error; return; }
    this.note.textContent = `Synthetic Lissajous, ${L.kind}. Exact small rational ratios (q≤12) close into a stable figure; for other ratios (the golden ratio is irrational and never closes) this is a finite preview, and closure is not assumed.`;
    g.strokeStyle = css('--lime', '#d3ee86'); g.lineWidth = 1; g.beginPath();
    L.points.forEach(([x, y], i) => (i ? g.lineTo(cx + x * R, cy - y * R) : g.moveTo(cx + x * R, cy - y * R)));
    g.stroke();
  }

  _drawLadder() {
    const { g, w, h } = this._ctx(this.cLadder, 70);
    const ny = this.fr.nyquist, lad = harmonicLadder(this.s.a, ny);
    if (!lad.length) return;
    const k = (v) => `${+(v / 1000).toFixed(1)}k`, hzTxt = (v) => (v >= 1000 ? k(v) : `${Math.round(v)}`);
    g.font = '10px ui-monospace, monospace'; g.textBaseline = 'top'; g.fillStyle = css('--muted', '#8fa498');
    const shown = lad.filter((l) => l.shown);
    const nyTxt = ny ? ` · source Nyquist ${Math.round(ny)} Hz` : '';
    if (!shown.length) { // every expected partial lies above the source Nyquist: say so, draw nothing
      g.fillText(`No expected harmonic of ${this.s.a} Hz is below the source Nyquist${ny ? ` (${Math.round(ny)} Hz)` : ''}.`, 4, 4);
      g.fillText('Nothing to draw; expected, not detected.', 4, 17); return;
    }
    // Display window fits the expected harmonics (last shown * 1.10), never past the source Nyquist when known.
    const maxShown = Math.max(...shown.map((l) => l.hz)), top = ny ? Math.min(ny, maxShown * 1.1) : maxShown * 1.1;
    g.fillText(`Expected 0–${hzTxt(top)} Hz window${nyTxt}`, 4, 3);
    g.fillText('harmonics expected, not detected', 4, 15);
    for (const l of shown) {
      const x = 4 + (l.hz / top) * (w - 8);
      g.strokeStyle = pitchColor(l.hz); g.beginPath(); g.moveTo(x, 30); g.lineTo(x, h - 4); g.stroke();
      g.fillStyle = css('--text', '#d8e3da'); g.fillText(String(l.n), Math.min(x + 2, w - 10), 32);
    }
  }

  _drawSeq() {
    const { g, w, h } = this._ctx(this.cSeq, Math.min(Math.max(this.cSeq.clientWidth || 300, 240), 360));
    const q = this.seq, nb = this.s.bands;
    const x0 = 34, y0 = 4, cs = Math.max(4, Math.floor((Math.min(w - x0, h - 18 - y0)) / nb));
    this._grid = { x0, y0, cs };
    g.font = '9px ui-monospace, monospace'; g.textBaseline = 'middle';
    const m = q && q.shown.total ? q.shown : null;
    for (let i = 0; i < nb; i++) for (let j = 0; j < nb; j++) {
      const p = m ? m.probs[i][j] : 0;
      g.fillStyle = css('--ink-2', '#101c17'); g.fillRect(x0 + j * cs, y0 + i * cs, cs - 1, cs - 1);
      if (p > 0) { g.globalAlpha = 0.15 + 0.85 * p; g.fillStyle = css('--lime', '#d3ee86'); g.fillRect(x0 + j * cs, y0 + i * cs, cs - 1, cs - 1); g.globalAlpha = 1; }
    }
    g.fillStyle = css('--muted', '#8fa498');
    const step = nb > 12 ? 4 : 2;
    for (let i = 0; i < nb; i += step) { g.textAlign = 'right'; g.fillText(`${Math.round(bandEdgeHz(i, nb))}`, x0 - 3, y0 + i * cs + cs / 2); }
    g.textAlign = 'left'; g.textBaseline = 'top';
    g.fillText('rows: current band (Hz low edge) · columns: next band, low → high', x0, y0 + nb * cs + 3);
    g.strokeStyle = css('--amber', '#f4b53f'); g.lineWidth = 2; g.strokeRect(x0 + this.cell[1] * cs, y0 + this.cell[0] * cs, cs - 1, cs - 1); g.lineWidth = 1;
    if (!m) { g.fillStyle = css('--muted', '#8fa498'); g.fillText('No confident adjacent voiced frames.', x0 + 6, y0 + 6); }
  }
}
