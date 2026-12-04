// people.js — MediaPipe person segmentation (lazy-loaded) for the Body People modes.
//
// Two models, two jobs:
//  - live  (camera / library video): selfie_segmenter in VIDEO mode. Light and fast; the frame is
//    shrunk to MASK_W px before segmenting so the mask read-back stays small on iPhone.
//  - stills (photo capture / edited photo): selfie_multiclass_256x256 in IMAGE mode, run on a
//    bigger copy of the picture (up to STILL_MAX px) for crisper edges. Loaded the first time a
//    still needs it. If it cannot load, the live segmenter is used on the still instead.
// Everything fails soft: load() rejects, the caller shows an error state, color popping keeps working.
import { loadVision } from './faces.js';

const LIVE_MODEL =
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
const STILL_MODEL =
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite';

export const MASK_W = 256;       // live mask width (height follows the source aspect)
export const STILL_MAX = 1024;   // longest side of the image fed to the still model
const HOLD_MS = 400;             // keep the last live mask this long when a frame yields nothing
const EMA_NEW = 0.6;             // per-pixel temporal smoothing: new * 0.6 + old * 0.4
const STILL_RETRY_MS = 60000;    // after the still model fails to load, wait before trying again

/** Free a MediaPipe result and every mask in it (iOS leaks GPU/wasm memory otherwise). */
function release(result) {
  if (!result) return;
  const masks = [...(result.confidenceMasks || [])];
  if (result.categoryMask) masks.push(result.categoryMask);
  for (const m of masks) { try { m.close(); } catch (_) { /* already closed */ } }
  try { if (typeof result.close === 'function') result.close(); } catch (_) { /* ignore */ }
}

/** Person probability (0..1 floats) from a result: 1 - background when the model has several classes. */
function personFloats(result) {
  const ms = result && result.confidenceMasks;
  if (!ms || !ms.length) return null;
  const first = ms[0];
  const a = first.getAsFloat32Array();
  const out = new Float32Array(a.length);
  if (ms.length >= 2) for (let i = 0; i < a.length; i++) out[i] = 1 - a[i]; // class 0 = background
  else out.set(a);                                                         // single-channel: already "person"
  return { data: out, w: first.width, h: first.height };
}

