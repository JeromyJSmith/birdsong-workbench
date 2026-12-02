// app.js — Birdsong Workbench front end (browser-native ES modules, no dependencies).
// All text from files, servers and notes is bound with textContent; nothing here
// uses innerHTML, eval or inline handlers.

import { FeatureMap, Timeline, Histogram, drawPitchLegend, fmtHz, fmtHzTick, fmtSec, fmtFixed, isNum } from './plots.js';
import { buildToneModel, frameOccupancyScale, nearestContributingFrame, nodeRadius, durationForRadius, pitchColor } from './tones.js';
import { createMicrophoneCapture } from './capture.js';
import { ScienceLab } from './science.js';
import {
  LIMITS, TIMING, BUNDLED_ANALYSIS_URL, BUNDLED_AUDIO_URL, BUNDLED_CREDIT, isStaticRuntime, parseAnalysisText, classifyFile,
  planJsonLoad, compareMedia, defaultTimingMode, timingOffset, timingNotes, pairingMessage,
} from './viewer.js';

/* ------------------------------------------------------------------ basics */

const $ = (id) => document.getElementById(id);
const STATIC = isStaticRuntime(); // Pages bundle only: <html data-runtime="static">. Never auto-detected.
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const POLL_MS = 400;
const POLL_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_EVENT_ROWS = 200;
const JOB_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const FRAME_KEYS = [
  'time_s', 'rms_dbfs', 'centroid_hz', 'bandwidth_hz', 'rolloff_hz', 'flatness', 'zcr',
  'dominant_hz', 'f0_hz', 'voicing_probability', 'onset_strength', 'pca', 'physical',
];

const els = {
  main: $('main'), upload: $('btn-upload'), demo: $('btn-demo'), file: $('file'), record: $('btn-record'),
  rec: $('rec'), recState: $('rec-state'), recTime: $('rec-time'), recDevice: $('rec-device'),
  recStop: $('btn-rec-stop'), recCancel: $('btn-rec-cancel'),
  settings: $('settings'), preset: $('preset'), channel: $('channel'), apply: $('btn-apply'),
  status: $('status'), stop: $('btn-stop'), progress: $('progress'), exportBtn: $('btn-export'),
  error: $('error'), errorText: $('error-text'), errorClose: $('btn-error-close'), limits: $('limits'),
  map: $('map'), mapEmpty: $('map-empty'), mapAxes: $('map-axes'), reset: $('btn-reset'),
  camera: $('camera'), toneInfo: $('tone-info'), pitchKey: $('pitch-key'), legendSize: $('legend-size'), legendActive: $('legend-active'),
  video: $('video'), videoPh: $('video-ph'), play: $('btn-play'), seek: $('seek'), timeText: $('time-text'),
  selRow: $('sel-row'), selText: $('sel-text'), playSel: $('btn-play-sel'), clearSel: $('btn-clear-sel'),
  readouts: $('readouts'), nowIndex: $('now-index'),
  showF0: $('show-f0'), probe: $('probe'), stack: $('tl-stack'), wave: $('wave'), spec: $('spec'),
  selection: $('selection'), playhead: $('playhead'), tlEmpty: $('tl-empty'),
  hist: $('hist'), histDesc: $('hist-desc'), summary: $('summary'), distPanel: $('dist-panel'),
  details: $('details'), detailsTitle: $('details-title'), notes: $('notes'),
  kvSource: $('kv-source').tBodies[0], kvConfig: $('kv-config').tBodies[0],
  kvProjection: $('kv-projection').tBodies[0], kvSummary: $('kv-summary').tBodies[0],
  eventsBody: $('events-table').tBodies[0], eventsNote: $('events-note'),
  // static viewer only (present but hidden in local mode)
  openJson: $('btn-open-json'), openMedia: $('btn-open-media'), fileJson: $('file-json'), fileMedia: $('file-media'),
  svSettings: $('sv-settings'), svNote: $('sv-media-note'), svTimingWrap: $('sv-timing-wrap'), svTiming: $('sv-timing'),
  svTimingNote: $('sv-timing-note'),
};

/* ------------------------------------------------------------------- state */

const state = {
  token: 0,            // bumped on every new source / cancel; stale async work compares against it
  abort: null,         // AbortController of the in-flight request/poll
  busy: false,
  target: null,        // {kind:'demo'} | {kind:'file', file}
  settings: { preset: els.preset.value, channel: els.channel.value },
  data: null,          // prepared result (see prepare())
  mode: 'tones',       // 'tones' | 'pca' | 'physical' | 'pitchpath'
  dist: 'pitch',
  t: 0,                // current source time (s); authoritative UI time
  activeIdx: -2,
  mediaMode: 'none',   // 'source' | 'audio' | 'none'
  mediaOffset: 0,      // source time = media.currentTime + mediaOffset
  selection: null,     // {a,b}
  playUntil: null,
  raf: 0,
  readoutCells: null,
  fallbackReason: '',
  micInfo: null,       // {limitReached, warning} when the displayed result came from a microphone clip
};

/* --------------------------------------------------------------- API layer */

class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}
const isAbort = (e) => e && (e.name === 'AbortError' || e.code === 20);

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

async function apiJson(url, init = {}) {
  let res;
  try {
    res = await fetch(url, { cache: 'no-store', credentials: 'same-origin', ...init });
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new ApiError('Cannot reach the local server. Is run.sh still running?');
  }
  const body = parseJson(await res.text());
  if (!res.ok) throw new ApiError(body && typeof body.error === 'string' ? body.error : `Request failed (HTTP ${res.status}).`, res.status);
  if (body === null) throw new ApiError('The server sent an unreadable response.', res.status);
  return body;
}

