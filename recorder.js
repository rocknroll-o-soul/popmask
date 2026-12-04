// recorder.js — MediaRecorder wrapper for canvas capture, plus WebAudio tap
// for library videos (Safari has no HTMLMediaElement.captureStream()).

const MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

export function pickMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

export function recordingSupported(canvas) {
  return typeof MediaRecorder !== 'undefined' && !!canvas && typeof canvas.captureStream === 'function';
}

export function extForMime(mime) {
  return /mp4/.test(mime) ? 'mp4' : 'webm';
}

export class CanvasRecorder {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {MediaStreamTrack[]} audioTracks optional
   */
  constructor(canvas, audioTracks = []) {
    this.stream = canvas.captureStream(30);
    audioTracks.forEach((t) => this.stream.addTrack(t));
    const mime = pickMime();
    this.rec = mime ? new MediaRecorder(this.stream, { mimeType: mime }) : new MediaRecorder(this.stream);
    this.mime = this.rec.mimeType || mime || 'video/mp4';
    this.chunks = [];
    this.startedAt = 0;
    this.frozen = false; // true once the result has been taken with blobNow(): later chunks are ignored
    this.rec.ondataavailable = (e) => { if (!this.frozen && e.data && e.data.size) this.chunks.push(e.data); };
  }

  /** @param {number} timeslice ms between chunks (0 = one chunk at stop). Camera recordings pass 1000 so a clip survives the app being frozen. */
  start(timeslice = 0) {
    this.startedAt = performance.now();
    if (timeslice > 0) this.rec.start(timeslice); else this.rec.start();
  }

  get elapsed() { return this.startedAt ? (performance.now() - this.startedAt) / 1000 : 0; }

  /**
   * Stop right now, without waiting for anything: ask for the last data and stop, both synchronously, and end the
   * video track. Used when the app goes to the background (iOS may freeze the page a moment later). The chunks that
   * arrived so far are in this.chunks; blobNow() assembles them.
   */
  halt() {
    if (this.rec.state !== 'inactive') {
      try { this.rec.requestData(); } catch (_) { /* ignore */ }
      try { this.rec.stop(); } catch (_) { /* ignore */ }
    }
    this.stream.getVideoTracks().forEach((t) => t.stop());
  }

  /** Call fn when the recorder reports that it has stopped (it may never, if iOS freezes the page first). */
  onStopped(fn) { this.rec.addEventListener('stop', fn, { once: true }); }

  /** From now on chunks that arrive late are ignored (the result has been taken). */
  freeze() { this.frozen = true; }

  /** The clip from the chunks gathered so far. */
  blobNow() {
    const type = (this.mime || 'video/mp4').split(';')[0];
    return { blob: new Blob(this.chunks, { type }), mime: type, ext: extForMime(type) };
  }

  /** @returns {Promise<{blob: Blob, mime: string, ext: string}>} */
  stop() {
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.stream.getVideoTracks().forEach((t) => t.stop());
        const type = (this.mime || 'video/mp4').split(';')[0];
        const blob = new Blob(this.chunks, { type });
        resolve({ blob, mime: type, ext: extForMime(type) });
      };
      if (this.rec.state === 'inactive') return finish();
      this.rec.onstop = finish;
      this.rec.onerror = (e) => reject(e.error || new Error('Recording failed'));
      try { this.rec.stop(); } catch (e) { reject(e); }
    });
  }
}

/**
 * Route a <video>'s audio into a MediaStream track via WebAudio.
 * The element must NOT be muted. Audio is not sent to the speakers.
 * createMediaElementSource may only be called once per element.
 */
export function tapElementAudio(video) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try {
    const ctx = new AC();
    const src = ctx.createMediaElementSource(video);
    const dest = ctx.createMediaStreamDestination();
    src.connect(dest);
    ctx.resume && ctx.resume();
    return { track: dest.stream.getAudioTracks()[0] || null, close: () => ctx.close().catch(() => {}) };
  } catch (_) {
    return null;
  }
}
