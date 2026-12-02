// tones.js — pure helpers for pitch colour, tone-node aggregation and hit pulses.
// No DOM, no Canvas, no timers: everything here is a deterministic function of its inputs so it can be tested in Node.
//
// Semantics (also in README/DESIGN):
// * Pitch colour is a fixed function of absolute F0 in Hz on a log scale (PITCH_MIN_HZ..PITCH_MAX_HZ). It never
//   depends on the recording. Unvoiced / null / non-finite F0 is neutral grey.
// * A tone node is one fixed ~1-semitone log-frequency bin (1/12 octave, anchored at PITCH_MIN_HZ). Bins are
//   labelled by their centre frequency in Hz only; they are NOT claimed to be musical notes (bird trills sweep).
// * Weight = voiced source-time covered by the bin: each confident F0 frame covers an interval around its time stamp
//   (half way to its neighbours, at most hop/2 each side), clipped to the analysed range [t0, t1].
//   Frame count and loudness play no part in weight or size.
// * A hit is a deterministic "tone entered" event: first frame in a bin, or a frame in the bin after the bin
//   was left for longer than REHIT_GAP_S (>= 2 hops). Frames of a held tone are not hits.

export const PITCH_MIN_HZ = 65;
export const PITCH_MAX_HZ = 10000;
export const BINS_PER_OCTAVE = 12;
export const NEUTRAL_COLOR = 'hsl(150, 8%, 52%)';
export const REHIT_GAP_S = 0.04;
export const PULSE_DECAY_S = 0.3;
export const NODE_R_MIN = 5;
export const NODE_R_MAX = 20;
export const PULSE_JUMP_S = 0.5;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const LOG_SPAN = Math.log(PITCH_MAX_HZ / PITCH_MIN_HZ);

/** Valid pitch estimate: finite and > 0. Everything else (null, NaN, 0) is "no pitch". */
export const isVoicedHz = (v) => isNum(v) && v > 0;

/* ------------------------------------------------------------------ colour */

/** 0..1 position of an absolute frequency on the fixed log scale (clamped), or NaN when not a pitch. */
export function pitchPosition(hz) {
  if (!isVoicedHz(hz)) return NaN;
  return clamp(Math.log(hz / PITCH_MIN_HZ) / LOG_SPAN, 0, 1);
}

/** Stable colour for an absolute F0: hue sweeps low->high; same Hz = same colour everywhere. */
export function pitchColor(hz) {
  const p = pitchPosition(hz);
  if (Number.isNaN(p)) return NEUTRAL_COLOR;
  const hue = (((205 - 230 * p) % 360) + 360) % 360;
  return `hsl(${hue.toFixed(1)}, 62%, ${(60 + 4 * Math.sin(p * Math.PI)).toFixed(1)}%)`;
}

/* ---------------------------------------------------------------- binning */

export const binIndex = (hz) => Math.floor(BINS_PER_OCTAVE * Math.log2(hz / PITCH_MIN_HZ));
export const binLowHz = (bin) => PITCH_MIN_HZ * 2 ** (bin / BINS_PER_OCTAVE);
export const binHighHz = (bin) => PITCH_MIN_HZ * 2 ** ((bin + 1) / BINS_PER_OCTAVE);
/** Geometric centre of the bin: the label shown for a node. */
export const binCentreHz = (bin) => PITCH_MIN_HZ * 2 ** ((bin + 0.5) / BINS_PER_OCTAVE);

function medianDiff(times) {
  const d = [];
  for (let i = 1; i < times.length; i++) if (isNum(times[i]) && isNum(times[i - 1]) && times[i] > times[i - 1]) d.push(times[i] - times[i - 1]);
  if (!d.length) return 0;
  d.sort((a, b) => a - b);
  return d[d.length >> 1];
}

/**
 * Source-time interval a frame covers, clipped to [t0, t1]. Returns {start, end} (end <= start means nothing).
 * Neighbours closer than 1.5 hops split the gap in half; otherwise the frame covers hop/2 on that side.
 */