/** Raw-body upload. XHR is used only because fetch cannot report upload progress. */
function uploadFile(file, query, signal, onProgress) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    let name = 'upload';
    try { name = encodeURIComponent(Array.from(file.name || 'upload').slice(0, 120).join('')); } catch { /* lone surrogate */ }
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/analyze?${query}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', name);
    xhr.responseType = 'text';
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      const body = parseJson(xhr.responseText);
      if (xhr.status >= 200 && xhr.status < 300 && body) resolve(body);
      else reject(new ApiError(body && typeof body.error === 'string' ? body.error : `Upload failed (HTTP ${xhr.status}).`, xhr.status));
    };
    xhr.onerror = () => reject(new ApiError('Upload failed: cannot reach the local server.'));
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DOMException('Aborted', 'AbortError')); return; }
    const id = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(id); reject(new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function pollJob(id, token, signal) {
  const started = performance.now();
  let failures = 0;
  for (;;) {
    if (token !== state.token) throw new DOMException('Stale', 'AbortError');
    if (performance.now() - started > POLL_TIMEOUT_MS) throw new ApiError('Analysis is taking too long; stopped waiting.');
    let job;
    try {
      job = await apiJson(`/api/jobs/${encodeURIComponent(id)}`, { signal });
      failures = 0;
    } catch (e) {
      if (isAbort(e)) throw e;
      if ((e.status >= 400 && e.status < 500) || ++failures > 4) throw e;
      await sleep(POLL_MS * 2, signal);
      continue;
    }
    if (token !== state.token) throw new DOMException('Stale', 'AbortError');
    if (job.status === 'done') {
      if (!job.result) throw new ApiError('The job finished without a result.');
      return job.result;
    }
    if (job.status === 'error') throw new ApiError(typeof job.message === 'string' && job.message ? job.message : 'Analysis failed.');
    const frac = isNum(job.progress) ? clamp(job.progress, 0, 1) : 0;
    const label = job.status === 'queued' ? 'Queued' : 'Analyzing';
    setProgress(frac, `${label}${job.message ? ` — ${job.message}` : ''} (${Math.round(frac * 100)}%)`);
    await sleep(POLL_MS, signal);
  }
}

/* ---------------------------------------------------------------- status UI */

function setStatus(text) {
  els.status.textContent = text;
}
function setProgress(frac, text) {
  els.progress.classList.remove('idle');
  els.progress.value = frac;
  if (text) setStatus(text);
}
function showError(message) {
  els.errorText.textContent = message;
  els.error.hidden = false;
}
function clearError() {
  els.error.hidden = true;
  els.errorText.textContent = '';
}
function setBusy(busy) {
  state.busy = busy;
  document.body.classList.toggle('is-busy', busy);
  els.main.setAttribute('aria-busy', String(busy));
  for (const c of [els.upload, els.demo, els.preset, els.channel, els.apply]) c.disabled = busy;
  refreshRecordButton();
  els.stop.hidden = !busy;
  if (!busy) {
    els.progress.classList.add('idle');
    els.progress.value = 0;
  }
  refreshApply();
  refreshExport();
}
function refreshApply() {
  const dirty = els.preset.value !== state.settings.preset || els.channel.value !== state.settings.channel;
  els.apply.hidden = !(dirty && state.target) || state.busy || capture.state !== 'idle';
}
function refreshExport() {
  els.exportBtn.disabled = !state.data || state.busy;
}

/* -------------------------------------------------- microphone clip recording
   One explicit clip (<= 60 s). No permission prompt until "Record clip" is pressed. The finished File goes
   through the same upload + analysis path as a chosen file. This is not monitoring or species detection. */

const MIC_MAX_MS = 60000;
const micSupported = !!(globalThis.navigator?.mediaDevices?.getUserMedia && typeof globalThis.MediaRecorder === 'function');
const MIC_ERRORS = {
  unsupported: 'This browser or page context cannot record from a microphone (it needs getUserMedia and MediaRecorder).',
  'permission-denied': 'Microphone access was blocked. Allow it for this site in the browser’s permission settings, then press Record clip again.',
  'no-device': 'No microphone was found.',
  'capture-failed': 'The microphone could not be opened; another app may be using it.',
  'recorder-failed': 'The browser’s recorder failed.',
  'track-ended': 'The microphone stopped delivering audio, so the clip ends early.',
  'empty-recording': 'The recording contained no audio.',
  'stop-failed': 'The recording could not be finished cleanly. The microphone was released.',
  'stop-timeout': 'The recorder did not stop in time. The microphone was released.',
  'callback-failed': 'A recording callback failed. The microphone was released.',
};
const micClock = (ms) => {
  const s = Math.floor(Math.max(0, ms) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
let micClip = { limitReached: false, warning: null };

const capture = createMicrophoneCapture({
  maxDurationMs: MIC_MAX_MS,
  onState: renderMicState,
  onFile: (file) => startAnalysis({ kind: 'file', file, mic: { ...micClip } }),
  onError: (err) => {
    const msg = MIC_ERRORS[err?.code] || 'Microphone recording failed.';
    if (err?.code === 'track-ended') micClip.warning = msg; // the partial clip is still delivered, then analyzed
    else showError(msg);
  },
});

function refreshRecordButton() {
  const idle = capture.state === 'idle';
  els.record.disabled = !micSupported || state.busy || !idle;
  els.record.title = micSupported ? '' : 'Microphone recording is not available in this browser or context.';
}

let lastMicState = 'idle';
const MIC_STATUS = {
  requesting: 'Waiting for microphone permission…',
  recording: 'Recording one clip. Press “Stop and analyze” when done.',
  stopping: 'Finishing the clip…',
};

function renderMicState({ state: st, elapsedMs, maxDurationMs, label }) {
  const active = st !== 'idle';
  const focusInside = els.rec.contains(document.activeElement);
  els.rec.hidden = !active;
  els.rec.dataset.state = st;
  if (st === 'requesting') micClip = { limitReached: false, warning: null };
  if (st === 'stopping' && elapsedMs >= maxDurationMs) micClip.limitReached = true;
  els.recState.textContent = st === 'requesting' ? MIC_STATUS.requesting
    : st === 'stopping' ? 'Finishing the clip…' : 'Recording from the microphone';
  els.recTime.hidden = st !== 'recording' && st !== 'stopping';
  els.recTime.textContent = `${micClock(elapsedMs)} / ${micClock(maxDurationMs)}`;
  els.recDevice.hidden = els.recTime.hidden;
  els.recDevice.textContent = label ? `Input device: ${label}` : 'Input device: browser default (name not exposed)';
  els.recStop.disabled = st !== 'recording';
  els.recCancel.disabled = !active;
  if (st !== lastMicState && MIC_STATUS[st]) setStatus(MIC_STATUS[st]); // transitions only: no 4 Hz chatter
  if (st === 'recording' && lastMicState !== 'recording' && !focusInside) els.recStop.focus();
  if (!active && focusInside) els.record.focus();
  lastMicState = st;
  refreshRecordButton();
  refreshApply();
}

async function startRecording() {
  if (STATIC) return; // the static viewer never opens the microphone, even if a hidden button is clicked
  if (state.busy || capture.state !== 'idle' || !micSupported) return;
  pauseMedia(); // never let the speakers feed the microphone
  clearError();
  try {
    await capture.start();
  } catch (e) {
    // 'busy' = a second press while a clip is active (nothing to report). Every other failure was already
    // delivered to onError before start() rejected, so it must not surface a second time.
    if (e?.code !== 'busy') refreshRecordButton();
  }
}

els.record.addEventListener('click', startRecording);
els.recStop.addEventListener('click', () => { capture.stop(); });
els.recCancel.addEventListener('click', () => {
  capture.cancel();
  setStatus('Recording cancelled. Nothing was uploaded and the microphone is released.');
});
// Leaving the page releases the microphone and never uploads.
window.addEventListener('pagehide', () => { capture.cancel(); if (STATIC) svDetachMedia(); });

/* ------------------------------------------------------------ run analysis */

function cancelCurrent() {
  state.token++;
  if (state.abort) state.abort.abort();
  state.abort = null;
}

async function startAnalysis(target) {
  if (STATIC) return; // the static viewer has no analysis backend: no upload, no API call, ever
  // Choosing any other source (sample, file, drop) discards a recording in progress: tracks stop, nothing uploads.
  if (!target.mic && capture.state !== 'idle') capture.cancel();
  cancelCurrent();
  const token = state.token;
  const ac = new AbortController();
  state.abort = ac;
  const settings = { preset: els.preset.value, channel: els.channel.value };
  const query = new URLSearchParams(settings).toString();
  clearError();
  pauseMedia();
  state.target = target;
  setBusy(true);
  setProgress(0, target.mic ? 'Uploading the recorded clip…' : target.kind === 'file' ? 'Uploading…' : 'Requesting sample analysis…');
  try {
    let job;
    if (target.kind === 'file') {
      const file = target.file;
      if (!file.size) throw new ApiError('That file is empty.');
      if (file.size > MAX_UPLOAD_BYTES) throw new ApiError(`That file is ${(file.size / 1048576).toFixed(0)} MiB; the limit is 200 MiB.`);
      job = await uploadFile(file, query, ac.signal, (f) => {
        if (token === state.token) setProgress(f, `Uploading… ${Math.round(f * 100)}%`);
      });
    } else {
      job = await apiJson(`/api/demo?${query}`, { method: 'POST', signal: ac.signal });
    }
    if (token !== state.token) return;
    if (!job || typeof job.id !== 'string' || !JOB_ID_RE.test(job.id)) throw new ApiError('The server returned an invalid job id.');
    setProgress(0, 'Queued…');
    const result = await pollJob(job.id, token, ac.signal);
    if (token !== state.token) return;
    state.settings = settings;
    state.micInfo = target.mic || null; // describes the result now on screen (not a later failed attempt)
    applyResult(result);
  } catch (e) {
    if (token !== state.token || isAbort(e)) return;
    state.settings = settings;
    showError(e instanceof Error && e.message ? e.message : 'Analysis failed.');
    setStatus(state.data ? 'Analysis failed; showing the previous result.' : 'Analysis failed.');
  } finally {
    if (token === state.token) {
      state.abort = null;
      setBusy(false);
    }
  }
}

/* ------------------------------------------------------- result validation */

function num(v) {
  return isNum(v) ? v : NaN;
}

function prepare(result) {
  if (!result || typeof result !== 'object') throw new Error('The server returned no result.');
  if (result.schema_version !== 1) throw new Error(`Unsupported result schema version (${String(result.schema_version)}).`);
  const { source: src, config: cfg, frames: fr } = result;
  if (!src || typeof src !== 'object' || !cfg || typeof cfg !== 'object' || !fr || typeof fr !== 'object') {
    throw new Error('The result is missing source, config or frames.');
  }
  if (!Array.isArray(fr.time_s)) throw new Error('The result has no frame times.');
  const n = fr.time_s.length;
  for (const k of FRAME_KEYS) {
    if (!Array.isArray(fr[k]) || fr[k].length !== n) throw new Error(`Result frames.${k} does not match the frame count.`);
  }
  const times = Float64Array.from(fr.time_s, (v) => (isNum(v) ? v : NaN));
  const sr = num(cfg.sample_rate);
  const hop = isNum(cfg.hop_length) && sr > 0 ? cfg.hop_length / sr : 0.01;
  const T0 = isNum(src.audio_offset_s) ? src.audio_offset_s : 0;
  let T1 = T0 + (isNum(src.analyzed_duration_s) ? src.analyzed_duration_s : 0);
  if (n && isNum(times[n - 1])) T1 = Math.max(T1, times[n - 1] + hop / 2);
  for (const part of [result.spectrogram?.time_s, result.waveform?.time_s]) {
    if (Array.isArray(part) && part.length && isNum(part[part.length - 1])) T1 = Math.max(T1, part[part.length - 1]);
  }
  if (!(T1 > T0)) T1 = T0 + 1;
  const voiced = fr.f0_hz.map((v) => isNum(v) && v > 0);
  // Tone nodes weight by voiced source time inside the analysed range (not the padded display range).
  const A1 = isNum(src.analyzed_duration_s) && src.analyzed_duration_s > 0 ? T0 + src.analyzed_duration_s : T1;
  const tones = buildToneModel({ times, f0: fr.f0_hz, centroid: fr.centroid_hz, rms: fr.rms_dbfs, hop, t0: T0, t1: A1 });
  return {
    result, src, cfg, fr, n, times, hop, T0, T1, voiced, tones,
    frameColors: fr.f0_hz.map((v) => pitchColor(v)),
    frameScales: frameOccupancyScale(tones, n),
    events: Array.isArray(result.events) ? result.events : [],
    summary: result.summary && typeof result.summary === 'object' ? result.summary : {},
    projection: result.projection && typeof result.projection === 'object' ? result.projection : {},
    // Visible notes = analysis notes + quality notes (adapter basis, duplicated mono, noise uncertainty); built fresh
    // from `result` on every prepare(), deduplicated, so re-rendering never doubles them.
    notes: [...new Set([result.notes, result.quality && result.quality.notes]
      .flatMap((a) => (Array.isArray(a) ? a : [])).filter((s) => typeof s === 'string'))],
  };
}

/* --------------------------------------------------------------- the views */

const map = new FeatureMap(els.map, {
  // Frame views: the point index is the frame index. Tone view: it is a node index, so go through the node's
  // contributing frames and take the one nearest the current playhead.
  onPick: (i) => {
    const d = state.data;
    if (!d) return;
    if (state.mode === 'tones') {
      const f = nearestContributingFrame(d.tones.nodes[i], state.t);
      if (f >= 0) seekUser(d.times[f]);
    } else seekUser(d.times[i]);
  },
  onStep: (d) => stepFrame(d),
  onCamera: (name) => { els.camera.value = name; },
});
const MODES = ['tones', 'pca', 'physical', 'pitchpath'];
const isPlaying = () => state.mediaMode !== 'none' && !video.paused && !video.ended && !document.hidden;
const timeline = new Timeline({ wave: els.wave, spec: els.spec, stack: els.stack });
const hist = new Histogram(els.hist);

/* Science lab: exploratory maths/DSP illustrations (collapsed by default). Constructed before any analysis can finish
   (no TDZ); callbacks are lazy and use hoisted function declarations. */
const science = new ScienceLab(els.details, { onSeek: (t) => seekUser(t), onChange: () => refreshExport() });


function applyResult(result, prepared = null) {
  let d;
  try {
    d = prepared || prepare(result);
  } catch (e) {
    showError(e.message);
    setStatus('The result could not be displayed.');
    return;
  }
  clearError();
  state.data = d;
  science.setData(result);
  state.t = d.T0;
  state.activeIdx = -2;
  state.selection = null;
  state.playUntil = null;
  els.tlEmpty.hidden = true;
  els.playhead.hidden = false;

  rebuildMap();
  timeline.setData({
    t0: d.T0, t1: d.T1, waveform: result.waveform, spectrogram: result.spectrogram,
    f0Times: d.times, f0Values: d.fr.f0_hz, hop: d.hop, events: d.events,
  });
  renderDist();
  setupMedia();
  renderDetails();
  renderLimits();
  refreshTransport();
  setTime(d.T0, true);
  updateSelectionUI();
  refreshExport();

  const span = fmtSec(d.T1 - d.T0, 1);
  const name = typeof d.src.name === 'string' && d.src.name ? d.src.name : 'recording';
  setStatus(STATIC ? `Ready — ${name}: ${d.n} frames over ${span}. ${svPairingText()}` : `Ready — ${name}: ${d.n} frames over ${span}. Audio is paused.`);
}

const rangeOf = (arr, positive) => {
  let lo = Infinity, hi = -Infinity;
  for (const v of arr) if (isNum(v) && (!positive || v > 0)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  return lo <= hi ? [lo, hi] : null;
};
const dbfsLabel = (v) => `${v.toFixed(0)} dBFS`;

function setMapEmpty(text) {
  els.mapEmpty.hidden = !text;
  if (text) els.mapEmpty.textContent = text;
}

function updateLegend() {
  for (const li of document.querySelectorAll('.legend [data-views]')) li.hidden = !li.dataset.views.split(' ').includes(state.mode);
  els.legendActive.textContent = state.mode === 'tones' ? 'current tone (frame under the playhead)' : 'current frame';
}

function rebuildTones(d) {
  const { nodes, maxDurationS, totalVoicedS } = d.tones;
  const top = new Set([...nodes.keys()].sort((a, b) => nodes[b].durationS - nodes[a].durationS).slice(0, 1)); // one static label: more collide with the axis text
  const rc = rangeOf(nodes.map((n) => n.centroidHz), false);
  const rr = rangeOf(nodes.map((n) => n.rmsDbfs), false);
  const rf = rangeOf(nodes.map((n) => n.meanHz), true);
  const labels = {
    x: { name: 'mean F0 (log Hz)', lo: rf ? fmtHz(rf[0]) : '', hi: rf ? fmtHz(rf[1]) : '' },
    y: { name: 'mean centroid (Hz)', lo: rc ? fmtHz(rc[0]) : '', hi: rc ? fmtHz(rc[1]) : '' },
    z: { name: 'mean RMS (dBFS)', lo: rr ? dbfsLabel(rr[0]) : '', hi: rr ? dbfsLabel(rr[1]) : '' },
  };
  els.mapAxes.textContent = 'Tone nodes: confident pYIN F0 grouped into fixed 1/12-octave (about one semitone) bands, labelled by band-centre Hz. Bands are not claimed to be musical notes; a trill sweeps through several. x mean F0 (log Hz), y mean spectral centroid, z mean frame RMS, each a voiced-time-weighted mean; axes are normalized for display and their ends show the measured range.';
  els.legendSize.textContent = nodes.length
    ? `node area = total voiced time in this recording (largest ${maxDurationS.toFixed(2)} s; ${durationForRadius(10, maxDurationS).toFixed(2)} s = half the radius)`
    : 'node area = total voiced time in this recording';
  setMapEmpty(nodes.length ? null : 'No confident pitch in this recording, so there are no tone nodes. Try PCA or Physical.');
  map.setData({
    points: nodes.map((n) => [Math.log(n.meanHz), n.centroidHz, n.rmsDbfs]),
    labels,
    nodes: nodes.map((n, k) => ({ r: nodeRadius(n.durationS, maxDurationS), color: pitchColor(n.hz), hits: n.hits, label: top.has(k) ? fmtHz(n.hz) : '' })),
    allHits: d.tones.allHits,
    activeLabel: (k) => `${fmtHz(nodes[k].hz)} · ${state.t.toFixed(2)} s`,
  });
  els.map.setAttribute('aria-label', `3D tone-node view, ${nodes.length} tone nodes from ${totalVoicedS.toFixed(2)} s of voiced time`);
}

function rebuildMap() {
  const d = state.data;
  if (!d) return;
  const mode = state.mode;
  els.toneInfo.hidden = mode !== 'tones';
  updateLegend();
  if (mode === 'tones') {
    rebuildTones(d);
    map.setActive(activeVisual(state.activeIdx));
    updateToneInfo();
    return;
  }
  const common = { voiced: d.voiced, times: d.times, colors: d.frameColors, scales: d.frameScales };
  let aria;
  if (mode === 'pca') {
    const ev = Array.isArray(d.projection.explained_variance_ratio) ? d.projection.explained_variance_ratio : [];
    const names = Array.isArray(d.projection.axes) ? d.projection.axes : ['PC1', 'PC2', 'PC3'];
    const labels = {};
    ['x', 'y', 'z'].forEach((k, i) => {
      labels[k] = { name: String(names[i] ?? `PC${i + 1}`), hi: isNum(ev[i]) ? `${(ev[i] * 100).toFixed(0)}%` : '' };
    });
    const pct = ev.map((v) => (isNum(v) ? (v * 100).toFixed(0) : '?')).join(' / ');
    els.mapAxes.textContent = `PCA of standardized MFCC + spectral features, ${d.projection.fit_scope || 'this recording'} only; variance ${pct} %. Axes are statistical components (PC1–PC3), not named sound qualities. Positions are not comparable between recordings. Colour = F0 where voiced; size subtly follows how much voiced time the frame's pitch band holds. While playing, a glowing point with a fading tracer follows the actual frames over about the last 5 pitch changes (rough grouping, not note detection), coloured by pitch; the dim cloud is every frame.`;
    setMapEmpty(null);
    map.setData({ ...common, points: d.fr.pca, labels, uniform: true, comet: true, f0: d.fr.f0_hz });
    aria = 'PCA';
  } else if (mode === 'physical') {
    const rd = rangeOf(d.fr.dominant_hz, true);
    const rc = rangeOf(d.fr.centroid_hz, false);
    const rr = rangeOf(d.fr.rms_dbfs, false);
    const labels = {
      x: { name: 'dominant freq (log)', lo: rd ? fmtHz(rd[0]) : '', hi: rd ? fmtHz(rd[1]) : '' },
      y: { name: 'centroid', lo: rc ? fmtHz(rc[0]) : '', hi: rc ? fmtHz(rc[1]) : '' },
      z: { name: 'RMS', lo: rr ? dbfsLabel(rr[0]) : '', hi: rr ? dbfsLabel(rr[1]) : '' },
    };
    els.mapAxes.textContent = 'Physical map: x log dominant frequency (strongest spectral bin, not pitch), y spectral centroid, z RMS level. Each axis is normalized for display; axis ends show this recording’s min and max. Colour = F0 where voiced.';
    setMapEmpty(null);
    map.setData({ ...common, points: d.fr.physical, labels });
    aria = 'physical';
  } else {
    const f0 = d.fr.f0_hz;
    const rf = rangeOf(f0, true);
    const rr = rangeOf(d.fr.rms_dbfs, false);
    const labels = {
      x: { name: 'time (s)', lo: `${d.T0.toFixed(1)} s`, hi: `${d.T1.toFixed(1)} s` },
      y: { name: 'F0 (log Hz)', lo: rf ? fmtHz(rf[0]) : '', hi: rf ? fmtHz(rf[1]) : '' },
      z: { name: 'RMS', lo: rr ? dbfsLabel(rr[0]) : '', hi: rr ? dbfsLabel(rr[1]) : '' },
    };
    els.mapAxes.textContent = 'Pitch path: x source time, y estimated F0 (log Hz, confident pYIN frames only), z frame RMS level. Unvoiced frames are dropped and the line is broken across them.';
    setMapEmpty(rf ? null : 'No confident pitch in this recording, so the pitch path is empty. Try PCA or Physical.');
    map.setData({
      ...common,
      points: Array.from({ length: d.n }, (_, i) => [d.times[i], isNum(f0[i]) && f0[i] > 0 ? Math.log(f0[i]) : NaN, d.fr.rms_dbfs[i]]),
      labels,
    });
    aria = 'pitch path';
  }
  map.setActive(activeVisual(state.activeIdx));
  els.map.setAttribute('aria-label', `3D feature map, ${aria} view, ${d.n} analysis frames`);
}

function setMode(mode) {
  if (!MODES.includes(mode)) return;
  state.mode = mode;
  for (const b of document.querySelectorAll('.seg [data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  rebuildMap();
}

/** Map index to highlight for a source frame: the frame itself, or its tone node in the tone view. */
function activeVisual(frameIdx) {
  const d = state.data;
  if (!d || frameIdx < 0) return -1;
  return state.mode === 'tones' ? d.tones.frameNode[frameIdx] ?? -1 : frameIdx;
}

function updateToneInfo() {
  const d = state.data;
  if (!d || state.mode !== 'tones') return;
  const { nodes } = d.tones;
  const k = activeVisual(state.activeIdx);
  if (!nodes.length) els.toneInfo.textContent = 'No tone nodes: no confident F0 was measured.';
  else if (k < 0) els.toneInfo.textContent = state.activeIdx >= 0 ? 'Current frame has no confident pitch. Click a node to seek to its nearest occurrence.' : 'Click a node to seek to its nearest occurrence.';
  else {
    const n = nodes[k];
    els.toneInfo.textContent = `Band ${fmtHz(n.hz)} (${Math.round(n.loHz)}–${Math.round(n.hiHz)} Hz) · ${n.durationS.toFixed(2)} s voiced in this recording · ${n.frames.length} frames · ${n.hits.length} entr${n.hits.length === 1 ? 'y' : 'ies'}`;
  }
}

/* ----------------------------------------------------------------- readouts */

const READOUTS = [
  { key: 'rms_dbfs', label: 'Level', unit: 'dBFS', fmt: (v) => v.toFixed(1) },
  { key: 'f0_hz', label: 'F0', unit: 'Hz', fmt: (v) => v.toFixed(1), none: 'unvoiced', accent: true, title: 'Fundamental frequency from pitch tracking; empty when unvoiced' },
  { key: 'voicing_probability', label: 'Voicing', unit: 'p', fmt: (v) => v.toFixed(2) },
  { key: 'dominant_hz', label: 'Dominant', unit: 'Hz', fmt: (v) => Math.round(v).toLocaleString('en-US'), title: 'Strongest spectral bin — not a pitch estimate' },
  { key: 'centroid_hz', label: 'Centroid', unit: 'Hz', fmt: (v) => Math.round(v).toLocaleString('en-US') },
  { key: 'bandwidth_hz', label: 'Bandwidth', unit: 'Hz', fmt: (v) => Math.round(v).toLocaleString('en-US') },
  { key: 'rolloff_hz', label: 'Rolloff', unit: 'Hz', fmt: (v) => Math.round(v).toLocaleString('en-US') },
  { key: 'flatness', label: 'Flatness', unit: '0–1', fmt: (v) => v.toFixed(3), title: 'Spectral flatness: 0 tonal, 1 noise-like' },
  { key: 'zcr', label: 'ZCR', unit: '', fmt: (v) => v.toFixed(3), title: 'Zero-crossing rate' },
  { key: 'onset_strength', label: 'Onset', unit: 'a.u.', fmt: (v) => v.toFixed(2), title: 'Onset strength, arbitrary units' },
];

function buildReadouts() {
  state.readoutCells = READOUTS.map((r) => {
    const row = document.createElement('div');
    row.className = 'row';
    const dt = document.createElement('dt');
    dt.textContent = r.label;
    if (r.title) dt.title = r.title;
    const dd = document.createElement('dd');
    const val = document.createElement('span');
    val.className = r.accent ? 'val accent' : 'val';
    val.textContent = '—';
    const unit = document.createElement('span');
    unit.className = 'unit';
    unit.textContent = r.unit;
    dd.append(val, unit);
    row.append(dt, dd);
    els.readouts.append(row);
    return val;
  });
}

function fillReadouts(idx) {
  const d = state.data;
  READOUTS.forEach((r, i) => {
    const cell = state.readoutCells[i];
    if (!d || idx < 0) { cell.textContent = '—'; cell.classList.remove('muted'); return; }
    const v = d.fr[r.key][idx];
    if (isNum(v)) { cell.textContent = r.fmt(v); cell.classList.remove('muted'); } else {
      cell.textContent = r.none || '—';
      cell.classList.add('muted');
    }
  });
  els.nowIndex.textContent = d && idx >= 0 ? `#${idx + 1} of ${d.n}` : '';
}

/* ------------------------------------------------------------ distributions */

function distSpec(kind) {
  const d = state.data;
  const hs = d.result.histograms || {};
  const key = kind === 'energy' ? 'frequency_energy' : kind;
  const h = hs[key];
  const values = h ? (kind === 'energy' ? h.power : h.counts) : null;
  const sum = Array.isArray(values) ? values.reduce((a, v) => a + (isNum(v) && v > 0 ? v : 0), 0) : 0;
  const base = { edges: h?.edges, values, markers: [] };
  const act = state.activeIdx >= 0 ? state.activeIdx : -1;
  if (kind === 'pitch') {
    const empty = !sum || d.summary.voiced_fraction === 0 ? 'No voiced frames — no pitch distribution' : null;
    const markers = [];
    if (isNum(d.summary.median_pitch_hz)) markers.push({ value: d.summary.median_pitch_hz, label: `median ${fmtHz(d.summary.median_pitch_hz)}`, kind: 'ref' });
    if (act >= 0 && d.voiced[act]) markers.push({ value: d.fr.f0_hz[act], label: `now ${fmtHz(d.fr.f0_hz[act])}`, kind: 'now' });
    return { ...base, empty, markers, xLabel: 'Pitch F0 (Hz), bin edges', yLabel: 'Voiced frames', fmtEdge: fmtHzTick, fmtY: (v) => String(Math.round(v)) };
  }
  if (kind === 'energy') {
    const empty = sum ? null : 'No spectral energy to show';
    const markers = [];
    if (isNum(d.summary.dominant_frequency_hz)) markers.push({ value: d.summary.dominant_frequency_hz, label: `dominant ${fmtHz(d.summary.dominant_frequency_hz)}`, kind: 'ref' });
    if (act >= 0 && isNum(d.fr.dominant_hz[act])) markers.push({ value: d.fr.dominant_hz[act], label: `now ${fmtHz(d.fr.dominant_hz[act])}`, kind: 'now' });
    return {
      ...base, empty, markers, xLabel: 'Frequency (Hz), bin edges', yLabel: 'Linear power (a.u.)', fmtEdge: fmtHzTick,
      fmtY: (v) => (v >= 100 || v < 0.01 ? v.toExponential(1) : v.toPrecision(2)),
    };
  }
  const empty = sum ? null : 'Fewer than two events — no intervals';
  const markers = isNum(d.summary.median_interval_s) ? [{ value: d.summary.median_interval_s, label: `median ${d.summary.median_interval_s.toFixed(2)} s`, kind: 'ref' }] : [];
  return { ...base, empty, markers, xLabel: 'Interval between event proposals (s), bin edges', yLabel: 'Intervals', fmtEdge: (v) => v.toFixed(2), fmtY: (v) => String(Math.round(v)) };
}

const DIST_NOTES = {
  pitch: (d) => `F0 from ${d.cfg.pitch?.method || 'pitch tracking'}; unvoiced and low-confidence frames are excluded.`,
  energy: () => 'Linear spectral power per frequency bin over the analyzed range. This is not a pitch histogram.',
  interval: () => 'Gaps between consecutive RMS-threshold event proposals: rhythm as intervals, not a tempo.',
};

function renderDist() {
  const d = state.data;
  if (!d) {
    hist.setData(null);
    els.histDesc.textContent = '';
    els.summary.replaceChildren();
    return;
  }
  hist.setData(distSpec(state.dist));
  els.histDesc.textContent = DIST_NOTES[state.dist](d);
  const s = d.summary;
  fillDl(els.summary, [
    ['Events', isNum(s.event_count) ? String(s.event_count) : String(d.events.length)],
    ['Voiced', isNum(s.voiced_fraction) ? `${(s.voiced_fraction * 100).toFixed(0)} %` : '—'],
    ['Median F0', fmtHz(s.median_pitch_hz)],
    ['Median interval', isNum(s.median_interval_s) ? `${s.median_interval_s.toFixed(2)} s` : '—'],
  ]);
}

function selectDist(kind, focus) {
  state.dist = kind;
  for (const tab of document.querySelectorAll('[role="tab"][data-dist]')) {
    const on = tab.dataset.dist === kind;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on) {
      els.distPanel.setAttribute('aria-labelledby', tab.id);
      if (focus) tab.focus();
    }
  }
  renderDist();
}

function fillDl(dl, rows) {
  dl.replaceChildren();
  for (const [k, v] of rows) {
    const row = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    row.append(dt, dd);
    dl.append(row);
  }
}

/* ------------------------------------------------------------------ details */

function fillKv(tbody, rows) {
  tbody.replaceChildren();
  for (const [k, v] of rows) {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.scope = 'row';
    th.textContent = k;
    const td = document.createElement('td');
    td.textContent = v;
    tr.append(th, td);
    tbody.append(tr);
  }
}

const yesNo = (v) => (v ? 'yes' : 'no');
const show = (v, unit = '') => (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? '—' : `${v}${unit}`);

function result_quality(r) {
  const q = r && typeof r.quality === 'object' && r.quality ? r.quality : {};
  return {
    engine: typeof q.engine === 'string' ? q.engine : null,
    status: typeof q.status === 'string' ? q.status : 'not reported',
    metrics: q.metrics && typeof q.metrics === 'object' ? q.metrics : {},
  };
}

function renderDetails() {
  const d = state.data;
  const { src, cfg, projection: p, summary: s } = d;
  if (STATIC) els.svSettings.textContent = `Analysis settings (read-only): preset ${show(cfg.preset)} · channel ${show(cfg.channel)} · computed in the local app`;
  fillKv(els.kvSource, [
    ['File', show(src.name)],
    ['Video stream', yesNo(src.has_video)],
    ['Original sample rate', show(src.original_sample_rate, ' Hz')],
    ['Channels', show(src.channels)],
    ['Source duration', fmtSec(src.source_duration_s)],
    ['Analyzed duration', fmtSec(src.analyzed_duration_s)],
    ['Truncated at cap', yesNo(src.truncated)],
    ['Audio offset', fmtSec(src.audio_offset_s, 3)],
    ['Playing', STATIC ? svPlayingLabel() : state.mediaMode === 'audio' ? 'decoded audio fallback' : 'original media'],
  ]);
  const pc = cfg.pitch || {};
  fillKv(els.kvConfig, [
    ['Preset', show(cfg.preset)],
    ['Channel', show(cfg.channel)],
    ['Analysis sample rate', show(cfg.sample_rate, ' Hz')],
    ['Frame / hop', `${show(cfg.frame_length)} / ${show(cfg.hop_length)} samples`],
    ['Pitch method', show(pc.method)],
    ['Pitch range', `${show(pc.fmin)}–${show(pc.fmax)} Hz`],
    ['Pitch sample rate', show(pc.sample_rate, ' Hz')],
  ]);
  const ev = Array.isArray(p.explained_variance_ratio) ? p.explained_variance_ratio.map((v) => (isNum(v) ? `${(v * 100).toFixed(1)}%` : '?')).join(' / ') : '—';
  fillKv(els.kvProjection, [
    ['PCA variance', ev],
    ['PCA features', Array.isArray(p.features) ? p.features.join(', ') : '—'],
    ['PCA fit scope', show(p.fit_scope)],
  ]);
  const q = result_quality(d.result);
  const qm = q.metrics;
  const qRows = [['Quality engine', `${show(q.engine)} — ${show(q.status)}`]];
  if (q.status === 'available') {
    const dbf = (v) => (isNum(v) ? `${v.toFixed(1)} dBFS` : '—');
    qRows.push(
      ['Quality peak', dbf(qm.peak_dbfs)],
      ['Quality RMS', dbf(qm.rms_dbfs)],
      ['True peak', isNum(qm.true_peak_dbtp) ? `${qm.true_peak_dbtp.toFixed(1)} dBTP` : '—'],
      ['Crest (peak − RMS)', isNum(qm.peak_dbfs) && isNum(qm.rms_dbfs) ? `${(qm.peak_dbfs - qm.rms_dbfs).toFixed(1)} dB` : '—'],
      ['Clip-level noise floor', `${dbf(qm.noise_floor_dbfs)} (10th pct of 20 ms RMS; not background noise)`],
      ['Spectral brightness', isNum(qm.brightness_hz) ? `${Math.round(qm.brightness_hz).toLocaleString('en-US')} Hz` : '—'],
      ['Near-full-scale channel-samples (duplicated mono)', `${show(qm.clipped_samples)} (counted on the 2 duplicated mono channels, so not the source's original sample count; a sample-threshold indicator, not proof of analog distortion)`],
    );
  }
  fillKv(els.kvSummary, [
    ['Events', show(s.event_count)],
    ['Voiced fraction', isNum(s.voiced_fraction) ? `${(s.voiced_fraction * 100).toFixed(1)} %` : '—'],
    ['Median F0', fmtHz(s.median_pitch_hz)],
    ['Median interval', isNum(s.median_interval_s) ? `${s.median_interval_s.toFixed(3)} s` : '—'],
    ['RMS', isNum(s.rms_dbfs) ? `${s.rms_dbfs.toFixed(1)} dBFS` : '—'],
    ['Peak', isNum(s.peak_dbfs) ? `${s.peak_dbfs.toFixed(1)} dBFS` : '—'],
    ['Dominant frequency', fmtHz(s.dominant_frequency_hz)],
    ...qRows,
  ]);

  els.notes.replaceChildren();
  for (const n of d.notes) {
    const li = document.createElement('li');
    li.textContent = n;
    els.notes.append(li);
  }
  if (!d.notes.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No notes.';
    els.notes.append(li);
  }
  els.detailsTitle.textContent = `Metadata, limits and notes${d.notes.length ? ` (${d.notes.length})` : ''}`;

  els.eventsBody.replaceChildren();
  d.events.slice(0, MAX_EVENT_ROWS).forEach((e, i) => {
    const tr = document.createElement('tr');
    const cells = [String(i + 1), fmtFixed(e.start_s, 3), fmtFixed(e.end_s, 3), fmtFixed(e.duration_s, 3), isNum(e.peak_hz) ? Math.round(e.peak_hz).toLocaleString('en-US') : '—'];
    for (const c of cells) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.append(td);
    }
    const act = document.createElement('td');
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn small';
    b.textContent = 'Select';
    b.setAttribute('aria-label', `Select event ${i + 1}, ${fmtFixed(e.start_s, 2)} to ${fmtFixed(e.end_s, 2)} seconds`);
    b.addEventListener('click', () => selectEvent(e));
    act.append(b);
    tr.append(act);
    els.eventsBody.append(tr);
  });
  els.eventsNote.textContent = d.events.length
    ? `${d.events.length} RMS-threshold proposals, not verified syllables.${d.events.length > MAX_EVENT_ROWS ? ` Showing the first ${MAX_EVENT_ROWS}.` : ''}`
    : 'No events proposed.';
}

/** Visible credit + license links for the bundled recording (built with DOM nodes; no HTML injection). */
function creditItem() {
  const C = BUNDLED_CREDIT, li = document.createElement('li');
  li.className = 'credit';
  const link = (href, text) => { const a = document.createElement('a'); a.href = href; a.textContent = text; a.rel = 'noopener noreferrer'; a.target = '_blank'; return a; };
  li.append(`Recording: “${C.title}” by ${C.recordist}, ${C.species}. `, link(C.sourceUrl, 'Source'), ' · licensed ', link(C.licenseUrl, C.license),
    ` · changes: ${C.changes}.`);
  return li;
}

function renderLimits() {
  const d = state.data;
  const lines = [];
  const s = d.src;
  if (s.truncated) lines.push(`Analysis covers ${fmtSec(s.analyzed_duration_s, 1)} of ${fmtSec(s.source_duration_s, 1)}; later audio is not analyzed. Playback stops at the analyzed end.`);
  if (Math.abs(d.T0) > 0.0005) lines.push(`Audio starts ${d.T0.toFixed(3)} s after the media origin; plots use source time.`);
  if (state.fallbackReason) lines.push(state.fallbackReason);
  if (STATIC) lines.push(...svLimitLines());
  const mic = state.micInfo;
  if (mic) {
    lines.push('Microphone clip recorded in this browser: one recording, not continuous monitoring or species detection. The browser or device may apply gain, echo or noise processing, so levels are dBFS of the processed clip, not calibrated sound pressure.');
    if (mic.limitReached) lines.push(`Recording stopped automatically at the ${micClock(MIC_MAX_MS)} limit.`);
    if (mic.warning) lines.push(mic.warning);
  }
  if (d.n === 0) lines.push('No analysis frames: the input is shorter than one analysis frame.');
  else if (d.summary.voiced_fraction === 0 || !d.voiced.some(Boolean)) lines.push('No reliable pitch found: F0 trace and pitch distribution are empty.');
  if (d.n > 0 && d.events.length === 0) lines.push('No events proposed: silent, very quiet or steady input.');
  els.limits.replaceChildren();
  for (const l of lines) {
    const li = document.createElement('li');
    li.textContent = l;
    els.limits.append(li);
  }
  if (STATIC && sv.attached === 'bundled') els.limits.append(creditItem());
  els.limits.hidden = lines.length === 0 && !(STATIC && sv.attached === 'bundled');
}

/* ----------------------------------------------------- media + time mapping */

const video = els.video;
const sourceToMedia = (t) => Math.max(0, t - state.mediaOffset);
const mediaToSource = (m) => m + state.mediaOffset;

function safeMediaUrl(u) {
  if (typeof u !== 'string' || !u) return null;
  try {
    const url = new URL(u, location.href);
    return url.origin === location.origin && url.pathname.startsWith('/media/') ? url.pathname + url.search : null;
  } catch {
    return null;
  }
}

function clearMedia() {
  state.mediaMode = 'none';
  video.pause();
  video.removeAttribute('src');
  video.load();
}

function pauseMedia() {
  if (state.mediaMode !== 'none') video.pause();
  state.playUntil = null;
}

function loadMedia(mode) {
  const d = state.data;
  const url = safeMediaUrl(mode === 'source' ? d.src.media_url : d.src.audio_url);
  if (!url) return false;
  state.mediaMode = mode;
  state.mediaOffset = mode === 'source' ? 0 : isNum(d.src.audio_offset_s) ? d.src.audio_offset_s : 0;
  const showPicture = mode === 'source' && !!d.src.has_video;
  video.hidden = !showPicture;
  els.videoPh.hidden = showPicture;
  els.videoPh.textContent = mode === 'audio' ? 'Decoded audio only' : 'Audio only — no video stream';
  video.src = url;
  video.load();
  return true;
}

function setupMedia() {
  if (STATIC) { svSetupMedia(); return; }
  state.fallbackReason = '';
  clearMedia();
  const d = state.data;
  if (!d.src.media_url) {
    if (d.src.audio_url) {
      state.fallbackReason = typeof d.src.playback_reason === 'string' && d.src.playback_reason
        ? `${d.src.playback_reason} Playing the decoded mono audio instead (no picture).`
        : 'The original media is not offered for playback; using decoded mono audio.';
    }
    if (!loadMedia('audio')) {
      els.videoPh.hidden = false;
      els.videoPh.textContent = 'No playable media';
      video.hidden = true;
    }
  } else if (!loadMedia('source')) {
    state.fallbackReason = 'The original media link was rejected; using decoded mono audio.';
    loadMedia('audio');
  }
}

function fallbackToAudio(reason) {
  const d = state.data;
  if (!d || state.mediaMode !== 'source') return false;
  const wasT = state.t;
  video.pause();
  state.fallbackReason = `${reason} Using decoded mono audio instead; no picture.`;
  if (!loadMedia('audio')) {
    state.mediaMode = 'none';
    showError('This browser cannot play the source media and no decoded audio is available.');
    refreshTransport();
    return false;
  }
  state.t = wasT;
  renderLimits();
  renderDetails();
  setStatus('Switched to decoded audio. Playback is paused.');
  refreshTransport();
  return true;
}

const MEDIA_ERRORS = { 1: 'Playback was aborted.', 2: 'A network error stopped playback.', 3: 'The media could not be decoded.', 4: 'This browser does not support the source media format.' };

video.addEventListener('loadedmetadata', () => {
  const d = state.data;
  if (!d) return;
  if (!STATIC && state.mediaMode === 'source' && d.src.has_video && video.videoWidth === 0) {
    fallbackToAudio('The video track cannot be decoded here.');
    return;
  }
  const target = sourceToMedia(state.t);
  if (target > 0.001) {
    try { video.currentTime = Number.isFinite(video.duration) ? Math.min(target, video.duration) : target; } catch { /* ignore */ }
  }
  refreshTransport();
});
video.addEventListener('error', () => {
  if (STATIC) { svMediaError(); return; } // no automatic fallback: one explicit source, clear error
  if (state.mediaMode === 'none') return;
  const msg = MEDIA_ERRORS[video.error?.code] || 'The media failed to play.';
  if (state.mediaMode === 'source' && !fallbackToAudio(msg)) return;
  if (state.mediaMode === 'audio') {
    showError(`${msg} Decoded audio could not be played.`);
    refreshTransport();
  }
});
// Pulses follow the playback state: any pause/end/seek/hide drops them (the map keeps the static highlight).
const syncPulse = () => map.setClock(state.t, isPlaying());
video.addEventListener('play', () => { updatePlayButton(); startLoop(); syncPulse(); });
video.addEventListener('pause', () => { updatePlayButton(); syncFromMedia(); syncPulse(); });
video.addEventListener('ended', () => { updatePlayButton(); syncFromMedia(); syncPulse(); });
video.addEventListener('emptied', syncPulse);
video.addEventListener('seeked', () => { syncFromMedia(); syncPulse(); });
document.addEventListener('visibilitychange', syncPulse);
// any seek, even a tiny forward one while playing, drops the PCA tracer history (the clock-jump rule only catches big jumps)
video.addEventListener('seeking', () => { if (state.data) map.resetComet(mediaToSource(video.currentTime)); });
video.addEventListener('timeupdate', () => { if (!state.raf) syncFromMedia(); });

function startLoop() {
  if (state.raf) return;
  state.raf = requestAnimationFrame(tick);
}
function tick() {
  state.raf = 0;
  syncFromMedia();
  if (!video.paused && !video.ended) startLoop();
}

function syncFromMedia() {
  const d = state.data;
  if (!d || state.mediaMode === 'none') return;
  const t = mediaToSource(video.currentTime);
  if (!video.paused) {
    if (state.playUntil !== null && t >= state.playUntil) {
      const end = state.playUntil;
      state.playUntil = null;
      video.pause();
      setTime(end);
      seekMedia(end);
      setStatus('Selection played. Paused.');
      return;
    }
    if ((d.src.truncated || STATIC) && t >= d.T1) { // a user recording may be longer than the analysed range
      video.pause();
      setTime(d.T1);
      seekMedia(d.T1);
      setStatus('Reached the end of the analyzed range. Paused.');
      return;
    }
  }
  setTime(t);
}

function seekMedia(t) {
  if (state.mediaMode === 'none') return;
  let ct = sourceToMedia(t);
  if (Number.isFinite(video.duration)) ct = Math.min(ct, video.duration);
  try { video.currentTime = ct; } catch { /* metadata not ready; applied on loadedmetadata */ }
}

/** Seek caused by the user (click, key, slider). Clears any pending selection playback. */
function seekUser(t) {
  const d = state.data;
  if (!d || !isNum(t)) return;
  state.playUntil = null;
  const c = clamp(t, d.T0, d.T1);
  setTime(c);
  map.resetComet(c);
  seekMedia(c);
}

function stepFrame(delta) {
  const d = state.data;
  if (!d || !d.n) return;
  const cur = state.activeIdx >= 0 ? state.activeIdx : frameIndexAt(state.t);
  const next = clamp((cur < 0 ? 0 : cur) + delta, 0, d.n - 1);
  seekUser(d.times[next]);
}

async function togglePlay() {
  const d = state.data;
  if (!d || state.mediaMode === 'none') return;
  if (!video.paused) {
    video.pause();
    state.playUntil = null;
    return;
  }
  if (state.t >= d.T1 - 0.02) seekUser(d.T0);
  try {
    await video.play();
  } catch (e) {
    if (!isAbort(e)) showError(`Playback could not start: ${e && e.message ? e.message : 'blocked by the browser'}.`);
  }
}

async function playSelection() {
  const d = state.data;
  const sel = state.selection;
  if (!d || !sel || state.mediaMode === 'none') return;
  seekUser(sel.a);
  state.playUntil = sel.b;
  try {
    await video.play();
  } catch (e) {
    state.playUntil = null;
    if (!isAbort(e)) showError(`Playback could not start: ${e && e.message ? e.message : 'blocked by the browser'}.`);
  }
}

function updatePlayButton() {
  els.play.textContent = video.paused ? 'Play' : 'Pause';
  els.play.setAttribute('aria-label', video.paused ? 'Play from the current position' : 'Pause');
}

function refreshTransport() {
  if (STATIC) svRefreshMediaUi();
  const d = state.data;
  const ok = !!d && state.mediaMode !== 'none';
  els.play.disabled = !ok;
  els.seek.disabled = !d;
  if (d) {
    els.seek.min = String(d.T0);
    els.seek.max = String(d.T1);
    els.stack.setAttribute('aria-valuemin', d.T0.toFixed(2));
    els.stack.setAttribute('aria-valuemax', d.T1.toFixed(2));
  }
  updatePlayButton();
}

/* ---------------------------------------------------------- time + active frame */

function frameIndexAt(t) {
  const d = state.data;
  if (!d || !d.n) return -1;
  const tm = d.times;
  if (!(t >= tm[0] - d.hop * 0.75) || !(t <= tm[d.n - 1] + d.hop * 0.75)) return -1;
  let lo = 0, hi = d.n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (tm[mid] <= t) lo = mid; else hi = mid;
  }
  return Math.abs(tm[lo] - t) <= Math.abs(tm[hi] - t) ? lo : hi;
}

function setTime(t, force = false) {
  const d = state.data;
  if (!d) return;
  const c = clamp(t, d.T0, d.T1);
  if (!force && c === state.t) return;
  state.t = c;
  map.setClock(c, isPlaying());
  science.setTime(c);
  els.seek.value = String(c);
  els.timeText.textContent = `${c.toFixed(2)} / ${d.T1.toFixed(2)} s`;
  els.stack.setAttribute('aria-valuenow', c.toFixed(2));
  els.stack.setAttribute('aria-valuetext', `${c.toFixed(2)} seconds of ${d.T1.toFixed(2)}`);
  els.seek.setAttribute('aria-valuetext', `${c.toFixed(2)} seconds of ${d.T1.toFixed(2)}`);
  layoutOverlays();
  const idx = frameIndexAt(c);
  if (force || idx !== state.activeIdx) {
    state.activeIdx = idx;
    map.setActive(activeVisual(idx));
    updateToneInfo();
    fillReadouts(idx);
    if (state.dist !== 'interval') hist.setData(distSpec(state.dist)); // moves the "now" marker only
  }
}

function layoutOverlays() {
  const d = state.data;
  if (!d) return;
  els.playhead.style.transform = `translateX(${timeline.xOf(state.t).toFixed(1)}px)`;
  const sel = state.selection;
  if (sel) {
    const x0 = timeline.xOf(sel.a);
    els.selection.style.left = `${x0.toFixed(1)}px`;
    els.selection.style.width = `${Math.max(1, timeline.xOf(sel.b) - x0).toFixed(1)}px`;
  }
}

/* ---------------------------------------------------------------- selection */

function setSelection(a, b) {
  const lo = Math.min(a, b), hi = Math.max(a, b);
  state.selection = hi - lo >= 0.02 ? { a: lo, b: hi } : null;
  updateSelectionUI();
}
function selectEvent(ev) {
  if (!isNum(ev.start_s) || !isNum(ev.end_s)) return;
  setSelection(ev.start_s, ev.end_s);
  seekUser(ev.start_s);
  setStatus(`Selected event ${fmtSec(ev.start_s)} to ${fmtSec(ev.end_s)}. Press “Play selection” to listen.`);
}
function updateSelectionUI() {
  const sel = state.selection;
  els.selection.hidden = !sel;
  els.selRow.hidden = !sel;
  if (sel) {
    els.selText.textContent = `${sel.a.toFixed(2)}–${sel.b.toFixed(2)} s (${(sel.b - sel.a).toFixed(2)} s)`;
    layoutOverlays();
  }
}

/* ------------------------------------------------------- timeline pointer + keys */

let tlDrag = null;
els.stack.addEventListener('pointerdown', (e) => {
  if (!state.data || (e.pointerType === 'mouse' && e.button !== 0)) return;
  els.stack.setPointerCapture?.(e.pointerId);
  tlDrag = { id: e.pointerId, x0: e.clientX, t0: timeline.timeAt(e.clientX), moved: false };
});
els.stack.addEventListener('pointermove', (e) => {
  if (!state.data) return;
  if (tlDrag && tlDrag.id === e.pointerId) {
    if (!tlDrag.moved && Math.abs(e.clientX - tlDrag.x0) > 4) tlDrag.moved = true;
    if (tlDrag.moved) setSelection(tlDrag.t0, timeline.timeAt(e.clientX));
  }
  const p = timeline.probe(e.clientX, e.clientY);
  let text = `t ${p.t.toFixed(2)} s`;
  if (isNum(p.hz)) text += ` · ${fmtHz(p.hz)} · ${isNum(p.db) ? `${p.db.toFixed(0)} dB` : '—'}`;
  els.probe.textContent = text;
});
els.stack.addEventListener('pointerleave', () => { els.probe.textContent = ' '; });
els.stack.addEventListener('pointerup', (e) => {
  if (!tlDrag || tlDrag.id !== e.pointerId) return;
  const drag = tlDrag;
  tlDrag = null;
  els.stack.releasePointerCapture?.(e.pointerId);
  if (!state.data) return;
  if (!drag.moved) seekUser(timeline.timeAt(e.clientX));
  else if (state.selection) {
    seekUser(state.selection.a);
    setStatus(`Selected ${state.selection.a.toFixed(2)}–${state.selection.b.toFixed(2)} s. Press “Play selection” to listen.`);
  }
});
els.stack.addEventListener('pointercancel', () => { tlDrag = null; });
els.stack.addEventListener('keydown', (e) => {
  const d = state.data;
  if (!d) return;
  const small = e.shiftKey ? 1 : 0.1;
  let t = null;
  switch (e.key) {
    case 'ArrowLeft': t = state.t - small; break;
    case 'ArrowRight': t = state.t + small; break;
    case 'PageDown': t = state.t - 5; break;
    case 'PageUp': t = state.t + 5; break;
    case 'Home': t = d.T0; break;
    case 'End': t = d.T1; break;
    case 'Escape':
      if (state.selection) { state.selection = null; updateSelectionUI(); e.preventDefault(); }
      return;
    default: return;
  }
  e.preventDefault();
  seekUser(t);
});

/* --------------------------------------------------------------- export */

function exportJson() {
  const d = state.data;
  if (!d) return;
  const base = String(d.src.name || 'recording').replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'recording';
  // Original result keys are preserved untouched; `exploration` records the UI state (view, camera, lab) so a
  // UI experiment can be reproduced. Camera numbers are made finite; the server result object is not mutated.
  const fin = (v) => (Number.isFinite(v) ? v : 0);
  const camera = Object.fromEntries(Object.entries(map.view).map(([k, v]) => [k, fin(v)]));
  const out = { ...d.result, exploration: { view: state.mode, camera, science: science.getState() } };
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${base}.birdsong-workbench.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------------------------------------------- static viewer (Pages)
   Only active when <html data-runtime="static">. No API, no upload, no fetch of anything but the two bundled files.
   Analysis JSON and recordings are opened from local files; recordings play through private blob: URLs. */

const sv = {
  jsonToken: 0,      // bumped by every JSON open / bundled load: stale async reads compare against it
  mediaToken: 0,     // same for media probes
  attached: 'none',  // media wired to the shown analysis: 'none' | 'bundled' | 'user'
  media: null,       // user recording {url, name, duration, hasPicture}: pending (no analysis) or attached
  timing: TIMING.decoded,
  warnings: [],      // media pairing/timing warnings for the Limits list
  loadWarnings: [],  // validator warnings for the shown analysis
  tone: '',
};
const svOwnUrls = new Set();

function svPairingText() {
  return pairingMessage({ hasData: !!state.data, hasMedia: sv.attached !== 'none' || !!sv.media, bundled: sv.attached === 'bundled', name: sv.media ? sv.media.name : '' });
}
function svPlayingLabel() {
  if (sv.attached === 'none') return 'no recording';
  const m = sv.timing === TIMING.original ? 'original recording timing' : 'decoded analysis audio timing';
  return sv.attached === 'bundled' ? `bundled robin field recording (${m})` : `${sv.media ? sv.media.name : 'recording'} (${m})`;
}
function svLimitLines() {
  const out = [];
  if (sv.attached === 'bundled') out.push('Bundled demo: a real field recording of a robin with a precomputed analysis. Pitch and spectrogram are measurements of that recording; the species is the recordist\'s label.');
  if (sv.attached !== 'none' && state.data) out.push(...timingNotes(state.data.src, sv.timing));
  out.push(...sv.warnings, ...sv.loadWarnings);
  return out;
}

function svDropUrl(url) {
  if (!url) return;
  svOwnUrls.delete(url);
  try { URL.revokeObjectURL(url); } catch { /* already gone */ }
}

/** Detach and revoke any recording; the shown analysis (if any) stays. Never leaves audio playing. */
function svDetachMedia() {
  sv.mediaToken++;
  const url = sv.media && sv.media.url;
  sv.media = null;
  sv.attached = 'none';
  sv.warnings = [];
  state.playUntil = null;
  clearMedia(); // pauses, removes src, load()
  video.controls = false;
  state.mediaOffset = 0;
  svDropUrl(url);
  if (state.data) {
    els.videoPh.hidden = false;
    els.videoPh.textContent = 'No recording';
    video.hidden = true;
  }
}

/** Point the single <video> at the current recording (or bundled demo) with the chosen timing mode. */
function svApplyMedia() {
  const d = state.data;
  const url = sv.attached === 'bundled' ? BUNDLED_AUDIO_URL : sv.media && sv.media.url;
  if (!url) return;
  if (sv.attached === 'bundled') {
    state.mediaMode = 'audio';
    state.mediaOffset = timingOffset(d.src, TIMING.decoded);
    sv.timing = TIMING.decoded;
    video.controls = false;
    video.hidden = true;
    els.videoPh.hidden = false;
    els.videoPh.textContent = 'Robin birdsong · field recording';
  } else if (d && sv.attached === 'user') {
    state.mediaMode = sv.timing === TIMING.original ? 'source' : 'audio';
    state.mediaOffset = timingOffset(d.src, sv.timing);
    video.controls = false;
    const pic = sv.media.hasPicture;
    video.hidden = !pic;
    els.videoPh.hidden = pic;
    els.videoPh.textContent = 'Audio only';
  } else { // recording without analysis: native controls, custom transport stays disabled
    state.mediaMode = 'none';
    state.mediaOffset = 0;
    video.controls = true;
    video.hidden = false;
    els.videoPh.hidden = true;
  }
  video.src = url;
  video.load();
}

/** Called from applyResult → setupMedia: wire whatever the pairing plan decided. */
function svSetupMedia() {
  state.fallbackReason = '';
  clearMedia();
  video.controls = false;
  if (sv.attached === 'none') {
    els.videoPh.hidden = false;
    els.videoPh.textContent = 'No recording';
    video.hidden = true;
    return;
  }
  svApplyMedia();
}

function svRefreshMediaUi() {
  const d = state.data;
  els.svNote.textContent = svPairingText();
  els.svNote.dataset.tone = d && sv.attached === 'none' ? 'warn' : '';
  const on = !!d && sv.attached !== 'none';
  els.svTimingWrap.hidden = !on;
  els.svTimingNote.hidden = !on;
  if (on) {
    els.svTiming.value = sv.timing;
    els.svTimingNote.textContent = timingNotes(d.src, sv.timing).join(' ');
  }
  els.play.title = d && sv.attached === 'none' ? 'Open the matching recording to hear sound' : '';
}

function svMediaError() {
  const code = video.error && video.error.code;
  if (state.mediaMode === 'none' && !sv.media && sv.attached !== 'bundled') return;
  const msg = MEDIA_ERRORS[code] || 'The media failed to play.';
  if (sv.attached === 'bundled') {
    sv.attached = 'none';
    clearMedia();
    showError(`${msg} The bundled demo audio could not be played; the plots still work.`);
  } else {
    const name = sv.media ? sv.media.name : 'This file';
    showError(`${msg} ${name} could not be played here. A WAV file plays in every browser.`);
    svDetachMedia();
  }
  refreshTransport();
  if (state.data) { renderLimits(); renderDetails(); }
}

/** Decide in a throwaway element whether a chosen file can be decoded, and get its length. */
function svProbe(url) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('video');
    el.preload = 'metadata';
    el.muted = true;
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      el.removeAttribute('src');
      el.load();
      fn(v);
    };
    const timer = setTimeout(() => finish(reject, new Error('The file could not be read in time.')), 20000);
    el.addEventListener('loadedmetadata', () => finish(resolve, { duration: el.duration, hasPicture: el.videoWidth > 0 }));
    el.addEventListener('error', () => finish(reject, new Error(`${MEDIA_ERRORS[el.error && el.error.code] || 'The media failed to load.'} A WAV file plays in every browser.`)));
    el.src = url;
  });
}

