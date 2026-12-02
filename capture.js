// Microphone capture: getUserMedia + MediaRecorder -> one File. No network, no UI, no upload.
// Microphone permission is requested only inside start(), never at import/creation time.

const DEFAULT_MAX_MS = 60000;
const TICK_MS = 250;
const STOP_TIMEOUT_MS = 5000;
const MIME_CANDIDATES = [
  'audio/webm;codecs=opus', 'audio/webm',
  'audio/mp4;codecs=mp4a.40.2', 'audio/mp4',
  'audio/ogg;codecs=opus', 'audio/ogg',
];

const fail = (code, message, cause) => Object.assign(new Error(message), { code, cause });

/** First MediaRecorder-supported candidate, or undefined (let the browser choose). */
export function pickMimeType(MR = globalThis.MediaRecorder) {
  if (typeof MR?.isTypeSupported !== 'function') return undefined;
  for (const t of MIME_CANDIDATES) {
    try { if (MR.isTypeSupported(t)) return t; } catch { /* try next */ }
  }
  return undefined;
}

/** File extension for a MIME type ('audio/webm;codecs=opus' -> 'webm'). */
export function extensionFor(mime) {
  const sub = String(mime || '').split(';')[0].split('/')[1]?.trim().toLowerCase() || '';
  if (sub === 'webm' || sub === 'ogg') return sub;
  if (sub === 'mp4' || sub === 'x-m4a' || sub === 'aac') return 'mp4';
  return sub.replace(/[^a-z0-9]/g, '') || 'webm';
}

