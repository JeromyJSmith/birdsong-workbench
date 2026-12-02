// viewer.js — pure helpers for the static (GitHub Pages) viewer. No DOM access at import time, no network,
// no server client. app.js wires these to the page; tests/test_viewer.mjs exercises them directly.
//
// Trust model: an analysis JSON opened from disk is UNTRUSTED. validateAnalysis() builds a brand-new, clean
// result object from a parsed value (never mutating or reusing the input) and rejects anything out of bounds.
// Only a validated result may reach app.js prepare()/render. Strings are only ever shown via textContent.

export const LIMITS = Object.freeze({
  maxJsonBytes: 12 * 1024 * 1024,
  maxFrames: 6000,
  maxDurationS: 60,
  maxOffsetS: 3600,
  maxWaveCols: 4000,
  maxSpecCols: 2000,
  maxSpecBins: 400,
  maxSpecCells: 800000,
  maxEvents: 2000,
  maxHistBins: 1024,
  maxNotes: 200,
  maxString: 2000,
  maxNameLen: 200,
});

export const BUNDLED_ANALYSIS_URL = './demo/analysis.json';
/** Credit for the bundled field recording (shown in the page; the species is the recordist's label, not an algorithm's). */
export const BUNDLED_CREDIT = Object.freeze({
  title: 'Robin song, Bærum, Norway (3 April 2021)',
  species: 'Robin (Erithacus rubecula), as labelled by the recordist',
  recordist: 'Ryan Hodnett',
  license: 'CC BY-SA 4.0',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
  sourceUrl: 'https://commons.wikimedia.org/wiki/File:Robin_(Erithacus_rubecula)_song_-_B%C3%A6rum,_Norway_2021-04-03_(02).mp3',
  changes: 'converted from MP3 to mono 16-bit 44.1 kHz WAV; otherwise unedited',
});
export const BUNDLED_AUDIO_URL = './demo/audio.wav';

const SCALAR_KEYS = [
  'rms_dbfs', 'centroid_hz', 'bandwidth_hz', 'rolloff_hz', 'flatness', 'zcr',
  'dominant_hz', 'f0_hz', 'voicing_probability', 'onset_strength',
];
const VECTOR_KEYS = ['pca', 'physical'];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = LIMITS.maxString) => (typeof v === 'string' ? v.slice(0, max) : null);

/** True only when the page was built as the Pages bundle (<html data-runtime="static">). No auto-detection. */
export function isStaticRuntime(doc = globalThis.document) {
  return !!doc && !!doc.documentElement && !!doc.documentElement.dataset && doc.documentElement.dataset.runtime === 'static';
}

/* ----------------------------------------------------------- analysis validation */

class Bad extends Error {}
const need = (cond, msg) => { if (!cond) throw new Bad(msg); };

function finiteArray(a, name, { max, allowNull = false, min = -Infinity, hi = Infinity, positive = false }) {
  need(Array.isArray(a), `${name} must be an array.`);
  need(a.length <= max, `${name} has too many entries (${a.length} > ${max}).`);
  const out = new Array(a.length);
  for (let i = 0; i < a.length; i++) {
    const v = a[i];
    if (v === null && allowNull) { out[i] = null; continue; }
    need(isNum(v), `${name}[${i}] is not a finite number.`);
    need(v >= min && v <= hi, `${name}[${i}] is out of range.`);
    need(!positive || v > 0, `${name}[${i}] must be positive.`);
    out[i] = v;
  }
  return out;
}

function strictlyIncreasing(a, name) {
  for (let i = 1; i < a.length; i++) need(a[i] > a[i - 1], `${name} is not strictly increasing.`);
}