async function svOpenMedia(file) {
  const tok = ++sv.mediaToken;
  clearError();
  if (!file.size) { showError('That file is empty.'); return; }
  const url = URL.createObjectURL(file);
  svOwnUrls.add(url);
  setStatus(`Reading ${file.name}…`);
  let info;
  try {
    info = await svProbe(url);
  } catch (e) {
    svDropUrl(url);
    if (tok !== sv.mediaToken) return;
    showError(`Cannot play ${file.name}: ${e.message}`);
    setStatus('The recording could not be opened; nothing changed.');
    return;
  }
  if (tok !== sv.mediaToken) { svDropUrl(url); return; } // a newer choice or pagehide superseded this read
  const media = { url, name: String(file.name || 'recording').slice(0, 120), duration: info.duration, hasPicture: info.hasPicture };
  const d = state.data;
  let mode = sv.timing;
  let warnings = [];
  if (d) {
    mode = defaultTimingMode(d.src);
    const c = compareMedia(d.src, media, mode);
    if (c.hard) {
      svDropUrl(url);
      showError(`${c.warnings[0]} The previous recording was kept; open the matching one.`);
      setStatus('That recording was not attached.');
      return;
    }
    warnings = c.warnings;
  }
  pauseMedia();
  const old = sv.media && sv.media.url;
  sv.media = media;
  if (old) svDropUrl(old);
  if (d) {
    sv.attached = 'user';
    sv.timing = mode;
    sv.warnings = warnings;
    state.t = clamp(state.t, d.T0, d.T1);
  } else {
    sv.attached = 'none';
    sv.warnings = [];
  }
  svApplyMedia();
  if (d) { renderLimits(); renderDetails(); }
  refreshTransport();
  setStatus(d ? `Paired with ${media.name}. Audio is paused.` : 'Recording ready; open matching analysis JSON for plots.');
}

