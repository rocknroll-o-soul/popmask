// renderer.js — WebGL color-pop pipeline.
//
// One canvas, one full-screen quad, one fragment shader. The source (live
// <video>, library <video>, or a canvas holding a still) is uploaded as a
// texture; a small person-mask canvas (white = person/face) is uploaded as a
// second texture. The mask either forces its region to gray (mode 1) or forces
// it to keep its natural color (mode 2); see uMaskMode below.
//
// All texture uploads are done WITHOUT UNPACK_FLIP_Y: UNPACK_FLIP_Y is ignored
// for ImageBitmap in some browsers, so instead the vertex shader generates
// top-left-origin UVs, which keeps every source type consistent.

export const MAX_TARGETS = 3;
export const FULL_FALLBACK_LONG = 4096; // long side to retry at when a full-size render fails

// canvas -> the Renderer that owns it, so releaseRender() can free the GPU memory behind a full-size render.
const FULL = new WeakMap();

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5); // (0,0) = top-left of the source
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform sampler2D uMask;
uniform float uHues[${MAX_TARGETS}];
uniform int   uCount;
uniform float uTol;
uniform float uSoft;
uniform int   uMaskMode; // 0 off, 1 force gray, 2 force natural color
uniform float uEdge;     // 0 = use the mask as is; (0,1] = soft..tight edge curve
uniform float uMirror;

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

void main() {
  vec2 uv = vec2(mix(vUv.x, 1.0 - vUv.x, uMirror), vUv.y);
  vec3 rgb = texture2D(uTex, uv).rgb;
  float gray = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 hsv = rgb2hsv(rgb);

  // Low-saturation and very dark pixels never pop: their hue is meaningless.
  float chroma = smoothstep(0.15, 0.30, hsv.y) * smoothstep(0.08, 0.18, hsv.z);

  float keep = 0.0;
  for (int i = 0; i < ${MAX_TARGETS}; i++) {
    if (i >= uCount) break;
    float d = abs(hsv.x - uHues[i]);
    d = min(d, 1.0 - d); // hue is circular
    float k = (1.0 - smoothstep(uTol, uTol + max(uSoft, 0.0001), d)) * chroma;
    keep = max(keep, k);
  }
  // Person mask: the mask lives in source space, so it is sampled with the same (mirrored) uv.
  if (uMaskMode > 0) {
    float m = texture2D(uMask, uv).r;
    if (uEdge > 0.0) {
      float w = mix(0.5, 0.03, clamp(uEdge, 0.0, 1.0)); // soft -> tight
      m = smoothstep(0.5 - w, 0.5 + w, m);
    }
    if (uMaskMode == 1) keep *= 1.0 - m;   // B&W: always gray, even if the hue matches
    else keep = max(keep, m);              // Color: always natural color
  }

  gl_FragColor = vec4(mix(vec3(gray), rgb, keep), 1.0);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error('Shader compile failed: ' + log);
  }
  return s;
}