/** Copy a JSON value keeping only finite numbers, short strings, booleans, null, and bounded nesting. */
function plain(v, depth = 0) {
  if (v === null || typeof v === 'boolean') return v;
  if (isNum(v)) return v;
  if (typeof v === 'string') return v.slice(0, LIMITS.maxString);
  if (depth >= 3) return null;
  if (Array.isArray(v)) return v.slice(0, 64).map((x) => plain(x, depth + 1));
  if (isObj(v)) {
    const out = {};
    for (const k of Object.keys(v).slice(0, 64)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = plain(v[k], depth + 1);
    }
    return out;
  }
  return null;
}

function cleanSource(src) {
  need(isObj(src), 'source is missing.');
  const dur = src.analyzed_duration_s;
  need(isNum(dur) && dur > 0 && dur <= LIMITS.maxDurationS + 1e-6, `source.analyzed_duration_s must be in (0, ${LIMITS.maxDurationS}] s.`);
  const off = src.audio_offset_s === undefined || src.audio_offset_s === null ? 0 : src.audio_offset_s;
  need(isNum(off) && off >= 0 && off <= LIMITS.maxOffsetS, 'source.audio_offset_s must be a finite number of seconds (0 to 3600).');
  const optNum = (k, lo, hi) => {
    const v = src[k];
    if (v === undefined || v === null) return null;
    need(isNum(v) && v >= lo && v <= hi, `source.${k} is out of range.`);
    return v;
  };
  return {
    name: str(src.name, LIMITS.maxNameLen),
    has_video: src.has_video === true,
    original_sample_rate: optNum('original_sample_rate', 1, 1e7),
    channels: optNum('channels', 1, 64),
    source_duration_s: optNum('source_duration_s', 0, 1e6),
    analyzed_duration_s: dur,
    truncated: src.truncated === true,
    audio_offset_s: off,
    // Untrusted media locations in a file are NEVER honoured: playback comes only from bundled or user-chosen local media.
    media_url: null,
    audio_url: null,
    playback: str(src.playback, 40),
    playback_reason: str(src.playback_reason),
  };
}

function cleanConfig(cfg) {
  need(isObj(cfg), 'config is missing.');
  need(isNum(cfg.sample_rate) && cfg.sample_rate >= 1000 && cfg.sample_rate <= 384000, 'config.sample_rate must be 1000–384000 Hz.');
  need(isNum(cfg.hop_length) && cfg.hop_length >= 1 && cfg.hop_length <= 65536, 'config.hop_length is invalid.');
  const optInt = (k) => (isNum(cfg[k]) && cfg[k] > 0 && cfg[k] <= 1e6 ? cfg[k] : null);
  const p = isObj(cfg.pitch) ? cfg.pitch : {};
  const pn = (k) => (isNum(p[k]) ? p[k] : null);
  return {
    preset: str(cfg.preset, 40),
    channel: str(cfg.channel, 40),
    sample_rate: cfg.sample_rate,
    frame_length: optInt('frame_length'),
    hop_length: cfg.hop_length,
    pitch: { method: str(p.method, 80), fmin: pn('fmin'), fmax: pn('fmax'), sample_rate: pn('sample_rate') },
  };
}

function cleanFrames(fr, off, dur) {
  need(isObj(fr), 'frames are missing.');
  need(Array.isArray(fr.time_s), 'frames.time_s is missing.');
  const n = fr.time_s.length;
  need(n <= LIMITS.maxFrames, `Too many analysis frames (${n} > ${LIMITS.maxFrames}).`);
  const out = {};
  out.time_s = finiteArray(fr.time_s, 'frames.time_s', { max: LIMITS.maxFrames, min: off - 1, hi: off + dur + 1 });
  strictlyIncreasing(out.time_s, 'frames.time_s');
  for (const k of SCALAR_KEYS) {
    need(Array.isArray(fr[k]) && fr[k].length === n, `frames.${k} must have ${n} entries (one per frame).`);
    out[k] = finiteArray(fr[k], `frames.${k}`, { max: LIMITS.maxFrames, allowNull: true, min: -1e9, hi: 1e9 });
  }
  for (const v of out.f0_hz) need(v === null || v > 0, 'frames.f0_hz must be null or positive.');
  for (const k of VECTOR_KEYS) {
    need(Array.isArray(fr[k]) && fr[k].length === n, `frames.${k} must have ${n} entries (one per frame).`);
    out[k] = fr[k].map((row, i) => {
      need(Array.isArray(row) && row.length === 3, `frames.${k}[${i}] must be a 3-vector.`);
      return finiteArray(row, `frames.${k}[${i}]`, { max: 3, min: -1e6, hi: 1e6 });
    });
  }
  return out;
}