/** Wire a validated analysis into the app, applying the media-pairing plan. Returns false (nothing changed) on failure. */
function svAdopt(v, { bundled = false } = {}) {
  let pre;
  try {
    pre = prepare(v.result);
  } catch (e) {
    showError(`The analysis could not be displayed: ${e.message} The previous view was kept.`);
    return false;
  }
  clearError();
  video.pause();
  state.playUntil = null;
  const plan = planJsonLoad({ attached: sv.attached, pending: !!sv.media && sv.attached === 'none' });
  const pending = sv.media;
  let pairError = '';
  if (plan === 'detach') svDetachMedia();
  if (bundled) {
    sv.attached = 'bundled';
    sv.warnings = [];
  } else if (plan === 'attach-pending' && pending) {
    const mode = defaultTimingMode(pre.src);
    const c = compareMedia(pre.src, pending, mode);
    if (c.hard) {
      pairError = `${c.warnings[0]} The recording was removed; open the matching one.`;
      svDetachMedia();
    } else {
      sv.attached = 'user';
      sv.timing = mode;
      sv.warnings = c.warnings;
    }
  } else if (plan === 'detach') {
    sv.warnings = [];
  }
  sv.loadWarnings = v.warnings || [];
  applyResult(v.result, pre); // setupMedia → svSetupMedia uses sv
  if (pairError) showError(pairError);
  return true;
}