export function createMicrophoneCapture({ onFile, onState, onError, maxDurationMs = DEFAULT_MAX_MS } = {}) {
  const max = Number.isFinite(maxDurationMs) && maxDurationMs > 0 ? maxDurationMs : DEFAULT_MAX_MS;
  let state = 'idle';
  let cur = null; // the single active session

  // Callbacks may throw; that must never strand state or hardware.
  const call = (fn, arg) => {
    if (typeof fn !== 'function') return;
    try { fn(arg); } catch (cause) {
      if (fn === onError) return;
      try { onError?.(fail('callback-failed', 'A capture callback threw', cause)); } catch { /* ignore */ }
    }
  };
  const elapsed = (s) => s.frozen ?? (s.startedAt == null ? 0 : Math.min(max, Date.now() - s.startedAt));
  const setState = (s, next) => {
    state = next;
    call(onState, { state: next, elapsedMs: elapsed(s), maxDurationMs: max, label: s.label || '' });
  };

  // Clear timers and stop every track. Returns true if s was the active session.
  function release(s) {
    s.closed = true;
    clearInterval(s.tick); clearTimeout(s.hard); clearTimeout(s.watchdog);
    for (const t of s.stream?.getTracks?.() ?? []) { try { t.stop(); } catch { /* ignore */ } }
    if (cur !== s) return false;
    cur = null;
    return true;
  }

  // Terminal path: free hardware and state first, then call user callbacks.
  function finish(s, err, file) {
    if (s.closed) return;
    const wasCur = release(s);
    if (wasCur && !s.cancelled) setState(s, 'idle');
    if (!s.cancelled) { if (err) call(onError, err); else if (file) call(onFile, file); }
    s.resolve(s.cancelled || err ? null : file ?? null);
  }

  function beginStop(s) {
    if (s.stopping || s.closed) return;
    s.stopping = true;
    s.frozen = elapsed(s);
    clearInterval(s.tick); clearTimeout(s.hard);
    setState(s, 'stopping');
    s.watchdog = setTimeout(() => finish(s, fail('stop-timeout', 'Recorder did not stop in time')), STOP_TIMEOUT_MS);
    try {
      if (s.recorder.state === 'inactive') complete(s); else s.recorder.stop();
    } catch (cause) {
      finish(s, fail('stop-failed', 'Could not stop the recorder', cause));
    }
  }

  // Runs on the recorder 'stop' event, which follows the final dataavailable.
  function complete(s) {
    if (s.closed) return;
    if (!s.stopping) { s.stopping = true; s.frozen = elapsed(s); }
    const size = s.chunks.reduce((n, c) => n + c.size, 0);
    if (!size) return finish(s, fail('empty-recording', 'The recording contained no audio'));
    const type = (s.recorder.mimeType || s.mime || s.chunks[0].type || '').split(';')[0];
    const stamp = new Date().toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '').replace('T', '-');
    const name = `microphone-${stamp}.${extensionFor(type)}`;
    finish(s, null, new File(s.chunks, name, { type }));
  }

  async function start() {
    if (cur) throw fail('busy', 'A capture is already in progress');
    const s = cur = { chunks: [], closed: false, cancelled: false, stopping: false };
    s.finished = new Promise((r) => { s.resolve = r; });
    const abort = (err) => { // failure before recording began
      if (release(s)) setState(s, 'idle');
      if (!s.cancelled) call(onError, err);
      s.resolve(null);
      throw err;
    };
    setState(s, 'requesting');
    const md = globalThis.navigator?.mediaDevices;
    if (typeof md?.getUserMedia !== 'function' || typeof globalThis.MediaRecorder !== 'function') {
      abort(fail('unsupported', 'Microphone capture is not supported in this browser or context'));
    }
    let stream;
    try {
      stream = await md.getUserMedia({ audio: true });
    } catch (cause) {
      if (s.cancelled) return false; // cancelled while the prompt was open
      const name = cause?.name;
      const code = name === 'NotAllowedError' || name === 'SecurityError' ? 'permission-denied'
        : name === 'NotFoundError' ? 'no-device' : 'capture-failed';
      abort(fail(code, cause?.message || 'Microphone access failed', cause));
    }
    s.stream = stream;
    try { s.label = String(stream?.getTracks?.()[0]?.label || ''); } catch { s.label = ''; } // device name, if exposed
    if (s.cancelled) { // permission resolved after cancel: drop the hardware, emit nothing
      for (const t of stream?.getTracks?.() ?? []) { try { t.stop(); } catch { /* ignore */ } }
      return false;
    }
    try {
      s.mime = pickMimeType();
      s.recorder = s.mime ? new MediaRecorder(stream, { mimeType: s.mime }) : new MediaRecorder(stream);
      s.recorder.addEventListener('dataavailable', (e) => { if (!s.closed && e.data?.size > 0) s.chunks.push(e.data); });
      s.recorder.addEventListener('stop', () => complete(s));
      s.recorder.addEventListener('error', (e) => finish(s, fail('recorder-failed', 'The recorder failed', e?.error ?? e)));
      for (const t of stream.getTracks()) {
        t.addEventListener?.('ended', () => {
          if (s.closed || s.stopping) return;
          call(onError, fail('track-ended', 'The microphone stopped delivering audio'));
          beginStop(s); // keep whatever was captured
        });
      }
      s.recorder.start(1000);
    } catch (cause) {
      abort(fail('recorder-failed', 'Could not start the recorder', cause));
    }
    s.startedAt = Date.now();
    s.tick = setInterval(() => { if (!s.closed && !s.stopping) setState(s, 'recording'); }, TICK_MS);
    s.hard = setTimeout(() => beginStop(s), max);
    setState(s, 'recording');
    return true;
  }

  // Resolves with the File (or null if cancelled, empty or failed) after onFile has been called.
  function stop() {
    const s = cur;
    if (!s) return Promise.resolve(null);
    if (!s.recorder) { cancel(); return Promise.resolve(null); } // still waiting for permission
    beginStop(s);
    return s.finished;
  }

  // Discards everything; no onFile/onError, even if permission resolves later.
  function cancel() {
    const s = cur;
    if (!s) return;
    s.cancelled = true;
    const wasRecording = s.recorder && s.recorder.state !== 'inactive';
    s.frozen = elapsed(s);
    release(s);
    if (wasRecording) { try { s.recorder.stop(); } catch { /* ignore */ } }
    s.resolve(null);
    setState(s, 'idle');
  }

  return { start, stop, cancel, get state() { return state; } };
}