function cleanWaveform(w, off, dur) {
  need(isObj(w), 'waveform is missing.');
  const t = finiteArray(w.time_s, 'waveform.time_s', { max: LIMITS.maxWaveCols, min: off - 1, hi: off + dur + 1 });
  strictlyIncreasing(t, 'waveform.time_s');
  const mn = finiteArray(w.min, 'waveform.min', { max: LIMITS.maxWaveCols, min: -8, hi: 8 });
  const mx = finiteArray(w.max, 'waveform.max', { max: LIMITS.maxWaveCols, min: -8, hi: 8 });
  need(mn.length === t.length && mx.length === t.length, 'waveform arrays must have equal length.');
  for (let i = 0; i < t.length; i++) need(mn[i] <= mx[i], 'waveform min exceeds max.');
  return { time_s: t, min: mn, max: mx };
}

function cleanSpectrogram(s, off, dur) {
  need(isObj(s), 'spectrogram is missing.');
  const t = finiteArray(s.time_s, 'spectrogram.time_s', { max: LIMITS.maxSpecCols, min: off - 1, hi: off + dur + 1 });
  const f = finiteArray(s.frequency_hz, 'spectrogram.frequency_hz', { max: LIMITS.maxSpecBins, min: 0, hi: 1e6 });
  need(t.length > 0 && f.length > 0, 'spectrogram is empty.');
  strictlyIncreasing(t, 'spectrogram.time_s');
  strictlyIncreasing(f, 'spectrogram.frequency_hz');
  need(t.length * f.length <= LIMITS.maxSpecCells, 'spectrogram is too large.');
  // Shape is frequency-major: db[freq][time].
  need(Array.isArray(s.db) && s.db.length === f.length, 'spectrogram.db must have one row per frequency.');
  const floor = isNum(s.floor_db) ? s.floor_db : -80;
  const ceil = isNum(s.ceiling_db) ? s.ceiling_db : 0;
  need(floor >= -300 && ceil <= 300 && ceil > floor, 'spectrogram dB range is invalid.');
  const db = s.db.map((row, i) => finiteArray(row, `spectrogram.db[${i}]`, { max: LIMITS.maxSpecCols, min: -300, hi: 300 }));
  for (const row of db) need(row.length === t.length, 'spectrogram.db rows must match spectrogram.time_s.');
  return { time_s: t, frequency_hz: f, db, floor_db: floor, ceiling_db: ceil };
}

function cleanEvents(ev, off, dur) {
  if (ev === undefined || ev === null) return [];
  need(Array.isArray(ev) && ev.length <= LIMITS.maxEvents, 'events must be a bounded array.');
  return ev.map((e, i) => {
    need(isObj(e), `events[${i}] is not an object.`);
    need(isNum(e.start_s) && isNum(e.end_s), `events[${i}] needs finite start_s and end_s.`);
    need(e.start_s >= off - 1 && e.end_s <= off + dur + 1 && e.end_s > e.start_s, `events[${i}] is outside the analysed range or not ordered.`);
    const duration = isNum(e.duration_s) && e.duration_s >= 0 ? e.duration_s : e.end_s - e.start_s;
    return { start_s: e.start_s, end_s: e.end_s, duration_s: duration, peak_hz: isNum(e.peak_hz) && e.peak_hz > 0 ? e.peak_hz : null };
  });
}