export function frameInterval(times, i, hop, t0 = -Infinity, t1 = Infinity) {
  const t = times[i];
  if (!isNum(t)) return { start: NaN, end: NaN };
  const h = hop > 0 ? hop : medianDiff(times) || 0.01;
  const side = (j) => (isNum(times[j]) && Math.abs(times[j] - t) <= 1.5 * h && Math.abs(times[j] - t) > 0 ? Math.abs(times[j] - t) / 2 : h / 2);
  const lo = i > 0 ? side(i - 1) : h / 2;
  const hi = i < times.length - 1 ? side(i + 1) : h / 2;
  return { start: Math.max(t0, t - lo), end: Math.min(t1, t + hi) };
}

/**
 * Aggregate confident F0 frames into fixed log-frequency tone nodes.
 * in: {times[], f0[] (null/NaN = no pitch), centroid[]?, rms[]? (dBFS), hop (s), t0, t1}
 * out: {nodes[], frameNode: Int32Array (node index per frame, -1 = none), totalVoicedS, maxDurationS, allHits[]}
 * node: {bin, hz (bin centre), loHz, hiHz, meanHz (duration-weighted geometric mean F0), durationS,
 *        frames[] (source frame indices), times[] (their time stamps), hits[] (hit times, s), centroidHz, rmsDbfs}
 * centroidHz / rmsDbfs are duration-weighted means over the node's frames with a finite value (NaN if none).
 */
export function buildToneModel({ times = [], f0 = [], centroid = null, rms = null, hop = 0, t0 = -Infinity, t1 = Infinity } = {}) {
  const n = Math.min(times.length, f0.length);
  const frameNode = new Int32Array(n).fill(-1);
  const byBin = new Map();
  const gap = Math.max(REHIT_GAP_S, 2 * (hop > 0 ? hop : medianDiff(times) || 0.01));
  for (let i = 0; i < n; i++) {
    if (!isVoicedHz(f0[i])) continue;
    const iv = frameInterval(times, i, hop, t0, t1);
    const dur = iv.end - iv.start;
    if (!(dur > 0)) continue;
    const bin = binIndex(f0[i]);
    let a = byBin.get(bin);
    if (!a) {
      a = { bin, durationS: 0, frames: [], times: [], hits: [], lastEnd: -Infinity, lnSum: 0, cSum: 0, cW: 0, rSum: 0, rW: 0 };
      byBin.set(bin, a);
    }
    if (iv.start - a.lastEnd > gap) a.hits.push(iv.start);
    a.lastEnd = Math.max(a.lastEnd, iv.end);
    a.durationS += dur;
    a.frames.push(i);
    a.times.push(times[i]);
    a.lnSum += Math.log(f0[i]) * dur;
    if (centroid && isNum(centroid[i])) { a.cSum += centroid[i] * dur; a.cW += dur; }
    if (rms && isNum(rms[i])) { a.rSum += rms[i] * dur; a.rW += dur; }
  }
  const nodes = [...byBin.values()].sort((p, q) => p.bin - q.bin).map((a, k) => {
    for (const f of a.frames) frameNode[f] = k;
    return {
      bin: a.bin, hz: binCentreHz(a.bin), loHz: binLowHz(a.bin), hiHz: binHighHz(a.bin),
      meanHz: Math.exp(a.lnSum / a.durationS), durationS: a.durationS,
      frames: a.frames, times: a.times, hits: a.hits,
      centroidHz: a.cW > 0 ? a.cSum / a.cW : NaN, rmsDbfs: a.rW > 0 ? a.rSum / a.rW : NaN,
    };
  });
  let total = 0, max = 0;
  const allHits = [];
  for (const nd of nodes) {
    total += nd.durationS;
    if (nd.durationS > max) max = nd.durationS;
    allHits.push(...nd.hits);
  }
  allHits.sort((p, q) => p - q);
  return { nodes, frameNode, totalVoicedS: total, maxDurationS: max, allHits };
}

