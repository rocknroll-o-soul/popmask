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
//
// v4 adds, all in the same main pass (no second pipeline):
//  - uBypass: show the untouched source (press-and-hold before/after)
//  - background blur: a blurred copy of the source (two separable Gaussian passes into small
//    framebuffers, see _blurPasses) is mixed with the sharp source through a person mask BEFORE
//    color pop, tone and recolor, so the blurred background is popped / grayed like everything else
//  - uTone: the look of the gray part (Neutral, Sepia, Blue, High contrast, Soft, Warm)
//  - per kept color "Show as": the hue is shifted to another hue, keeping the pixel's saturation and value

export const MAX_TARGETS = 3;
export const FULL_FALLBACK_LONG = 4096; // long side to retry at when a full-size render fails
export const BLUR_LONG_LIVE = 640;      // the blurred copy is rendered at most this big (live preview, recording)
export const BLUR_LONG_FULL = 1280;     // ... and this big for the full-resolution still render
const BLUR_TAPS = 8;                    // each blur pass reads 2 * 8 + 1 taps
const BLUR_SIGMA_LIGHT = 0.006;         // Gaussian sigma as a fraction of the picture's long side: the look is
const BLUR_SIGMA_STRONG = 0.04;         // the same in the preview, the recording and the saved photo

/**
 * The gray part's tone. The shader and toneRgb() below implement the same formulas (g = luma, 0..1);
 * tests compare them, and the Tone swatches in the Adjust sheet are drawn with toneRgb().
 *  Neutral  vec3(g): exactly the v3 look.
 *  Sepia    g * (1.10, 0.97, 0.77): warm brown; the channel weights' luma is 0.98, so midtones keep their brightness.
 *  Blue     g * (0.86, 0.98, 1.16): cool cyanotype; luma of the weights 0.97.
 *  Contrast S-curve, half linear 1.35x contrast around 0.5, half smoothstep(0.08, 0.92): neutral hue.
 *  Soft     0.10 + 0.80 g with a slight warmth (1.02, 1.0, 0.96): lifted blacks, lowered whites.
 *  Warm     selenium: g * mix((1.03, 1.0, 0.96), (1.14, 0.94, 1.06), t), t = 1 - smoothstep(0, 0.75, g):
 *           brown-purple in the shadows, fading to a faint warm neutral in the highlights.
 */
export const TONES = [
  { id: 'neutral',  label: 'Neutral',  name: 'Neutral' },
  { id: 'sepia',    label: 'Sepia',    name: 'Sepia' },
  { id: 'blue',     label: 'Blue',     name: 'Blue' },
  { id: 'contrast', label: 'Contrast', name: 'High contrast' },
  { id: 'soft',     label: 'Faded',    name: 'Soft and faded' },
  { id: 'warm',     label: 'Warm',     name: 'Warm selenium' },
];
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
/** JS twin of the shader's tone(): rgb (0..1 each) for gray level g (0..1). */
export function toneRgb(tone, g) {
  switch (tone) {
    case 1: return [1.10, 0.97, 0.77].map((c) => clamp01(g * c));
    case 2: return [0.86, 0.98, 1.16].map((c) => clamp01(g * c));
    case 3: { const hc = clamp01((g - 0.5) * 1.35 + 0.5); const o = 0.5 * hc + 0.5 * smooth(0.08, 0.92, g); return [o, o, o]; }
    case 4: { const b = 0.10 + 0.80 * g; return [1.02, 1.0, 0.96].map((c) => clamp01(b * c)); }
    case 5: { const t = 1 - smooth(0, 0.75, g); const a = [1.03, 1.0, 0.96], b = [1.14, 0.94, 1.06]; return a.map((c, i) => clamp01(g * (c + (b[i] - c) * t))); }
    default: return [clamp01(g), clamp01(g), clamp01(g)];
  }
}

// canvas -> the Renderer that owns it, so releaseRender() can free the GPU memory behind a full-size render.
const FULL = new WeakMap();

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5); // (0,0) = top-left of the source
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

// Same, but for the blur framebuffers: texel row 0 of the framebuffer holds the TOP of the picture, which is
// how an uploaded source texture is laid out, so the main pass can sample both with the same uv.
const VERT_FBO = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, aPos.y * 0.5 + 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