/** Histograms are optional display aids: a bad one is dropped (the chart shows "no data"), not fatal. */
function cleanHistograms(h, warnings) {
  const out = {};
  if (!isObj(h)) return out;
  for (const [key, vkey] of [['pitch', 'counts'], ['interval', 'counts'], ['frequency_energy', 'power']]) {
    const x = h[key];
    if (!isObj(x)) continue;
    try {
      const edges = finiteArray(x.edges, `histograms.${key}.edges`, { max: LIMITS.maxHistBins + 1, min: -1e9, hi: 1e9 });
      const vals = finiteArray(x[vkey], `histograms.${key}.${vkey}`, { max: LIMITS.maxHistBins, min: 0, hi: 1e18 });
      need(edges.length === vals.length + 1, 'edges must be one longer than the values.');
      strictlyIncreasing(edges, 'edges');
      out[key] = { edges, [vkey]: vals, unit: str(x.unit, 16) };
    } catch (e) {
      if (!(e instanceof Bad)) throw e;
      warnings.push(`Ignored the ${key} distribution: ${e.message}`);
    }
  }
  return out;
}

function cleanSummary(s) {
  const out = {};
  if (!isObj(s)) return out;
  for (const k of Object.keys(s).slice(0, 64)) {
    const v = s[k];
    if (v === null || isNum(v) || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'string') out[k] = v.slice(0, 200);
  }
  return out;
}

function cleanQuality(q) {
  if (!isObj(q)) return undefined;
  return {
    engine: str(q.engine, 200),
    status: str(q.status, 40),
    metrics: isObj(q.metrics) ? plain(q.metrics) : {},
    notes: Array.isArray(q.notes) ? q.notes.filter((x) => typeof x === 'string').slice(0, LIMITS.maxNotes).map((x) => x.slice(0, LIMITS.maxString)) : [],
  };
}

function cleanProjection(p) {
  const out = {};
  if (!isObj(p)) return out;
  if (Array.isArray(p.explained_variance_ratio)) out.explained_variance_ratio = p.explained_variance_ratio.slice(0, 8).filter(isNum);
  if (Array.isArray(p.features)) out.features = p.features.slice(0, 64).filter((x) => typeof x === 'string').map((x) => x.slice(0, 60));
  if (Array.isArray(p.axes)) out.axes = p.axes.slice(0, 3).map((x) => (typeof x === 'string' ? x.slice(0, 60) : ''));
  if (typeof p.fit_scope === 'string') out.fit_scope = p.fit_scope.slice(0, 120);
  return out;
}

/**
 * Validate an already-parsed analysis export (schema 1). Returns {ok:true, result, warnings} with a NEWLY BUILT
 * result, or {ok:false, error}. The input is never mutated or reused. Exploration extras are dropped.
 */
export function validateAnalysis(raw) {
  const warnings = [];
  try {
    need(isObj(raw), 'The file is not a JSON object.');
    need(raw.schema_version === 1, `Unsupported schema version (${typeof raw.schema_version === 'number' ? raw.schema_version : 'missing'}); this viewer reads schema 1 exports.`);
    const source = cleanSource(raw.source);
    const config = cleanConfig(raw.config);
    const off = source.audio_offset_s, dur = source.analyzed_duration_s;
    const frames = cleanFrames(raw.frames, off, dur);
    const waveform = cleanWaveform(raw.waveform, off, dur);
    const spectrogram = cleanSpectrogram(raw.spectrogram, off, dur);
    const events = cleanEvents(raw.events, off, dur);
    const notes = Array.isArray(raw.notes) ? raw.notes.filter((x) => typeof x === 'string').slice(0, LIMITS.maxNotes).map((x) => x.slice(0, LIMITS.maxString)) : [];
    const histograms = cleanHistograms(raw.histograms, warnings);
    const result = {
      schema_version: 1, source, config, frames, waveform, spectrogram, events, histograms,
      summary: cleanSummary(raw.summary), projection: cleanProjection(raw.projection), notes,
    };
    const quality = cleanQuality(raw.quality);
    if (quality) result.quality = quality;
    return { ok: true, result, warnings };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, error: e.message };
    throw e;
  }
}