export class Renderer {
  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    const opts = { preserveDrawingBuffer: true, alpha: false, antialias: false, premultipliedAlpha: false };
    // GLSL ES 1.00 shaders run on both contexts, so the fallback is free.
    this.gl = canvas.getContext('webgl2', opts) || canvas.getContext('webgl', opts);
    if (!this.gl) throw new Error('WebGL is not available');
    this.isWebGL2 = typeof WebGL2RenderingContext !== 'undefined' && this.gl instanceof WebGL2RenderingContext;
    const gl = this.gl;

    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('Program link failed: ' + gl.getProgramInfoLog(prog));
    }
    this.prog = prog;
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.u = {};
    for (const n of ['uTex', 'uMask', 'uHues', 'uCount', 'uTol', 'uSoft', 'uMaskMode', 'uEdge', 'uMirror']) {
      this.u[n] = gl.getUniformLocation(prog, n);
    }
    this.srcTex = this._makeTexture(0);
    this.maskTex = this._makeTexture(1);
    gl.uniform1i(this.u.uTex, 0);
    gl.uniform1i(this.u.uMask, 1);

    // maskMode: 0 off, 1 force gray, 2 force color. faceOn is the v1 spelling of maskMode 1.
    this.params = { hues: [], tol: 0.06, soft: 0.03, maskMode: 0, faceOn: false, edge: 0, mirror: false };
    this.source = null;
    this.live = false;
    this.srcDirty = true;
    this.maskDirty = true;
    this.maskCanvas = null; // null = 1x1 black texture (no person anywhere)
    this.maxLong = 0;
  }

  _makeTexture(unit) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    // NPOT-safe: clamp + linear, no mipmaps (required for WebGL1).
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    return t;
  }

  /** Cap the output canvas long side (0 = no cap). */
  setMaxLongSide(n) { this.maxLong = n || 0; this._fitCanvas(); }

  /**
   * @param {HTMLVideoElement|HTMLCanvasElement|ImageBitmap} el
   * @param {{live?: boolean}} opts live=true re-uploads every render (video).
   */
  setSource(el, { live = false } = {}) {
    this.source = el;
    this.live = live;
    this.srcDirty = true;
    this._fitCanvas();
  }

  _sourceSize() {
    const s = this.source;
    if (!s) return [0, 0];
    return s instanceof HTMLVideoElement ? [s.videoWidth, s.videoHeight] : [s.width, s.height];
  }

  _fitCanvas() {
    let [w, h] = this._sourceSize();
    if (!w || !h) return false;
    if (this.maxLong && Math.max(w, h) > this.maxLong) {
      const k = this.maxLong / Math.max(w, h);
      w = Math.round(w * k); h = Math.round(h * k);
    }
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w; this.canvas.height = h;
    }
    return true;
  }

  /** Update uniforms. Any subset of {hues, tol, soft, maskMode, edge, mirror} (faceOn = v1 alias of maskMode 1). */
  setParams(p) { Object.assign(this.params, p); }

  /** Pass a canvas (white = person/face, source space) or null for "nobody". Re-uploaded on the next render. */
  setMask(canvas) {
    this.maskCanvas = canvas;
    this.maskDirty = true;
  }

  /** v1 name, kept so older callers keep working. */
  setFaceMask(canvas) { this.setMask(canvas); }

  /** Force the next render to re-upload a still source. */
  invalidate() { this.srcDirty = true; }

  /** Draw one frame. Returns false if the source isn't ready yet. */
  render() {
    const gl = this.gl;
    if (!this.source) return false;
    if (this.source instanceof HTMLVideoElement &&
        (this.source.readyState < 2 || !this.source.videoWidth)) return false;
    if (!this._fitCanvas()) return false;

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    if (this.live || this.srcDirty) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.source);
      this.srcDirty = false;
    }
    if (this.maskDirty) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      if (this.maskCanvas) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.maskCanvas);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      }
      this.maskDirty = false;
    }

    const p = this.params;
    const hues = new Float32Array(MAX_TARGETS);
    const n = Math.min(p.hues.length, MAX_TARGETS);
    for (let i = 0; i < n; i++) hues[i] = p.hues[i];
    gl.uniform1fv(this.u.uHues, hues);
    gl.uniform1i(this.u.uCount, n);
    gl.uniform1f(this.u.uTol, p.tol);
    gl.uniform1f(this.u.uSoft, p.soft);
    gl.uniform1i(this.u.uMaskMode, p.maskMode || (p.faceOn ? 1 : 0));
    gl.uniform1f(this.u.uEdge, p.edge || 0);
    gl.uniform1f(this.u.uMirror, p.mirror ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return true;
  }

  /**
   * Render the current frame ONCE at full source resolution into a separate canvas, with the same shader,
   * parameters (colors, People mode, mirror, edge) and mask as the preview. The preview canvas is not touched,
   * so the live view keeps its capped size. The size is capped only by what the GPU allows (texture, render buffer,
   * viewport) and, if a bigger render fails, retried at 4096 px on the long side.
   * The caller owns the result: call releaseRender(canvas) when done (iPhone memory!). Throws on any failure.
   * @param {HTMLVideoElement|HTMLCanvasElement|ImageBitmap} [source] defaults to the current source
   * @param {{maxLong?: number}} [opts] extra cap on the long side (0 = none)
   * @returns {HTMLCanvasElement}
   */
  renderFull(source = this.source, { maxLong = 0 } = {}) {
    if (!source) throw new Error('No picture to render');
    const [sw, sh] = source instanceof HTMLVideoElement ? [source.videoWidth, source.videoHeight] : [source.width, source.height];
    if (!sw || !sh) throw new Error('The picture has no size yet');
    if (source instanceof HTMLVideoElement && source.readyState < 2) throw new Error('The camera frame is not ready');
    const gl = this.gl;
    const limit = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE),
      ...Array.from(gl.getParameter(gl.MAX_VIEWPORT_DIMS)));
    const cap = Math.min(limit, maxLong || Infinity);
    try {
      return this._renderAt(source, sw, sh, cap);
    } catch (e) {
      if (Math.max(sw, sh) <= FULL_FALLBACK_LONG || cap <= FULL_FALLBACK_LONG) throw e;
      console.warn('Full-size render failed, retrying at ' + FULL_FALLBACK_LONG + ' px', e);
      return this._renderAt(source, sw, sh, FULL_FALLBACK_LONG);
    }
  }

  _renderAt(source, sw, sh, cap) {
    const k = Math.min(1, cap / Math.max(sw, sh));
    const ow = Math.max(1, Math.round(sw * k)), oh = Math.max(1, Math.round(sh * k));
    let src = source;
    if (k < 1) { // too big for the GPU: shrink on the 2D canvas first
      src = document.createElement('canvas'); src.width = ow; src.height = oh;
      src.getContext('2d').drawImage(source, 0, 0, ow, oh);
    }
    const out = document.createElement('canvas');
    let r = null;
    try {
      r = new Renderer(out);
      Object.assign(r.params, this.params, { hues: this.params.hues.slice() });
      r.setSource(src, { live: false });
      r.setMask(this.maskCanvas);
      if (!r.render()) throw new Error('Full-size render did not start');
      r.readPixel(0, 0); // forces the GPU to finish, so out-of-memory shows up here and not later
      const gl2 = r.gl;
      if (gl2.isContextLost()) throw new Error('The graphics context was lost');
      const err = gl2.getError();
      if (err !== gl2.NO_ERROR) throw new Error('WebGL error ' + err + ' while rendering ' + ow + 'x' + oh);
      if (out.width !== ow || out.height !== oh) throw new Error('Unexpected output size ' + out.width + 'x' + out.height);
    } catch (e) {
      if (r) freeRenderer(r);
      out.width = out.height = 0;
      throw e;
    }
    FULL.set(out, r);
    return out;
  }

  /** Read one pixel (x,y from top-left of the canvas). Used by tests/debug. */
  readPixel(x, y) {
    const gl = this.gl;
    const out = new Uint8Array(4);
    gl.readPixels(x, this.canvas.height - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return Array.from(out);
  }
}

function freeRenderer(r) {
  try { const ext = r.gl.getExtension('WEBGL_lose_context'); if (ext) ext.loseContext(); } catch (_) { /* ignore */ }
}

/** Free the GPU memory behind a canvas returned by renderFull(). Safe to call twice. */
export function releaseRender(canvas) {
  if (!canvas) return;
  const r = FULL.get(canvas);
  if (r) { freeRenderer(r); FULL.delete(canvas); }
  canvas.width = 0; canvas.height = 0;
}

/** True when a renderFull() canvas lost its graphics context (its pixels are gone). */
export function renderLost(canvas) {
  const r = FULL.get(canvas);
  return !!r && r.gl.isContextLost();
}