async function svOpenJson(file) {
  const tok = ++sv.jsonToken;
  if (file.size > LIMITS.maxJsonBytes) { showError(`${file.name} is ${(file.size / 1048576).toFixed(1)} MiB; the limit is ${LIMITS.maxJsonBytes / 1048576} MiB. The previous view was kept.`); return; }
  setStatus(`Reading ${file.name}…`);
  let text;
  try { text = await file.text(); } catch { showError(`${file.name} could not be read.`); return; }
  if (tok !== sv.jsonToken) return; // superseded
  const v = parseAnalysisText(text, { byteLength: file.size });
  text = '';
  if (!v.ok) {
    showError(`Could not open ${file.name}: ${v.error} The previous view was kept.`);
    setStatus(state.data ? 'The file was not opened; showing the previous analysis.' : 'The file was not opened.');
    return;
  }
  if (svAdopt(v)) {
    setStatus(`Opened ${file.name}. ${svPairingText()}`);
  }
}

function svOpenFiles(files) {
  const picked = { json: null, media: null };
  for (const f of files) {
    const k = classifyFile(f);
    if (k && !picked[k]) picked[k] = f;
    else if (!k) { showError(`${f.name || 'That file'} is not an analysis JSON export or an audio/video file.`); }
  }
  // Analysis first, then recording, so a recording dropped together with its JSON always pairs with that JSON.
  (async () => {
    if (picked.json) await svOpenJson(picked.json);
    if (picked.media) await svOpenMedia(picked.media);
  })();
}