/** Parse + validate JSON text. Size is checked before parsing. Never throws for bad input. */
export function parseAnalysisText(text, { byteLength } = {}) {
  const size = Number.isFinite(byteLength) ? byteLength : (typeof text === 'string' ? text.length : 0);
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'The file is empty.' };
  if (size > LIMITS.maxJsonBytes) return { ok: false, error: `The file is ${(size / 1048576).toFixed(1)} MiB; the limit is ${LIMITS.maxJsonBytes / 1048576} MiB.` };
  let raw;
  try { raw = JSON.parse(text); } catch { return { ok: false, error: 'The file is not valid JSON.' }; }
  return validateAnalysis(raw);
}

/* ------------------------------------------------------------------ file kinds */

const MEDIA_EXT = /\.(wav|mp3|m4a|aac|flac|ogg|oga|opus|mp4|mov|m4v|webm|mkv)$/i;

/** 'json' | 'media' | null — from the file's name/type only (nothing is read). */
export function classifyFile(file) {
  const name = file && typeof file.name === 'string' ? file.name : '';
  const type = file && typeof file.type === 'string' ? file.type : '';
  if (/\.json$/i.test(name) || type === 'application/json') return 'json';
  if (/^(audio|video)\//.test(type) || MEDIA_EXT.test(name)) return 'media';
  return null;
}

/* ------------------------------------------------------------------ URL policy */

/**
 * Media may only load from: the bundled relative demo audio (same origin as the page) or a blob: URL this page
 * created itself (passed in `ownBlobs`). Everything else, including any URL from a JSON file, is refused.
 */
export function isTrustedMediaUrl(url, { base, ownBlobs = new Set(), allowBundled = true } = {}) {
  if (typeof url !== 'string' || !url) return false;
  if (ownBlobs.has(url)) return true;
  if (!allowBundled || url !== BUNDLED_AUDIO_URL) return false;
  try {
    return new URL(url, base).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------- timing + pairing */

export const TIMING = Object.freeze({ original: 'original', decoded: 'decoded' });

/** source time = media time + offset. Original recording: offset 0. Decoded analysis audio: audio_offset_s. */
export function timingOffset(src, mode) {
  if (mode === TIMING.decoded) return isNum(src && src.audio_offset_s) ? src.audio_offset_s : 0;
  return 0;
}

/** Original-recording sync is only trusted when the analysis recorded offset 0 and no playback warning. */
export function originalSyncKnown(src) {
  return !!src && (!isNum(src.audio_offset_s) || src.audio_offset_s === 0) && !src.playback_reason && (src.playback === null || src.playback === undefined || src.playback === 'source');
}

/** Default picker choice for newly opened media: original only when its sync is known, else decoded. */
export function defaultTimingMode(src, { bundled = false } = {}) {
  if (bundled) return TIMING.decoded;
  return originalSyncKnown(src) ? TIMING.original : TIMING.decoded;
}

/** Human-readable timing notes for the chosen mode. Never claims accurate sync it cannot know. */
export function timingNotes(src, mode) {
  const off = isNum(src && src.audio_offset_s) ? src.audio_offset_s : 0;
  const notes = [];
  if (mode === TIMING.decoded) {
    notes.push(off !== 0
      ? `Decoded analysis audio timing: source time = media time + ${off.toFixed(3)} s. Use the decoded WAV from the local app; an original video will not line up.`
      : 'Decoded analysis audio timing: source time = media time.');
  } else if (originalSyncKnown(src)) {
    notes.push('Original recording timing: source time = media time (the analysis recorded no start offset).');
  } else {
    notes.push(`Original recording timing is not verified for this analysis${off !== 0 ? ` (audio offset ${off.toFixed(3)} s)` : ''}${src && src.playback_reason ? `: ${src.playback_reason}` : ''}. Sync with the picture may be off. For accurate sync use the decoded analysis WAV with “Decoded analysis audio” timing.`);
  }
  return notes;
}

const stem = (name) => String(name || '').replace(/\.[^.\\/]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * Compare a chosen media file with the loaded analysis. Returns {hard, warnings}. `hard` means the recording is
 * clearly too short to be the analysed one (do not attach). Warnings are hints, not a provenance guarantee.
 */
export function compareMedia(src, media, mode = TIMING.original) {
  const warnings = [];
  let hard = false;
  const dur = media && isNum(media.duration) && media.duration > 0 ? media.duration : null;
  const off = timingOffset(src, mode);
  const end = (isNum(src.audio_offset_s) ? src.audio_offset_s : 0) + src.analyzed_duration_s;
  const mediaEnd = dur === null ? null : dur + off; // in source time
  const tol = Math.max(0.5, 0.02 * src.analyzed_duration_s);
  if (dur === null) warnings.push('The recording length is not known yet, so it could not be compared with the analysis.');
  else if (mediaEnd < end - tol) {
    hard = true;
    warnings.push(`This recording is ${dur.toFixed(1)} s long but the analysis covers up to ${end.toFixed(1)} s, so it does not appear to match.`);
  } else if (isNum(src.source_duration_s) && mode === TIMING.original && Math.abs(dur - src.source_duration_s) > Math.max(tol, 0.02 * src.source_duration_s)) {
    warnings.push(`Recording length ${dur.toFixed(1)} s differs from the analysed source (${src.source_duration_s.toFixed(1)} s). It may be a different file.`);
  } else if (mode === TIMING.decoded && Math.abs(dur - src.analyzed_duration_s) > tol) {
    warnings.push(`Decoded audio length ${dur.toFixed(1)} s differs from the analysed length ${src.analyzed_duration_s.toFixed(1)} s. It may not be the decoded WAV for this analysis.`);
  }
  if (src.truncated && dur !== null && dur > end + tol) {
    warnings.push(`The analysis covers only the first ${src.analyzed_duration_s.toFixed(1)} s of this ${dur.toFixed(1)} s recording; playback stops at the analysed end.`);
  }
  if (media && media.name && src.name && mode === TIMING.original && stem(media.name) !== stem(src.name)) {
    warnings.push(`File name “${String(media.name).slice(0, 80)}” differs from the analysed “${String(src.name).slice(0, 80)}”. Check that it is the same recording.`);
  }
  return { hard, warnings };
}

/**
 * What to do with media when new analysis JSON is opened.
 *  attached: 'none' | 'bundled' | 'user'  — media currently wired to the shown analysis
 *  pending : a user-opened recording waiting for its analysis (opened while no analysis was shown)
 * 'attach-pending' only for that explicit pending recording; otherwise any old media is detached and the user
 * is asked to open the matching recording (never silently keep audio from a different analysis).
 */
export function planJsonLoad({ attached = 'none', pending = false } = {}) {
  if (pending) return attached === 'none' ? 'attach-pending' : 'detach-then-attach-pending';
  return attached === 'none' ? 'none' : 'detach';
}

/** Short user-facing message for the media/analysis pairing state. */
export function pairingMessage({ hasData, hasMedia, bundled = false, name = '' }) {
  if (hasData && hasMedia) return bundled ? 'Bundled demo, a real robin field recording: analysis and audio loaded. Press Play to listen.' : `Analysis and recording${name ? ` (${name})` : ''} are paired. Press Play to listen.`;
  if (hasData) return 'Open matching recording to hear sound.';
  if (hasMedia) return 'Recording ready; open matching analysis JSON for plots.';
  return 'Open an analysis JSON export and its recording.';
}
