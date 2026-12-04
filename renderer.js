// renderer.js — WebGL color-pop pipeline.
//
// One canvas, one full-screen quad, one fragment shader. The source (live
// <video>, library <video>, or a canvas holding a still) is uploaded as a
// texture; a small face-mask canvas is uploaded as a second texture.
//
// All texture uploads are done WITHOUT UNPACK_FLIP_Y: UNPACK_FLIP_Y is ignored
// for ImageBitmap in some browsers, so instead the vertex shader generates
// top-left-origin UVs, which keeps every source type consistent.

export const MAX_TARGETS = 3;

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
uniform sampler2D uFace;
uniform float uHues[${MAX_TARGETS}];
uniform int   uCount;
uniform float uTol;
uniform float uSoft;
uniform float uFaceOn;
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
  // Face mask forces faces to grayscale even if skin matches a picked hue.
  keep *= 1.0 - uFaceOn * texture2D(uFace, uv).r;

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
    for (const n of ['uTex', 'uFace', 'uHues', 'uCount', 'uTol', 'uSoft', 'uFaceOn', 'uMirror']) {
      this.u[n] = gl.getUniformLocation(prog, n);
    }
    this.srcTex = this._makeTexture(0);
    this.faceTex = this._makeTexture(1);
    gl.uniform1i(this.u.uTex, 0);
    gl.uniform1i(this.u.uFace, 1);
    // 1x1 black face texture so sampling is always valid.
    this.setFaceMask(null);

    this.params = { hues: [], tol: 0.06, soft: 0.03, faceOn: false, mirror: false };
    this.source = null;
    this.live = false;
    this.srcDirty = true;
    this.faceDirty = true;
    this.faceCanvas = null;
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

  /** Update uniforms. Any subset of {hues, tol, soft, faceOn, mirror}. */
  setParams(p) { Object.assign(this.params, p); }

  /** Pass a canvas (white = face) or null for "no faces". */
  setFaceMask(canvas) {
    this.faceCanvas = canvas;
    this.faceDirty = true;
  }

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
    if (this.faceDirty) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.faceTex);
      if (this.faceCanvas) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.faceCanvas);
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      }
      this.faceDirty = false;
    }

    const p = this.params;
    const hues = new Float32Array(MAX_TARGETS);
    const n = Math.min(p.hues.length, MAX_TARGETS);
    for (let i = 0; i < n; i++) hues[i] = p.hues[i];
    gl.uniform1fv(this.u.uHues, hues);
    gl.uniform1i(this.u.uCount, n);
    gl.uniform1f(this.u.uTol, p.tol);
    gl.uniform1f(this.u.uSoft, p.soft);
    gl.uniform1f(this.u.uFaceOn, p.faceOn ? 1 : 0);
    gl.uniform1f(this.u.uMirror, p.mirror ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    return true;
  }

  /** Read one pixel (x,y from top-left of the canvas). Used by tests/debug. */
  readPixel(x, y) {
    const gl = this.gl;
    const out = new Uint8Array(4);
    gl.readPixels(x, this.canvas.height - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return Array.from(out);
  }
}