async function svLoadBundled() {
  const tok = ++sv.jsonToken;
  setStatus('Loading the bundled robin recording…');
  try {
    const res = await fetch(BUNDLED_ANALYSIS_URL, { cache: 'no-cache', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (tok !== sv.jsonToken || sv.media || state.data) return; // the user already opened their own file or recording
    const v = parseAnalysisText(text, { byteLength: text.length });
    if (!v.ok) throw new Error(v.error);
    svAdopt(v, { bundled: true });
  } catch (e) {
    if (tok !== sv.jsonToken) return;
    showError(`The bundled demo could not be loaded (${e && e.message ? e.message : 'unknown error'}). You can still open an analysis JSON export.`);
    setStatus('Open an analysis JSON export and its recording.');
    els.mapEmpty.textContent = 'No analysis yet';
  }
}

function svBoot() {
  for (const el of document.querySelectorAll('.local-only')) el.hidden = true;
  els.openJson.addEventListener('click', () => { els.fileJson.value = ''; els.fileJson.click(); });
  els.openMedia.addEventListener('click', () => { els.fileMedia.value = ''; els.fileMedia.click(); });
  els.fileJson.addEventListener('change', () => { const f = els.fileJson.files && els.fileJson.files[0]; if (f) svOpenFiles([f]); });
  els.fileMedia.addEventListener('change', () => { const f = els.fileMedia.files && els.fileMedia.files[0]; if (f) svOpenFiles([f]); });
  els.svTiming.addEventListener('change', () => {
    const d = state.data;
    if (!d || sv.attached === 'none') return;
    const mode = els.svTiming.value === TIMING.original ? TIMING.original : TIMING.decoded;
    const wasT = state.t;
    video.pause();
    state.playUntil = null;
    sv.timing = mode;
    state.mediaMode = mode === TIMING.original ? 'source' : 'audio';
    state.mediaOffset = timingOffset(d.src, mode);
    if (sv.attached === 'user') sv.warnings = compareMedia(d.src, sv.media, mode).warnings;
    seekMedia(wasT);
    renderLimits();
    renderDetails();
    refreshTransport();
    setStatus(`Timing: ${mode === TIMING.original ? 'original recording' : 'decoded analysis audio'}. Playback is paused.`);
  });
  refreshTransport();
  svLoadBundled();
}

/* ---------------------------------------------------------------- wiring */

if (!micSupported) els.record.textContent = 'Recording unavailable';
refreshRecordButton();
buildReadouts();
fillReadouts(-1);
hist.setData({ empty: 'No analysis yet' });
timeline.clear();
updatePlayButton();

els.upload.addEventListener('click', () => { els.file.value = ''; els.file.click(); });
els.file.addEventListener('change', () => {
  const f = els.file.files && els.file.files[0];
  if (f) startAnalysis({ kind: 'file', file: f });
});
els.demo.addEventListener('click', () => startAnalysis({ kind: 'demo' }));
els.settings.addEventListener('submit', (e) => {
  e.preventDefault();
  if (capture.state !== 'idle') setStatus('Finish or cancel the recording first, then re-analyze.');
  else if (state.target && !state.busy) startAnalysis(state.target);
});
els.preset.addEventListener('change', refreshApply);
els.channel.addEventListener('change', refreshApply);
els.stop.addEventListener('click', () => {
  cancelCurrent();
  setBusy(false);
  setStatus('Stopped waiting. The server may still finish the job; start again to re-run.');
});
els.errorClose.addEventListener('click', clearError);
els.exportBtn.addEventListener('click', exportJson);

for (const b of document.querySelectorAll('.seg [data-mode]')) b.addEventListener('click', () => setMode(b.dataset.mode));
els.camera.addEventListener('change', () => { if (els.camera.value !== 'custom') map.setCamera(els.camera.value); });
els.reset.addEventListener('click', () => map.resetView());

els.play.addEventListener('click', togglePlay);
els.seek.addEventListener('input', () => seekUser(parseFloat(els.seek.value)));
els.playSel.addEventListener('click', playSelection);
els.clearSel.addEventListener('click', () => { state.selection = null; updateSelectionUI(); });
els.showF0.addEventListener('change', () => timeline.setShowF0(els.showF0.checked));

const tabs = [...document.querySelectorAll('[role="tab"][data-dist]')];
for (const tab of tabs) {
  tab.addEventListener('click', () => selectDist(tab.dataset.dist, false));
  tab.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(tab);
    let j = -1;
    if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') j = (i + tabs.length - 1) % tabs.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = tabs.length - 1;
    if (j >= 0) { e.preventDefault(); selectDist(tabs[j].dataset.dist, true); }
  });
}