// One separable Gaussian pass. uStep = uv distance between taps along the blur direction,
// uSigma = sigma measured in taps. 2 * BLUR_TAPS + 1 taps, linear filtering does the rest.
const FRAG_BLUR = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uStep;
uniform float uSigma;
void main() {
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int i = -${BLUR_TAPS}; i <= ${BLUR_TAPS}; i++) {
    float fi = float(i);
    float w = exp(-0.5 * fi * fi / (uSigma * uSigma));
    acc += texture2D(uTex, vUv + uStep * fi).rgb * w;
    wsum += w;
  }
  gl_FragColor = vec4(acc / wsum, 1.0);
}`;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform sampler2D uMask;
uniform sampler2D uBlurTex;   // blurred copy of the source (same uv as uTex)
uniform sampler2D uBlurMask;  // person mask used by the background blur (white = person, stays sharp)
uniform float uHues[${MAX_TARGETS}];
uniform float uOutHue[${MAX_TARGETS}];  // hue to show each target as
uniform float uRecolor[${MAX_TARGETS}]; // 1 = this target is shown as uOutHue
uniform int   uCount;
uniform float uAnyRecolor;
uniform float uTol;
uniform float uSoft;
uniform int   uMaskMode; // 0 off, 1 force gray, 2 force natural color
uniform float uEdge;     // 0 = use the mask as is; (0,1] = soft..tight edge curve
uniform float uMirror;
uniform int   uTone;     // 0 neutral, 1 sepia, 2 blue, 3 high contrast, 4 soft, 5 warm (see TONES in renderer.js)
uniform float uBypass;   // 1 = show the untouched source
uniform float uBlur;     // 1 = blur the background
uniform vec2  uBlurMaskTexel;

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 hsv2rgb(vec3 c) {
  vec3 p = abs(fract(c.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y);
}

// The gray part's tone; g = luma 0..1. Keep in step with toneRgb() in renderer.js.
vec3 tone(float g) {
  if (uTone == 1) return clamp(g * vec3(1.10, 0.97, 0.77), 0.0, 1.0);
  if (uTone == 2) return clamp(g * vec3(0.86, 0.98, 1.16), 0.0, 1.0);
  if (uTone == 3) {
    float hc = clamp((g - 0.5) * 1.35 + 0.5, 0.0, 1.0);
    return vec3(0.5 * hc + 0.5 * smoothstep(0.08, 0.92, g));
  }
  if (uTone == 4) return clamp((0.10 + 0.80 * g) * vec3(1.02, 1.0, 0.96), 0.0, 1.0);
  if (uTone == 5) {
    float t = 1.0 - smoothstep(0.0, 0.75, g);
    return clamp(g * mix(vec3(1.03, 1.0, 0.96), vec3(1.14, 0.94, 1.06), t), 0.0, 1.0);
  }
  return vec3(g);
}

// Person mask for the blur, with a small extra feather (5 taps) so no hard halo is left around people.
float blurPerson(vec2 uv) {
  vec2 o = uBlurMaskTexel * 1.5;
  float m = texture2D(uBlurMask, uv).r * 2.0
          + texture2D(uBlurMask, uv + vec2(o.x, 0.0)).r + texture2D(uBlurMask, uv - vec2(o.x, 0.0)).r
          + texture2D(uBlurMask, uv + vec2(0.0, o.y)).r + texture2D(uBlurMask, uv - vec2(0.0, o.y)).r;
  return smoothstep(0.1, 0.9, m / 6.0);
}

void main() {
  vec2 uv = vec2(mix(vUv.x, 1.0 - vUv.x, uMirror), vUv.y);
  vec3 src = texture2D(uTex, uv).rgb;
  if (uBypass > 0.5) { gl_FragColor = vec4(src, 1.0); return; }

  // Background blur first: everything below (pop, tone, recolor) sees the blurred background.
  vec3 rgb = src;
  if (uBlur > 0.5) rgb = mix(texture2D(uBlurTex, uv).rgb, src, blurPerson(uv));

  float gray = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  vec3 hsv = rgb2hsv(rgb);

  // Low-saturation and very dark pixels never pop: their hue is meaningless.
  float chroma = smoothstep(0.15, 0.30, hsv.y) * smoothstep(0.08, 0.18, hsv.z);

  float keep = 0.0;
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int i = 0; i < ${MAX_TARGETS}; i++) {
    if (i >= uCount) break;
    float d = abs(hsv.x - uHues[i]);
    d = min(d, 1.0 - d); // hue is circular
    float k = (1.0 - smoothstep(uTol, uTol + max(uSoft, 0.0001), d)) * chroma;
    keep = max(keep, k);
    if (uAnyRecolor > 0.5) {
      // this target's version of the pixel: its hue moved by (show-as hue - target hue), s and v kept
      vec3 c = rgb;
      if (uRecolor[i] > 0.5) c = hsv2rgb(vec3(fract(hsv.x + uOutHue[i] - uHues[i] + 1.0), hsv.y, hsv.z));
      acc += k * c;
      wsum += k;
    }
  }
  float keepTargets = keep;
  float peopleColor = 0.0; // how much this pixel belongs to a person in People "Color" mode
  // Person mask: the mask lives in source space, so it is sampled with the same (mirrored) uv.
  if (uMaskMode > 0) {
    float m = texture2D(uMask, uv).r;
    if (uEdge > 0.0) {
      float w = mix(0.5, 0.03, clamp(uEdge, 0.0, 1.0)); // soft -> tight
      m = smoothstep(0.5 - w, 0.5 + w, m);
    }
    if (uMaskMode == 1) keep *= 1.0 - m;   // B&W: always gray, even if the hue matches
    else { keep = max(keep, m); peopleColor = m; } // Color: always natural color
  }

  vec3 colorOut = rgb;
  if (uAnyRecolor > 0.5 && wsum > 0.0001) {
    // overlapping targets blend by their weights, so there is no seam where they meet
    float rw = 1.0;
    // People in "Color" mode always keep their natural color: recolor never tints skin or clothes inside the mask
    if (uMaskMode == 2) rw = 1.0 - peopleColor;
    colorOut = mix(rgb, acc / wsum, rw);
  }
  gl_FragColor = vec4(mix(tone(gray), colorOut, keep), 1.0);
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

    const prog = this._link(VERT, FRAG);
    this.prog = prog;
    this.blurProg = null; // built the first time a blur is drawn (most sessions never need it)
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); // aPos is bound to location 0 in every program (see _link)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.u = {};
    for (const n of ['uTex', 'uMask', 'uBlurTex', 'uBlurMask', 'uHues', 'uOutHue', 'uRecolor', 'uCount', 'uAnyRecolor', 'uTol', 'uSoft',
      'uMaskMode', 'uEdge', 'uMirror', 'uTone', 'uBypass', 'uBlur', 'uBlurMaskTexel']) {
      this.u[n] = gl.getUniformLocation(prog, n);
    }
    this.srcTex = this._makeTexture(0);
    this.maskTex = this._makeTexture(1);
    this.blurTex = this._makeTexture(2);     // replaced by the blurred copy while a blur is drawn
    this.blurMaskTex = this._makeTexture(3);
    gl.uniform1i(this.u.uTex, 0);
    gl.uniform1i(this.u.uMask, 1);
    gl.uniform1i(this.u.uBlurTex, 2);
    gl.uniform1i(this.u.uBlurMask, 3);

    // maskMode: 0 off, 1 force gray, 2 force color. faceOn is the v1 spelling of maskMode 1.
    // outHues / recolor are parallel to hues. tone is an index into TONES. blur: 1 = on, blurStrength 0..1.
    this.params = {
      hues: [], outHues: [], recolor: [], tol: 0.06, soft: 0.03, maskMode: 0, faceOn: false, edge: 0, mirror: false,
      tone: 0, bypass: false, blur: 0, blurStrength: 0.5,
    };
    this.source = null;
    this.live = false;
    this.srcDirty = true;
    this.maskDirty = true;
    this.maskCanvas = null; // null = 1x1 black texture (no person anywhere)
    this.blurMaskCanvas = null; // null = nobody to keep sharp: the background blur is skipped
    this.blurMaskDirty = true;
    this.blurLong = BLUR_LONG_LIVE;
    this.blurError = null;  // set when the blur framebuffers could not be made (the picture then renders without blur)
    this._blur = null;      // {w, h, texA, fboA, texB, fboB}
    this.maxLong = 0;
  }

  _link(vert, frag) {
    const gl = this.gl;
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, vert));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, frag));
    gl.bindAttribLocation(prog, 0, 'aPos');
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('Program link failed: ' + gl.getProgramInfoLog(prog));
    }
    return prog;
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

  /** Update uniforms. Any subset of {hues, outHues, recolor, tol, soft, maskMode, edge, mirror, tone, bypass, blur, blurStrength} (faceOn = v1 alias of maskMode 1). */
  setParams(p) { Object.assign(this.params, p); }

  /** Pass a canvas (white = person/face, source space) or null for "nobody". Re-uploaded on the next render. */
  setMask(canvas) {
    this.maskCanvas = canvas;
    this.maskDirty = true;
  }

  /** Person mask for the background blur (white = person, stays sharp), or null for "nobody to protect": no blur. */
  setBlurMask(canvas) {
    this.blurMaskCanvas = canvas;
    this.blurMaskDirty = true;
  }

  /** v1 name, kept so older callers keep working. */
  setFaceMask(canvas) { this.setMask(canvas); }

  /** Force the next render to re-upload a still source. */
  invalidate() { this.srcDirty = true; }

  /** True when the blur would be drawn: it is on, and there is a person mask to keep sharp. */
  _blurActive() { return !!this.params.blur && !!this.blurMaskCanvas && !this.blurError; }

  /** Can this GPU render into small RGBA framebuffers (what the blur needs)? Safe to call any time. */
  blurSupported() {
    if (this.blurError) return false;
    try { this._ensureBlurTargets(4, 4); return !this.blurError; } catch (_) { return false; }
  }

  _makeTarget(w, h) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + 5);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, ok };
  }

  _freeBlurTargets() {
    const gl = this.gl, b = this._blur;
    if (!b) return;
    for (const t of [b.A, b.B]) { gl.deleteFramebuffer(t.fbo); gl.deleteTexture(t.tex); }
    this._blur = null;
  }

  /** (Re)make the two blur framebuffers at w x h. Sets blurError (and leaves no half-made state) on failure. */
  _ensureBlurTargets(w, h) {
    if (this._blur && this._blur.w === w && this._blur.h === h) return;
    this._freeBlurTargets();
    try {
      if (!this.blurProg) {
        this.blurProg = this._link(VERT_FBO, FRAG_BLUR);
        const gl = this.gl;
        this.ub = { uTex: gl.getUniformLocation(this.blurProg, 'uTex'), uStep: gl.getUniformLocation(this.blurProg, 'uStep'), uSigma: gl.getUniformLocation(this.blurProg, 'uSigma') };
      }
      const A = this._makeTarget(w, h), B = this._makeTarget(w, h);
      this._blur = { w, h, A, B };
      if (!A.ok || !B.ok || this.gl.getError() !== this.gl.NO_ERROR) throw new Error('Cannot render into a framebuffer of ' + w + 'x' + h);
    } catch (e) {
      this._freeBlurTargets();
      this.blurError = e;
      console.warn('Background blur is not available on this device', e);
    }
  }

  /** Blur the source into this._blur.B: horizontal pass source -> A, vertical pass A -> B, both at reduced size. */
  _blurPasses(cw, ch) {
    const gl = this.gl;
    const k = Math.min(1, this.blurLong / Math.max(cw, ch));
    const w = Math.max(2, Math.round(cw * k)), h = Math.max(2, Math.round(ch * k));
    this._ensureBlurTargets(w, h);
    const b = this._blur;
    if (!b) return false;
    // sigma in pixels of the reduced picture; taps are spread out (step >= 1 px) so 17 taps cover about +-2.7 sigma
    const sigma = Math.max(1, Math.max(w, h) * (BLUR_SIGMA_LIGHT + (BLUR_SIGMA_STRONG - BLUR_SIGMA_LIGHT) * clamp01(this.params.blurStrength)));
    const step = Math.max(1, sigma / 3), sigmaTaps = sigma / step;
    gl.useProgram(this.blurProg);
    gl.viewport(0, 0, w, h);
    gl.uniform1f(this.ub.uSigma, sigmaTaps);
    // pass 1: the source (unit 0) -> A
    gl.uniform1i(this.ub.uTex, 0);
    gl.uniform2f(this.ub.uStep, step / w, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.A.fbo);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    // pass 2: A (unit 5) -> B
    gl.activeTexture(gl.TEXTURE0 + 5);
    gl.bindTexture(gl.TEXTURE_2D, b.A.tex);
    gl.uniform1i(this.ub.uTex, 5);
    gl.uniform2f(this.ub.uStep, 0, step / h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, b.B.fbo);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0 + 2);
    gl.bindTexture(gl.TEXTURE_2D, b.B.tex);
    return true;
  }

  /** Draw one frame. Returns false if the source isn't ready yet. */
  render() {
    const gl = this.gl;
    if (!this.source) return false;
    if (this.source instanceof HTMLVideoElement &&
        (this.source.readyState < 2 || !this.source.videoWidth)) return false;
    if (!this._fitCanvas()) return false;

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
    const bypass = !!p.bypass;
    let blur = 0;
    if (!bypass && p.blur && this.blurMaskCanvas && !this.blurError) {
      if (this.blurMaskDirty) {
        gl.activeTexture(gl.TEXTURE0 + 3);
        gl.bindTexture(gl.TEXTURE_2D, this.blurMaskTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.blurMaskCanvas);
        this.blurMaskDirty = false;
      }
      if (this._blurPasses(this.canvas.width, this.canvas.height)) blur = 1;
    }

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    const hues = new Float32Array(MAX_TARGETS), outHues = new Float32Array(MAX_TARGETS), recolor = new Float32Array(MAX_TARGETS);
    const n = Math.min(p.hues.length, MAX_TARGETS);
    let any = 0;
    for (let i = 0; i < n; i++) {
      hues[i] = p.hues[i];
      const rc = !!(p.recolor && p.recolor[i]);
      recolor[i] = rc ? 1 : 0;
      outHues[i] = rc && typeof p.outHues[i] === 'number' ? p.outHues[i] : p.hues[i];
      if (rc) any = 1;
    }
    gl.uniform1fv(this.u.uHues, hues);
    gl.uniform1fv(this.u.uOutHue, outHues);
    gl.uniform1fv(this.u.uRecolor, recolor);
    gl.uniform1i(this.u.uCount, n);
    gl.uniform1f(this.u.uAnyRecolor, any);
    gl.uniform1f(this.u.uTol, p.tol);
    gl.uniform1f(this.u.uSoft, p.soft);
    gl.uniform1i(this.u.uMaskMode, p.maskMode || (p.faceOn ? 1 : 0));
    gl.uniform1f(this.u.uEdge, p.edge || 0);
    gl.uniform1f(this.u.uMirror, p.mirror ? 1 : 0);
    gl.uniform1i(this.u.uTone, Math.max(0, Math.min(TONES.length - 1, p.tone | 0)));
    gl.uniform1f(this.u.uBypass, bypass ? 1 : 0);
    gl.uniform1f(this.u.uBlur, blur);
    const bm = this.blurMaskCanvas;
    gl.uniform2f(this.u.uBlurMaskTexel, 1 / Math.max(1, bm ? bm.width : 1), 1 / Math.max(1, bm ? bm.height : 1));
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
      // Saved pictures never show the before/after bypass; the blur is a bit sharper-resolved than in the preview.
      Object.assign(r.params, this.params, { hues: this.params.hues.slice(), outHues: (this.params.outHues || []).slice(), recolor: (this.params.recolor || []).slice(), bypass: false });
      r.blurLong = BLUR_LONG_FULL;
      r.setSource(src, { live: false });
      r.setMask(this.maskCanvas);
      r.setBlurMask(this.blurMaskCanvas);
      if (!r.render()) throw new Error('Full-size render did not start');
      if (r.blurError && this.params.blur && this.blurMaskCanvas) throw r.blurError; // would differ from the preview: let the caller fall back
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
  try { r._freeBlurTargets(); } catch (_) { /* ignore */ }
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
