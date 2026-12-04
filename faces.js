// faces.js — MediaPipe face detection (lazy-loaded) + face mask builder.
//
// The library, wasm and model all come from CDNs and are cached by sw.js.
// Everything here fails soft: load() rejects, the caller shows an error state,
// and color popping keeps working without a face mask.

export const MP_VERSION = '1.3.0';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;

let _visionLoad = null;
/**
 * Shared loader for the MediaPipe library + wasm fileset. faces.js and people.js both use it,
 * so the bundle is fetched and evaluated once. A failure is not cached (the caller may retry).
 * @returns {Promise<{lib: any, fileset: any}>}
 */
export function loadVision() {
  if (!_visionLoad) {
    _visionLoad = (async () => {
      const lib = await import(`${MP_BASE}/vision_bundle.mjs`);
      const fileset = await lib.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
      return { lib, fileset };
    })();
    _visionLoad.catch(() => { _visionLoad = null; });
  }
  return _visionLoad;
}
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

const MASK_W = 256;
const HOLD_MS = 400;     // keep a face this long after a missed detection
const EMA = 0.5;         // box smoothing factor
const MATCH_DIST = 0.25; // max normalized center distance to match a track

export class FaceDetection {
  constructor() {
    this.status = 'idle'; // idle | loading | ready | error
    this._lib = null;
    this._fileset = null;
    this._video = null;
    this._image = null;
    this._loading = null;
    this.error = null;
  }

  /** Load library + video detector once. Safe to call repeatedly. */
  load() {
    if (this.status === 'ready') return Promise.resolve();
    if (this._loading) return this._loading;
    this.status = 'loading';
    this._loading = (async () => {
      try {
        ({ lib: this._lib, fileset: this._fileset } = await loadVision());
        this._video = await this._create('VIDEO');
        this.status = 'ready';
      } catch (e) {
        this.status = 'error';
        this.error = e;
        this._loading = null; // allow retry
        throw e;
      }
    })();
    return this._loading;
  }

  async _create(runningMode) {
    const make = (delegate) => this._lib.FaceDetector.createFromOptions(this._fileset, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate },
      runningMode,
      minDetectionConfidence: 0.5,
    });
    try { return await make('GPU'); } catch (_) { return await make('CPU'); }
  }

  _toBoxes(result, w, h) {
    return (result.detections || []).map((d) => {
      const b = d.boundingBox;
      return { cx: (b.originX + b.width / 2) / w, cy: (b.originY + b.height / 2) / h, w: b.width / w, h: b.height / h };
    });
  }

  /** Detect on a playing video. Returns normalized boxes. Must be called with increasing ts. */
  detectVideo(video, ts) {
    if (this.status !== 'ready' || !video.videoWidth) return [];
    return this._toBoxes(this._video.detectForVideo(video, ts), video.videoWidth, video.videoHeight);
  }

  /** Detect on a still (canvas/img/bitmap). Uses a separate IMAGE-mode instance. */
  async detectImage(source, w, h) {
    await this.load();
    if (!this._image) this._image = await this._create('IMAGE');
    return this._toBoxes(this._image.detect(source), w, h);
  }
}

/** Smooths detections over time so the mask doesn't jitter or flicker. */
export class FaceTracker {
  constructor() { this.tracks = []; }
  reset() { this.tracks = []; }

  update(boxes, now) {
    const used = new Set();
    for (const b of boxes) {
      let best = -1, bestD = MATCH_DIST;
      this.tracks.forEach((t, i) => {
        if (used.has(i)) return;
        const d = Math.hypot(t.cx - b.cx, t.cy - b.cy);
        if (d < bestD) { bestD = d; best = i; }
      });
      if (best >= 0) {
        const t = this.tracks[best];
        for (const k of ['cx', 'cy', 'w', 'h']) t[k] += (b[k] - t[k]) * EMA;
        t.seen = now;
        used.add(best);
      } else {
        this.tracks.push({ ...b, seen: now });
        used.add(this.tracks.length - 1);
      }
    }
    this.tracks = this.tracks.filter((t) => now - t.seen <= HOLD_MS);
    return this.tracks;
  }
}

/**
 * Draw the face mask: white soft ellipses on black.
 * Uses radial gradients (not ctx.filter, which Safari lacks).
 * @param {HTMLCanvasElement} canvas reused between calls
 * @param {Array<{cx,cy,w,h}>} faces normalized boxes
 * @param {number} aspect source width / height
 * @param {number} expand "Face area" factor
 */
export function buildMask(canvas, faces, aspect, expand) {
  const w = MASK_W, h = Math.max(1, Math.round(MASK_W / aspect));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d');
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.globalCompositeOperation = 'lighten'; // overlapping faces don't dim each other
  for (const f of faces) {
    const cx = f.cx * w;
    const cy = (f.cy - 0.08 * f.h) * h; // shift up: covers forehead and hair
    const rx = (f.w * w / 2) * expand;
    const ry = (f.h * h / 2) * expand;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(rx, ry);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, '#fff');
    g.addColorStop(0.72, '#fff');
    g.addColorStop(1, '#000');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  return canvas;
}