function paint(canvas, data, w, h) {
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  const px = img.data;
  let max = 0;
  for (let i = 0, j = 0; i < data.length; i++, j += 4) {
    const v = data[i] < 0 ? 0 : data[i] > 1 ? 1 : data[i];
    if (v > max) max = v;
    px[j] = px[j + 1] = px[j + 2] = Math.round(v * 255);
    px[j + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return max;
}

export class PeopleSegmentation {
  constructor() {
    this.status = 'idle'; // idle | loading | ready | error (the live segmenter)
    this.error = null;
    this.canvas = document.createElement('canvas'); // live mask: white = person, source aspect
    this.canvas.width = 1; this.canvas.height = 1;
    this._lib = null;
    this._fileset = null;
    this._live = null;
    this._still = null;
    this._stillLoading = null;
    this._stillRetryAt = 0;
    this._loading = null;
    this._work = document.createElement('canvas'); // downscaled copy of the video frame
    this._ema = null;
    this._seen = -Infinity;
    this._lastTs = 0;
    this.max = 0; // strongest person value in the live mask (0 = nobody): the background blur is skipped when nobody is there
  }

  /** Load library + the live segmenter once. Safe to call repeatedly. */
  load() {
    if (this.status === 'ready') return Promise.resolve();
    if (this._loading) return this._loading;
    this.status = 'loading';
    this._loading = (async () => {
      try {
        ({ lib: this._lib, fileset: this._fileset } = await loadVision());
        this._live = await this._create(LIVE_MODEL, 'VIDEO');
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

  async _create(modelAssetPath, runningMode) {
    const make = (delegate) => this._lib.ImageSegmenter.createFromOptions(this._fileset, {
      baseOptions: { modelAssetPath, delegate },
      runningMode,
      outputConfidenceMasks: true,
      outputCategoryMask: false,
    });
    try { return await make('GPU'); } catch (_) { return await make('CPU'); }
  }

  /** Forget temporal smoothing and the current mask (camera flip, new source). */
  reset() {
    this._ema = null;
    this._seen = -Infinity;
    this._clear();
  }

  _clear() {
    this.max = 0;
    if (this.canvas.width !== 1 || this.canvas.height !== 1) { this.canvas.width = 1; this.canvas.height = 1; }
    const g = this.canvas.getContext('2d');
    g.fillStyle = '#000'; g.fillRect(0, 0, 1, 1);
  }

  _ts(now) { this._lastTs = Math.max(now, this._lastTs + 1); return this._lastTs; }

  /**
   * Segment the current video frame into this.canvas (smoothed). Call at ~15 Hz, not per frame.
   * @returns {boolean} true when this.canvas changed (new mask, or cleared after the hold time)
   */
  updateVideo(video, now) {
    if (this.status !== 'ready' || !video.videoWidth) return false;
    const w = MASK_W, h = Math.max(1, Math.round(MASK_W * video.videoHeight / video.videoWidth));
    if (this._work.width !== w || this._work.height !== h) { this._work.width = w; this._work.height = h; }
    this._work.getContext('2d').drawImage(video, 0, 0, w, h);
    let result = null;
    try {
      result = this._live.segmentForVideo(this._work, this._ts(now));
      const p = personFloats(result);
      if (p) {
        if (!this._ema || this._ema.length !== p.data.length) this._ema = Float32Array.from(p.data); // first frame: no blending
        else for (let i = 0; i < p.data.length; i++) this._ema[i] = p.data[i] * EMA_NEW + this._ema[i] * (1 - EMA_NEW);
        this.max = paint(this.canvas, this._ema, p.w, p.h);
        this._seen = now;
        return true;
      }
    } finally { release(result); }
    return this._expire(now);
  }

  /** Nothing came back: keep the last mask for HOLD_MS, then drop it. */
  _expire(now) {
    if (this._seen === -Infinity || now - this._seen <= HOLD_MS) return false;
    this.reset();
    return true;
  }

  /** Called when a frame was skipped or failed, so a stale mask cannot linger. */
  tick(now) { return this._expire(now); }

  async _loadStill() {
    if (this._still) return this._still;
    if (Date.now() < this._stillRetryAt) throw new Error('still model unavailable');
    if (!this._stillLoading) {
      this._stillLoading = this._create(STILL_MODEL, 'IMAGE').then(
        (seg) => { this._still = seg; this._stillLoading = null; return seg; },
        (e) => { this._stillLoading = null; this._stillRetryAt = Date.now() + STILL_RETRY_MS; throw e; },
      );
    }
    return this._stillLoading;
  }

  /**
   * Sharp person mask for a still picture.
   * @param {CanvasImageSource} source canvas / bitmap / image
   * @param {number} w source width
   * @param {number} h source height
   * @returns {Promise<{canvas: HTMLCanvasElement, max: number, model: 'multiclass'|'selfie'}>}
   */
  async segmentStill(source, w, h) {
    await this.load();
    const k = Math.min(1, STILL_MAX / Math.max(w, h));
    const iw = Math.max(1, Math.round(w * k)), ih = Math.max(1, Math.round(h * k));
    const input = document.createElement('canvas');
    input.width = iw; input.height = ih;
    input.getContext('2d').drawImage(source, 0, 0, iw, ih);

    let model = 'multiclass';
    let result = null, p = null;
    try {
      const seg = await this._loadStill();
      result = seg.segment(input);
      p = personFloats(result);
    } catch (e) {
      console.warn('Still segmentation model unavailable, using the live model instead', e);
      release(result); result = null; p = null;
    } finally { release(result); }
    if (!p) { // fall back to the live segmenter on this still
      model = 'selfie';
      result = this._live.segmentForVideo(input, this._ts(performance.now()));
      try { p = personFloats(result); } finally { release(result); }
      if (!p) throw new Error('segmentation returned no mask');
    }
    const canvas = document.createElement('canvas');
    const max = paint(canvas, p.data, p.w, p.h);
    return { canvas, max, model };
  }
}