/** Node radius in CSS px: area proportional to voiced time (sqrt), bounded to [5, 20]. */
export function nodeRadius(durationS, maxDurationS) {
  if (!(durationS > 0) || !(maxDurationS > 0)) return NODE_R_MIN;
  return clamp(NODE_R_MAX * Math.sqrt(Math.min(1, durationS / maxDurationS)), NODE_R_MIN, NODE_R_MAX);
}

/** Voiced duration that a node of the given radius represents (inverse of nodeRadius, for the size legend). */
export function durationForRadius(r, maxDurationS) {
  return maxDurationS * (r / NODE_R_MAX) ** 2;
}

/**
 * Per-frame size multiplier (1..1.4) for the frame clouds: voiced frames in busier bins are subtly larger.
 * Unvoiced frames stay 1. Based on voiced time of the bin, not frame count or loudness.
 */
export function frameOccupancyScale(model, n) {
  const out = new Float32Array(n).fill(1);
  if (!(model.maxDurationS > 0)) return out;
  for (let i = 0; i < n && i < model.frameNode.length; i++) {
    const k = model.frameNode[i];
    if (k >= 0) out[i] = 1 + 0.4 * Math.sqrt(model.nodes[k].durationS / model.maxDurationS);
  }
  return out;
}

/** Index of the contributing frame whose time stamp is nearest to t (ties: earlier); -1 for an empty node. */
export function nearestContributingFrame(node, t) {
  const ts = node && node.times;
  if (!ts || !ts.length || !isNum(t)) return -1;
  let lo = 0, hi = ts.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= t) lo = mid; else hi = mid;
  }
  const k = Math.abs(ts[lo] - t) <= Math.abs(ts[hi] - t) ? lo : hi;
  return node.frames[k];
}

/* ------------------------------------------------------------------ pulses */

/** Index of the last element <= t in a sorted array, or -1. */
export function lastAtOrBefore(sorted, t) {
  let lo = 0, hi = sorted.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/**
 * Pulse clock: remembers from which source time hits count. Paused, seeking, backward or large forward jumps
 * restart the floor at the new time, so a seek never replays a pulse; only hits crossed during playback pulse.
 */
export function advancePulseClock(clock, t, playing, jumpS = PULSE_JUMP_S) {
  if (!playing || !clock || !isNum(clock.t) || t < clock.t || t - clock.t > jumpS) return { t, floorT: t, playing: !!playing };
  return { t, floorT: clock.floorT, playing: true };
}

/**
 * Pulse of one node at media time t. amount 0..1 (size growth, decays over decayS); flash = a hit happened within
 * decayS during playback (used for the static highlight under reduced motion, where amount is always 0).
 */
export function pulseState(hits, t, { playing = false, floorT = -Infinity, reducedMotion = false, decayS = PULSE_DECAY_S } = {}) {
  const none = { amount: 0, flash: false };
  if (!playing || !hits || !hits.length || !isNum(t)) return none;
  const i = lastAtOrBefore(hits, t);
  if (i < 0) return none;
  const h = hits[i];
  const age = t - h;
  if (h < floorT || age >= decayS) return none;
  if (reducedMotion) return { amount: 0, flash: true };
  const u = 1 - age / decayS;
  return { amount: u * u, flash: true };
}

/** Drawn radius for a pulse amount: always larger than the duration-based radius while pulsing. */
export function pulseRadius(base, amount) {
  return amount > 0 ? base * (1 + 0.55 * amount) + 3 * amount : base;
}

/** True when some hit of the whole model is still inside its pulse window (cheap check for redraw scheduling). */
export function anyPulse(allHits, t, clock, decayS = PULSE_DECAY_S) {
  if (!clock || !clock.playing) return false;
  const i = lastAtOrBefore(allHits, t);
  return i >= 0 && allHits[i] >= clock.floorT && t - allHits[i] < decayS;
}