// Drag and drop a file onto the page.
window.addEventListener('dragover', (e) => {
  if (e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files')) {
    e.preventDefault();
    document.body.classList.add('dragging');
  }
});
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
window.addEventListener('drop', (e) => {
  document.body.classList.remove('dragging');
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (!f) return;
  e.preventDefault();
  if (STATIC) svOpenFiles([...e.dataTransfer.files].slice(0, 4));
  else if (state.busy) setStatus('Still working. Press “Stop waiting” first, then drop the file again.');
  else startAnalysis({ kind: 'file', file: f });
});

// Re-render canvases when their boxes change; no continuous loop.
let resizeQueued = false;
const ro = new ResizeObserver(() => {
  if (resizeQueued) return;
  resizeQueued = true;
  requestAnimationFrame(() => {
    resizeQueued = false;
    map.resize();
    drawPitchLegend(els.pitchKey, map.theme);
    timeline.resize();
    hist.resize();
    layoutOverlays();
  });
});
for (const el of [els.map, els.stack, els.hist, els.pitchKey]) ro.observe(el);

window.addEventListener('error', (e) => {
  showError(`Unexpected error: ${e.message || 'see the browser console'}`);
});
window.addEventListener('unhandledrejection', (e) => {
  if (isAbort(e.reason)) return;
  showError(`Unexpected error: ${e.reason && e.reason.message ? e.reason.message : 'see the browser console'}`);
});

/* ------------------------------------------------------------------ boot */

(async function boot() {
  setBusy(false);
  if (STATIC) { svBoot(); return; }
  setStatus('Checking the local server…');
  try {
    const health = await apiJson('/api/health');
    if (health && health.ready === false) setStatus('Local server is starting…');
  } catch (e) {
    showError(e.message || 'Cannot reach the local server.');
    setStatus('Server unavailable. Start it with run.sh, then reload.');
    els.mapEmpty.textContent = 'Server unavailable';
    return;
  }
  // The sample is analyzed automatically; audio is never started automatically.
  startAnalysis({ kind: 'demo' });
})();
