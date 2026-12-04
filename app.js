// app.js — state, UI wiring, camera/edit modes, capture and save.
import { Renderer, releaseRender, renderLost, TONES, toneRgb } from './renderer.js';
import { FaceDetection, FaceTracker, buildMask } from './faces.js';
import { PeopleSegmentation } from './people.js';
import { CanvasRecorder, recordingSupported, tapElementAudio } from './recorder.js';
import { CaptureStore } from './store.js';

const $ = (id) => document.getElementById(id);
const appEl = $('app');
const canvas = $('view');

// ---------- Colors ----------
const PRESETS = [
  { id: 'red',    label: 'Red',    hue: 0.00, hex: '#ff2d2d' },
  { id: 'orange', label: 'Orange', hue: 0.07, hex: '#ff8a1f' },
  { id: 'yellow', label: 'Yellow', hue: 0.15, hex: '#ffd60a' },
  { id: 'green',  label: 'Green',  hue: 0.33, hex: '#34c759' },
  { id: 'teal',   label: 'Teal',   hue: 0.48, hex: '#19c2b8' },
  { id: 'blue',   label: 'Blue',   hue: 0.60, hex: '#2f7bff' },
  { id: 'purple', label: 'Purple', hue: 0.75, hex: '#9b4dff' },
  { id: 'pink',   label: 'Pink',   hue: 0.92, hex: '#ff4fa3' },
];
const MAX_COLORS = 3;
const MAX_SAMPLED = 3;   // eyedropper chips that can exist at once

function hexToHsv(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6; else if (mx === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
    h /= 6; if (h < 0) h += 1;
  }
  return { h, s: mx ? d / mx : 0, v: mx };
}
const HEX_RE = /^#[0-9a-f]{6}$/i;
const toHex = (r, g, b) => '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

// ---------- State & persistence ----------
const STORE = 'popmask.v1';
const PEOPLE_IDS = ['off', 'face-bw', 'face-color', 'body-bw', 'body-color'];
const TONE_IDS = TONES.map((t) => t.id);
const state = {
  selected: ['red'],      // ordered by selection time; oldest first. Ids: a preset id, 'custom' or a sampled id ('s1', 's2', ...)
  custom: null,           // '#rrggbb' or null
  sampled: [],            // eyedropper chips, oldest first: [{id: 's1', hex: '#rrggbb'}], at most MAX_SAMPLED
  sampleSeq: 0,           // last number used for a sampled id (ids are never reused, so recolor choices cannot attach to the wrong chip)
  recolor: {},            // chip id -> '#rrggbb' it is shown as (absent = keep as is)
  tone: 'neutral',        // one of TONES: the look of the gray parts
  blur: false, blurStrength: 0.5, // background blur on/off and 0 (light) .. 1 (strong)
  tol: 0.06, soft: 0.03, faceArea: 1.35, bodyEdge: 0.5,
  people: 'off',          // 'off' | 'face-bw' | 'face-color' | 'body-bw' | 'body-color'
  facing: 'environment',
  capture: 'photo',       // 'photo' | 'video'
};
const isSampledId = (id) => state.sampled.some((c) => c.id === id);
function chipInfo(id) {
  if (id === 'custom') return state.custom ? { id, label: 'Custom', hex: state.custom, hue: hexToHsv(state.custom).h } : null;
  const p = PRESETS.find((x) => x.id === id);
  if (p) return { id, label: p.label, hex: p.hex, hue: p.hue };
  const c = state.sampled.find((x) => x.id === id);
  return c ? { id, label: 'Picked', hex: c.hex, hue: hexToHsv(c.hex).h } : null;
}
const labelOf = (id) => (chipInfo(id) || {}).label;

function load() {
  try {
    const o = JSON.parse(localStorage.getItem(STORE) || '{}');
    if (!o || typeof o !== 'object') return;
    if (typeof o.custom === 'string' && HEX_RE.test(o.custom)) state.custom = o.custom;
    // Everything below validates what it reads: a corrupt value falls back to the default for that one setting.
    if (Array.isArray(o.sampled)) {
      const seen = new Set();
      state.sampled = o.sampled.filter((c) => c && typeof c.id === 'string' && /^s\d{1,6}$/.test(c.id) && typeof c.hex === 'string' && HEX_RE.test(c.hex) && !seen.has(c.id) && seen.add(c.id))
        .map((c) => ({ id: c.id, hex: c.hex.toLowerCase() })).slice(-MAX_SAMPLED);
    }
    state.sampleSeq = Math.max(0, ...state.sampled.map((c) => parseInt(c.id.slice(1), 10)), Number.isInteger(o.sampleSeq) && o.sampleSeq > 0 && o.sampleSeq < 1e6 ? o.sampleSeq : 0);
    if (Array.isArray(o.selected)) {
      const ok = o.selected.filter((id, i, arr) => typeof id === 'string' && arr.indexOf(id) === i && (id === 'custom' ? !!state.custom : !!chipInfo(id)));
      state.selected = ok.slice(0, MAX_COLORS);
    }
    for (const k of ['tol', 'soft', 'faceArea', 'bodyEdge']) if (typeof o[k] === 'number' && isFinite(o[k])) state[k] = o[k];
    // v1 stored a boolean faceMask; v2 stores one of the People modes. Anything unrecognised means Off.
    if ('people' in o) state.people = PEOPLE_IDS.includes(o.people) ? o.people : 'off';
    else if (o.faceMask === true) state.people = 'face-bw';
    if (TONE_IDS.includes(o.tone)) state.tone = o.tone;
    if (o.blur === true) state.blur = true;
    if (typeof o.blurStrength === 'number' && isFinite(o.blurStrength)) state.blurStrength = Math.min(1, Math.max(0, o.blurStrength));
    if (o.recolor && typeof o.recolor === 'object' && !Array.isArray(o.recolor)) {
      for (const [id, hex] of Object.entries(o.recolor)) {
        if (typeof hex === 'string' && HEX_RE.test(hex) && chipInfo(id)) state.recolor[id] = hex.toLowerCase();
      }
    }
  } catch (_) { /* storage unavailable or corrupt: use defaults */ }
}
function save() {
  try {
    localStorage.setItem(STORE, JSON.stringify({
      selected: state.selected, custom: state.custom, tol: state.tol, soft: state.soft, faceArea: state.faceArea, bodyEdge: state.bodyEdge,
      people: state.people, sampled: state.sampled, sampleSeq: state.sampleSeq, recolor: state.recolor,
      tone: state.tone, blur: state.blur, blurStrength: state.blurStrength,
    }));
  } catch (_) { /* ignore */ }
}
load();

// ---------- Core objects ----------
let renderer;
try {
  renderer = new Renderer(canvas);
} catch (e) {
  console.warn(e);
  showStartError('This browser could not start WebGL, which PopMask needs. Try updating iOS.');
}
const faces = new FaceDetection();
const tracker = new FaceTracker();
const people = new PeopleSegmentation();
const maskCanvas = document.createElement('canvas');
let stillFaces = null;  // face boxes for the edited photo (null = not detected yet)
let stillBody = null;   // {canvas, max} sharp body mask for the edited photo (null = not computed yet)

// Hidden <video> that receives the camera stream (kept in the DOM: iOS is happier).
const camVideo = document.createElement('video');
camVideo.setAttribute('playsinline', ''); camVideo.setAttribute('muted', ''); camVideo.setAttribute('autoplay', '');
camVideo.muted = true; camVideo.playsInline = true;
camVideo.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;';
document.body.appendChild(camVideo);

let stream = null;      // camera stream
let micStream = null;   // mic stream (video mode only)
let recorder = null;
let recTimer = 0;
let activeVideo = camVideo; // the <video> currently feeding the renderer (camera or library)
let editKind = null;    // 'image' | 'video' | null
let editUrl = null;
let editVideo = null;
let stillCanvas = null;
let exporting = null;   // {cancel, interrupted, abortNow, wake} while exporting a library video
let streamProfile = null; // 'photo' | 'video': which constraint set opened the current camera stream
let photoLong = 0;        // long side (px) of the stream the Photo profile got; > PREVIEW_MAX means Video mode should reopen a smaller one

const PREVIEW_MAX = 1920; // photo mode: the on-screen canvas never renders bigger than this (smooth live view)
const VIDEO_MAX = 1280;   // video mode: recording canvas cap

// ---------- Toast ----------
let toastTimer = 0;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------- Mode / UI ----------
function setMode(m) {
  if (sampling && m !== appEl.dataset.mode) setSampling(false);
  appEl.dataset.mode = m;
}
function mode() { return appEl.dataset.mode; }

function showStartError(msg) {
  const box = $('start-error');
  box.textContent = msg;
  box.hidden = false;
}

function applyParams() {
  if (!renderer) return;
  // One entry per picked color: its hue, and the hue it is shown as when it has a "Show as" color.
  const targets = state.selected.map((id) => {
    const info = chipInfo(id);
    if (!info) return null;
    const as = state.recolor[id];
    return { hue: info.hue, outHue: as ? hexToHsv(as).h : info.hue, recolor: !!as };
  }).filter(Boolean);
  renderer.setParams({
    hues: targets.map((t) => t.hue), outHues: targets.map((t) => t.outHue), recolor: targets.map((t) => t.recolor),
    tol: state.tol, soft: state.soft,
    maskMode: peopleReady() ? peopleInfo().maskMode : 0,
    edge: peopleKind() === 'body' ? state.bodyEdge : 0, // face ellipses already have soft edges: use them as is
    mirror: state.facing === 'user' && mode() === 'camera',
    tone: Math.max(0, TONE_IDS.indexOf(state.tone)),
    blur: state.blur ? 1 : 0, blurStrength: state.blurStrength,
  });
  requestRender();
}

let renderQueued = false;
/** Re-render once (needed when nothing is animating, e.g. an edited still). */
function requestRender() {
  if (renderQueued || !renderer) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderer.render(); });
}

// ---------- Chips ----------
const nameOfHex = (hex) => { const p = PRESETS.find((x) => x.hex === hex); return p ? p.label : 'Custom color'; };
let sampling = false;      // eyedropper mode: the next tap on the picture picks a color
let suppressClick = false; // a long press just opened the Color sheet: swallow the click that follows it
let pressGuard = false;    // ... and keep that sheet from reacting to the finger lifting over it

function renderChips() {
  const box = $('chips');
  box.textContent = '';
  const mk = (id, label, hex) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip'; b.dataset.id = id;
    b.setAttribute('aria-pressed', String(state.selected.includes(id)));
    const as = state.recolor[id];
    b.setAttribute('aria-label', as ? `${label}, shown as ${nameOfHex(as)}` : label);
    b.innerHTML = '<span class="dot"><svg><use href="#i-check"/></svg></span><span class="label"></span>';
    // A recolored chip shows a split swatch: its own color on the left, the color it is shown as on the right.
    b.querySelector('.dot').style.background = as ? `linear-gradient(90deg, ${hex} 50%, ${as} 50%)` : hex;
    if (as) b.classList.add('recolored');
    b.querySelector('.label').textContent = label;
    b.addEventListener('click', () => {
      if (suppressClick) { suppressClick = false; return; }
      toggleColor(id);
    });
    attachLongPress(b, id);
    return b;
  };

  // Eyedropper chip: always first.
  const pick = document.createElement('button');
  pick.type = 'button'; pick.className = 'chip pick'; pick.dataset.id = 'pick'; pick.id = 'chip-pick';
  pick.setAttribute('aria-pressed', String(sampling));
  pick.setAttribute('aria-label', 'Pick a color from the photo');
  pick.innerHTML = '<span class="dot"><svg><use href="#i-eyedropper"/></svg></span><span class="label">Pick</span>';
  pick.addEventListener('click', () => setSampling(!sampling));
  box.appendChild(pick);

  state.sampled.forEach((c) => box.appendChild(mk(c.id, 'Picked', c.hex)));
  PRESETS.forEach((p) => box.appendChild(mk(p.id, p.label, p.hex)));
  if (state.custom) box.appendChild(mk('custom', 'Custom', state.custom));

  // "+" chip: a transparent <input type=color> sits on top so the tap opens the native picker.
  const add = document.createElement('div');
  add.className = 'chip add';
  add.innerHTML = '<span class="dot"><svg style="opacity:1"><use href="#i-plus"/></svg></span><span class="label">Custom</span>' +
    '<input type="color" aria-label="Pick a custom color">';
  const input = add.querySelector('input');
  input.value = state.custom || '#ff2d2d';
  input.id = 'custom-color';
  input.addEventListener('input', () => setCustom(input.value, false));
  input.addEventListener('change', () => setCustom(input.value, true));
  box.appendChild(add);
}

/** Press and hold (450 ms) a color chip to open its Color sheet; moving more than 10 px (scrolling the row) cancels. */
const LONG_PRESS_MS = 450, LONG_PRESS_SLOP = 10;
function attachLongPress(el, id) {
  let timer = 0, pid = null, sx = 0, sy = 0;
  const cancel = () => { clearTimeout(timer); timer = 0; pid = null; };
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    cancel();
    pid = e.pointerId; sx = e.clientX; sy = e.clientY;
    timer = setTimeout(() => {
      timer = 0;
      suppressClick = true; pressGuard = true;
      const release = () => setTimeout(() => { suppressClick = false; pressGuard = false; }, 450);
      document.addEventListener('pointerup', release, { once: true });
      document.addEventListener('pointercancel', release, { once: true });
      openColorSheet(id);
    }, LONG_PRESS_MS);
  });
  el.addEventListener('pointermove', (e) => { if (timer && e.pointerId === pid && Math.hypot(e.clientX - sx, e.clientY - sy) > LONG_PRESS_SLOP) cancel(); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) el.addEventListener(ev, cancel);
  el.addEventListener('contextmenu', (e) => e.preventDefault()); // no iOS callout on a long press
}

function dismissHint() {
  $('hint').hidden = true;
  try { localStorage.setItem('popmask.hint', '1'); } catch (_) { /* ignore */ }
}

/** Add a color to the selection (newest last); the 4th replaces the oldest. Returns the toast text for a replacement, or ''. */
function select(id) {
  state.selected.push(id);
  if (state.selected.length > MAX_COLORS) {
    const dropped = state.selected.shift(); // oldest out
    return `Up to ${MAX_COLORS} colors. Replaced ${labelOf(dropped)}.`;
  }
  return '';
}

function toggleColor(id) {
  dismissHint();
  const i = state.selected.indexOf(id);
  if (i >= 0) {
    state.selected.splice(i, 1);
  } else {
    const msg = select(id);
    if (msg) toast(msg);
  }
  save(); renderChipsKeepScroll(); applyParams(); updateAdjustUI();
}

function renderChipsKeepScroll() {
  const box = $('chips'); const x = box.scrollLeft;
  renderChips(); box.scrollLeft = x;
}

function setCustom(hex, final) {
  state.custom = hex;
  let msg = '';
  if (!state.selected.includes('custom')) msg = select('custom');
  if (msg) toast(msg);
  dismissHint();
  // Update visuals in place while the native picker is open (don't rebuild the input).
  if (final) {
    save();
    const hsv = hexToHsv(hex);
    if (hsv.s < 0.2) toast('That color is close to gray, so it will not pop much.');
    renderChipsKeepScroll();
  } else {
    const chip = $('chips').querySelector('.chip[data-id="custom"]');
    if (chip) chip.querySelector('.dot').style.background = state.recolor.custom ? `linear-gradient(90deg, ${hex} 50%, ${state.recolor.custom} 50%)` : hex;
  }
  applyParams(); updateAdjustUI();
}

/** Delete a sampled or custom chip: from the row, the selection and the recolor choices. */
function removeColor(id) {
  state.selected = state.selected.filter((x) => x !== id);
  delete state.recolor[id];
  if (id === 'custom') state.custom = null;
  else state.sampled = state.sampled.filter((c) => c.id !== id);
  save(); renderChipsKeepScroll(); applyParams(); updateAdjustUI();
}

// ---------- Eyedropper ----------
// Tap the Pick chip, then tap the photo: the color of the SOURCE under the finger (before gray, tone, blur or
// recolor) becomes a "Picked" chip. The ring follows the finger; the pick happens when it lifts.
const sampleRing = $('sample-ring');
let samplePid = null;
let sampleCtx = null;

function setSampling(on) {
  on = !!on && mode() !== 'start';
  if (sampling === on) return;
  sampling = on;
  appEl.classList.toggle('sampling', on);
  $('sample-banner').hidden = !on;
  if (on) $('hint').hidden = true; else showHintOnce();
  sampleRing.hidden = true; samplePid = null;
  cancelHold();
  renderChipsKeepScroll();
}

/** Map a screen point to the source picture (object-fit: cover, mirrored front camera) and average a small square around it. */
function readSource(clientX, clientY) {
  const src = renderer && renderer.source;
  if (!src) return null;
  const isVid = src instanceof HTMLVideoElement;
  const sw = isVid ? src.videoWidth : src.width, sh = isVid ? src.videoHeight : src.height;
  const rect = canvas.getBoundingClientRect(), cw = canvas.width, ch = canvas.height;
  if (!sw || !sh || !cw || !ch || !rect.width || !rect.height) return null;
  const scale = Math.max(rect.width / cw, rect.height / ch);              // object-fit: cover
  const ox = (rect.width - cw * scale) / 2, oy = (rect.height - ch * scale) / 2;
  let u = (clientX - rect.left - ox) / (cw * scale), v = (clientY - rect.top - oy) / (ch * scale);
  u = Math.min(1, Math.max(0, u)); v = Math.min(1, Math.max(0, v));
  if (renderer.params.mirror) u = 1 - u;                                   // the front camera preview is mirrored
  const n = Math.max(5, Math.round(Math.max(sw, sh) / 300));               // ~5x5 source pixels (a little more on 12 MP frames, which are noisier)
  const x0 = Math.min(sw - n, Math.max(0, Math.round(u * sw - n / 2))), y0 = Math.min(sh - n, Math.max(0, Math.round(v * sh - n / 2)));
  if (!sampleCtx) { const c = document.createElement('canvas'); c.width = c.height = 64; sampleCtx = c.getContext('2d', { willReadFrequently: true }); }
  try {
    sampleCtx.drawImage(src, x0, y0, n, n, 0, 0, n, n);
    const d = sampleCtx.getImageData(0, 0, n, n).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
    const k = d.length / 4;
    return toHex(r / k, g / k, b / k);
  } catch (e) { console.warn('Could not read the picture', e); return null; }
}

function moveRing(e) {
  const hex = readSource(e.clientX, e.clientY);
  sampleRing.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
  sampleRing.firstElementChild.style.background = hex || 'transparent';
  sampleRing.hidden = false;
}

function addSampled(hex) {
  dismissHint();
  hex = hex.toLowerCase();
  if (state.sampled.length >= MAX_SAMPLED) { // the oldest picked chip makes room
    const old = state.sampled.shift();
    state.selected = state.selected.filter((x) => x !== old.id);
    delete state.recolor[old.id];
  }
  const id = 's' + (++state.sampleSeq);
  state.sampled.push({ id, hex });
  const parts = [];
  const rep = select(id);
  if (rep) parts.push(rep);
  if (hexToHsv(hex).s < 0.15) parts.push('That color is close to gray, so it will not pop much.');
  if (parts.length) toast(parts.join(' '));
  save();
  setSampling(false);
  renderChipsKeepScroll();
  const chipEl = $('chips').querySelector(`.chip[data-id="${id}"]`);
  if (chipEl && chipEl.scrollIntoView) chipEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  applyParams(); updateAdjustUI();
}

// ---------- Press and hold: show the original ----------
// Touch and hold the picture (not the controls) for 250 ms to see the untouched source; let go and the effect is back.
// It is a renderer flag (uBypass), so nothing extra is rendered. Anything that is SAVED ignores it (see applyBypass).
const HOLD_MS = 250, HOLD_SLOP = 10;
let hold = null;            // the press being timed: {id, x, y, timer}
let holdActive = false;     // the original is being shown
let captureBusy = false;    // a photo is being taken: render with the effect whatever the finger does
let holdToastAt = -Infinity;

/** The one place that decides whether the renderer shows the original. */
function applyBypass() {
  if (!renderer) return;
  const want = holdActive && !captureBusy && !recorder && !exporting;
  if (renderer.params.bypass !== want) { renderer.setParams({ bypass: want }); requestRender(); }
  $('orig-pill').hidden = !want;
}
function cancelHold() {
  if (hold) { clearTimeout(hold.timer); hold = null; }
  if (holdActive) { holdActive = false; applyBypass(); }
}
function fireHold() {
  if (!hold) return;
  if (sampling) return;
  if (recorder || exporting) { // the recorder films this canvas: the original would end up in the video
    if (performance.now() - holdToastAt > 4000) { holdToastAt = performance.now(); toast('Compare is paused while recording.'); }
    return;
  }
  holdActive = true;
  applyBypass();
}

const stage = $('stage');
stage.addEventListener('contextmenu', (e) => e.preventDefault());
stage.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (mode() === 'start') return;
  if (sampling) { samplePid = e.pointerId; moveRing(e); return; }
  if (hold) return; // a second finger: the first press decides
  hold = { id: e.pointerId, x: e.clientX, y: e.clientY, timer: setTimeout(fireHold, HOLD_MS) };
});
stage.addEventListener('pointermove', (e) => {
  if (sampling) { if (e.pointerId === samplePid) moveRing(e); return; }
  if (hold && e.pointerId === hold.id && !holdActive && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > HOLD_SLOP) { clearTimeout(hold.timer); hold.timer = 0; }
});
stage.addEventListener('pointerup', (e) => {
  if (sampling) {
    if (e.pointerId !== samplePid) return;
    samplePid = null; sampleRing.hidden = true;
    const hex = readSource(e.clientX, e.clientY);
    if (hex) addSampled(hex);
    return;
  }
  if (hold && e.pointerId === hold.id) cancelHold();
});
for (const ev of ['pointercancel', 'pointerleave']) {
  stage.addEventListener(ev, (e) => {
    if (sampling) { if (e.pointerId === samplePid) { samplePid = null; sampleRing.hidden = true; } return; }
    if (hold && e.pointerId === hold.id) cancelHold();
  });
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sampling) setSampling(false); });

// ---------- People (face / body masks) ----------
// One mode at a time. B&W forces that region gray; Color forces it to keep its natural color.
const PEOPLE = {
  'off':        { label: 'Off',          kind: null,   maskMode: 0 },
  'face-bw':    { label: 'Face · B&W',   kind: 'face', maskMode: 1 },
  'face-color': { label: 'Face · Color', kind: 'face', maskMode: 2 },
  'body-bw':    { label: 'Body · B&W',   kind: 'body', maskMode: 1 },
  'body-color': { label: 'Body · Color', kind: 'body', maskMode: 2 },
};
const peopleInfo = () => PEOPLE[state.people] || PEOPLE.off;
const peopleKind = () => peopleInfo().kind;
const detectorFor = (kind) => (kind === 'face' ? faces : people);
function peopleReady() {
  const k = peopleKind();
  return !!k && detectorFor(k).status === 'ready';
}

let noteTimer = 0;
// The chip keeps its v1 id (#face-status); it now reports for both detectors.
function setPeopleNote(text, cls) {
  const n = $('face-status');
  clearTimeout(noteTimer);
  if (!text) { n.hidden = true; return; }
  n.textContent = text; n.className = 'chip-note' + (cls ? ' ' + cls : ''); n.hidden = false;
  if (cls !== 'loading') noteTimer = setTimeout(() => { n.hidden = true; }, 5000);
}

/** @param {''|'loading'|'error'} kind */
function updatePeopleUI(kind = '') {
  const b = $('btn-people');
  b.classList.remove('error', 'loading');
  if (kind) b.classList.add(kind);
  const label = kind === 'error' ? 'Unavailable' : peopleInfo().label;
  $('people-state').textContent = label;
  b.setAttribute('aria-label', kind === 'error' ? 'People: unavailable, tap to try again' : 'People: ' + label);
  document.querySelectorAll('#people-list [data-people]').forEach((r) => {
    r.setAttribute('aria-checked', String(r.dataset.people === state.people));
  });
  $('row-face').hidden = peopleKind() !== 'face';
  $('row-body').hidden = peopleKind() !== 'body';
  $('sec-people').hidden = !peopleKind();
}

async function ensureDetector(kind) {
  const d = detectorFor(kind);
  if (d.status === 'ready') return true;
  updatePeopleUI('loading');
  setPeopleNote(kind === 'face' ? 'Loading face detection…' : 'Loading body detection…', 'loading');
  try {
    await d.load();
    return true;
  } catch (e) {
    console.warn((kind === 'face' ? 'Face' : 'Body') + ' detection failed to load', e);
    return false;
  }
}

let peopleToken = 0;
/** Select a People mode. The chosen mode stays selected while its model loads; failure reverts to Off. */
async function setPeople(next) {
  if (!PEOPLE[next]) next = 'off';
  const token = ++peopleToken;
  const prevKind = peopleKind();
  state.people = next; save();
  setPeopleNote('');
  const kind = peopleKind();
  if (kind !== prevKind) { tracker.reset(); people.reset(); } // only the detector the mode needs keeps running
  updatePeopleUI(); rebuildMask(); applyParams();
  if (!kind) return;

  if (!(await ensureDetector(kind))) {
    if (token !== peopleToken) return;
    state.people = 'off'; save();
    updatePeopleUI('error');
    setPeopleNote(kind === 'face'
      ? 'Face detection could not load. Colors still work. Tap People to retry.'
      : 'Body detection could not load. Colors still work. Tap People to retry.', 'error');
    rebuildMask(); applyParams();
    return;
  }
  if (token !== peopleToken) return; // another mode was picked while loading
  setPeopleNote('');
  if (blurLoading) setPeopleNote('Loading background blur…', 'loading'); // the blur's model is still on its way
  updatePeopleUI();
  if (editKind === 'image') await computeStill(token);
  if (token !== peopleToken) return;
  tracker.reset();
  rebuildMask(); applyParams();
}

/** A persisted mode needs its model once the camera / editor opens. */
function resumePeople() {
  const k = peopleKind();
  if (k && detectorFor(k).status === 'idle') setPeople(state.people);
}

/** Shows "Processing…" only if the work takes longer than 300 ms. Returns the function that ends it. */
function processingNote() {
  let shown = false;
  const t = setTimeout(() => { shown = true; setPeopleNote('Processing…', 'loading'); }, 300);
  return () => { clearTimeout(t); if (shown) setPeopleNote(''); };
}

/** Run the still detection the current mode (and the background blur) needs for the edited photo (cached per photo). */
let stillBodyJob = null;
async function computeStill(token) {
  if (!stillCanvas) return;
  const kind = peopleKind();
  if (kind === 'face' && !stillFaces) {
    try {
      stillFaces = await faces.detectImage(stillCanvas, stillCanvas.width, stillCanvas.height);
    } catch (e) { console.warn(e); stillFaces = []; }
    if (token === undefined || token === peopleToken) {
      if (!stillFaces.length) toast('No faces found in this photo.');
    }
  }
  if ((kind === 'body' || state.blur) && !stillBody) {
    if (!stillBodyJob) {
      const canvasNow = stillCanvas;
      stillBodyJob = (async () => {
        const done = processingNote();
        try {
          const r = await people.segmentStill(canvasNow, canvasNow.width, canvasNow.height);
          if (canvasNow === stillCanvas) stillBody = r;
          return r;
        } catch (e) {
          console.warn('Body segmentation failed on the photo', e);
          toast('Could not find people in this photo.');
          return null;
        } finally { done(); stillBodyJob = null; }
      })();
    }
    const r = await stillBodyJob;
    if (r && r.max < 0.2 && (token === undefined || token === peopleToken)) toast('No people found in this photo.');
  }
}

function currentFaces() { return editKind === 'image' ? (stillFaces || []) : tracker.tracks; }

/** Point the shader at the mask for the current mode and source. */
function rebuildMask() {
  if (!renderer) return;
  const kind = peopleKind();
  if (kind === 'face') {
    const [w, h] = editKind === 'image' && stillCanvas ? [stillCanvas.width, stillCanvas.height]
      : [activeVideo.videoWidth || 16, activeVideo.videoHeight || 9];
    buildMask(maskCanvas, currentFaces(), w / h, state.faceArea);
    renderer.setMask(maskCanvas);
  } else if (kind === 'body') {
    renderer.setMask(editKind === 'image' ? (stillBody ? stillBody.canvas : null) : people.canvas);
  } else {
    renderer.setMask(null);
  }
  updateBlurMask();
}

/** The background blur keeps people sharp: it uses the body mask, whatever the People mode is. No person found = no blur. */
function updateBlurMask() {
  let c = null;
  if (state.blur && people.status === 'ready') {
    if (editKind === 'image') c = stillBody && stillBody.max >= 0.2 ? stillBody.canvas : null;
    else c = people.max >= 0.2 ? people.canvas : null;
  }
  renderer.setBlurMask(c);
}

// ---------- Background blur ----------
const needBody = () => peopleKind() === 'body' || state.blur; // does anything need the body segmenter?
let blurLoading = false;
let blurToken = 0;

function blurFailed(msg = 'Background blur could not load. Everything else still works.') {
  state.blur = false; save();
  blurLoading = false;
  setPeopleNote('');
  rebuildMask(); applyParams(); updateAdjustUI();
  toast(msg);
}

/** Switch the background blur on or off. On: make sure the GPU can do it and the body segmenter is loaded. */
async function setBlur(on) {
  const token = ++blurToken;
  state.blur = !!on; save();
  updateAdjustUI();
  if (!on) {
    blurLoading = false;
    if (peopleKind() !== 'body') people.reset(); // nothing else needs the body mask: stop and clear it
    setPeopleNote('');
    rebuildMask(); applyParams();
    return;
  }
  if (!renderer || !renderer.blurSupported()) { blurFailed(); return; }
  if (people.status !== 'ready') {
    blurLoading = true;
    setPeopleNote('Loading background blur…', 'loading');
    try { await people.load(); }
    catch (e) {
      console.warn('Background blur could not load its body detection', e);
      if (token === blurToken) blurFailed();
      return;
    }
    if (token !== blurToken) return; // switched off (or on again) while loading
    blurLoading = false;
    setPeopleNote('');
    updatePeopleUI();
  }
  if (editKind === 'image') await computeStill();
  if (token !== blurToken) return;
  rebuildMask(); applyParams();
}

/** A saved "on" needs its model once the camera / editor opens. */
function resumeBlur() {
  if (state.blur && people.status === 'idle') setBlur(true);
  else if (state.blur) { rebuildMask(); applyParams(); }
}

let lastDet = 0;
function maybeDetect(now) {
  if (editKind === 'image') return;
  const kind = peopleKind();
  const wantFace = kind === 'face' && faces.status === 'ready';
  const wantBody = needBody() && people.status === 'ready'; // Body modes, or any mode while the background blur is on
  if (!wantFace && !wantBody) return;
  if (now - lastDet < 66) return; // ~15 Hz, not every frame
  lastDet = now;
  let changed = false;
  if (wantFace) {
    try { tracker.update(faces.detectVideo(activeVideo, now), now); changed = true; }
    catch (e) { console.warn('detect failed', e); }
  }
  if (wantBody) {
    try { if (people.updateVideo(activeVideo, now)) changed = true; } // new (or cleared) live mask
    catch (e) { console.warn('detect failed', e); if (people.tick(now)) changed = true; }
  }
  if (changed) rebuildMask();
}

// ---------- Render loop ----------
let loopToken = 0;
function startLoop(videoEl) {
  const token = ++loopToken;
  activeVideo = videoEl;
  const tick = () => {
    if (token !== loopToken) return;
    frame();
    schedule();
  };
  const schedule = () => {
    if (token !== loopToken) return;
    if (videoEl.requestVideoFrameCallback) videoEl.requestVideoFrameCallback(tick);
    else requestAnimationFrame(tick);
  };
  schedule();
}
function stopLoop() { loopToken++; }

function frame() {
  maybeDetect(performance.now());
  renderer.render();
  if (exporting && exportVid) {
    const d = exportVid.duration;
    if (Number.isFinite(d) && d > 0) $('progress').firstElementChild.style.width = (100 * exportVid.currentTime / d).toFixed(1) + '%';
  }
}

// ---------- Camera ----------
function cameraErrorMessage(e) {
  const name = e && e.name;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return 'The camera needs a secure (https) connection. Open PopMask from its https address.';
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera access is blocked. On your iPhone, open Settings, then Safari, then Camera, and choose Ask or Allow. Then come back and tap Start camera.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No camera was found on this device.';
  if (name === 'NotReadableError') return 'The camera is in use by another app. Close it and try again.';
  return 'The camera could not start (' + ((e && e.message) || name || 'unknown error') + ').';
}

/**
 * Photo profile: ask for the biggest stream iOS allows, then step down (4032x3024, 3840x2160, 1920x1080),
 * then plain video:true. Video profile keeps the original single request (+ video:true) so recording is unchanged.
 * A step that fails for any reason except a permission problem moves on to the next one.
 */
function cameraLadder(facing, capture) {
  const f = { facingMode: { ideal: facing } };
  if (capture === 'video') return [{ ...f, width: { ideal: 1920 }, height: { ideal: 1080 } }];
  return [
    { ...f, width: { ideal: 4032 }, height: { ideal: 3024 } },
    { ...f, width: { ideal: 3840 }, height: { ideal: 2160 } },
    { ...f, width: { ideal: 1920 }, height: { ideal: 1080 } },
  ];
}

async function openStream(facing, capture) {
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) throw new Error('no mediaDevices');
  for (const video of cameraLadder(facing, capture)) {
    try {
      return await md.getUserMedia({ audio: false, video });
    } catch (e) {
      const name = e && e.name;
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'NotFoundError') throw e; // retrying cannot help
      console.warn('Camera request failed, trying a smaller one', name || e);
    }
  }
  return await md.getUserMedia({ audio: false, video: true });
}

function stopCamera() {
  stopLoop();
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  camVideo.srcObject = null;
}

async function startCamera() {
  if (!renderer) return false;
  stopCamera();
  try {
    stream = await openStream(state.facing, state.capture);
  } catch (e) {
    console.warn('camera error', e);
    setMode('start');
    showStartError(cameraErrorMessage(e));
    return false;
  }
  camVideo.srcObject = stream;
  try { await camVideo.play(); } catch (_) { /* autoplay muted should succeed; ignore */ }
  streamProfile = state.capture;
  {
    const t = stream.getVideoTracks()[0];
    const st = (t && t.getSettings && t.getSettings()) || {};
    const w = st.width || camVideo.videoWidth || 0, h = st.height || camVideo.videoHeight || 0;
    console.info(`PopMask camera stream: ${w}x${h} (${state.capture} profile)`);
    if (state.capture === 'photo') photoLong = Math.max(w, h, camVideo.videoWidth || 0, camVideo.videoHeight || 0);
  }
  editKind = null;
  setMode('camera');
  $('start-error').hidden = true;
  renderer.setSource(camVideo, { live: true });
  renderer.setMaxLongSide(state.capture === 'video' ? VIDEO_MAX : PREVIEW_MAX);
  tracker.reset(); people.reset(); stillFaces = null; stillBody = null;
  rebuildMask();
  applyParams();
  startLoop(camVideo);
  resumePeople();
  resumeBlur();
  showHintOnce();
  maybeRemind();
  return true;
}

function showHintOnce() {
  let seen = false;
  try { seen = !!localStorage.getItem('popmask.hint'); } catch (_) { /* ignore */ }
  $('hint').hidden = seen;
}

async function flipCamera() {
  if (recorder) return;
  state.facing = state.facing === 'user' ? 'environment' : 'user';
  const ok = await startCamera();
  if (!ok) { state.facing = state.facing === 'user' ? 'environment' : 'user'; }
}

// ---------- Screen wake lock (recording and exporting) ----------
// The screen must not dim or lock while a clip is being filmed or exported: iOS would suspend the page. The browser
// releases the lock itself whenever the page is hidden, so it is asked for again when the page is visible again.
let wakeLock = null;
let wakeInfoShown = false;
let wakePending = false;
const wakeWanted = () => !!recorder || !!exporting;

async function acquireWakeLock() {
  if ((wakeLock && !wakeLock.released) || wakePending) return;
  if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
    if (!wakeInfoShown) { wakeInfoShown = true; console.info('Screen wake lock is not supported here'); }
    return;
  }
  wakePending = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!wakeWanted()) { try { const p = lock.release(); if (p && p.catch) p.catch(() => {}); } catch (_) { /* ignore */ } return; } // finished while asking
    wakeLock = lock;
    if (lock.addEventListener) lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
  } catch (e) { console.info('Screen wake lock was not granted', (e && e.name) || e); }
  finally { wakePending = false; }
}

function releaseWakeLock() {
  const lock = wakeLock; wakeLock = null;
  if (!lock) return;
  try { const p = lock.release(); if (p && p.catch) p.catch(() => {}); } catch (_) { /* ignore */ }
}

/** Hold the lock exactly while something is being recorded or exported. */
function syncWakeLock() {
  if (wakeWanted() && document.visibilityState === 'visible') acquireWakeLock(); else if (!wakeWanted()) releaseWakeLock();
}

// ---------- Leaving the app ----------
// iOS suspends a web app (and kills the camera) the moment it is backgrounded. Everything that can be rescued is rescued
// on the way out, synchronously where it matters, and presented when the app comes back.
const MIN_CLIP_S = 0.5;       // a clip shorter than this is not worth keeping
let interrupted = null;       // a recording cut off by leaving the app: {r, dur, cap, settled}
let exportInterrupted = false; // the library-video export of the current edit session was cut off

function onBackground() {
  if (recorder) interruptRecording();
  if (exporting) interruptExport();
  syncWakeLock();
}

/** Stop the camera recording NOW and keep what was filmed (the chunks collected so far, plus the final one if it arrives). */
function interruptRecording() {
  const r = recorder; recorder = null;
  const dur = r.elapsed;
  resetRecordingUi();
  r.halt();     // requestData() + stop(), synchronously
  stopMic();    // the microphone is released while away
  const it = interrupted = { r, dur, cap: null, settled: false, stopped: null };
  it.stopped = new Promise((res) => r.onStopped(() => { settleInterrupted(it, true); res(); }));
  settleInterrupted(it, false); // whatever the timeslice chunks hold is kept right away (and persisted)
}

/** Turn the interrupted recording into a capture; `final` = nothing more will arrive (it stopped, or the app is back). */
function settleInterrupted(it, final) {
  if (it.settled) return;
  if (final) { it.settled = true; it.r.freeze(); }
  const out = it.r.blobNow();
  if (it.dur < MIN_CLIP_S || !out.blob.size) return; // nothing worth keeping (yet)
  if (!it.cap) it.cap = addCapture(out.blob, 'video', out.ext);
  else if (out.blob.size > it.cap.file.size) replaceCaptureFile(it.cap, out.blob); // the last chunk arrived after the first save
}

async function finishInterrupted(it) {
  if (it.cap && captures.includes(it.cap)) {
    openReview(it.cap);
    toast("Recording stopped when you left the app — here's what was filmed.", 5000);
  } else {
    toast('Recording stopped when you left the app.', 4000);
  }
  if (state.capture === 'video' && !micStream) { // the microphone was released: get it back for the next clip
    try { micStream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { console.warn('Microphone is unavailable after returning', e); }
  }
}

/** Cancel the library-video export NOW: stop the recorder, pause the clip, release the audio, throw the partial output away. */
function interruptExport() {
  const job = exporting;
  if (!job || job.interrupted) return;
  job.interrupted = true; job.cancel = true;
  if (job.abortNow) job.abortNow();
}

/** "Export stopped" card on the edit screen: shown when the app is visible again and the export was cut off. */
function updateExportBanner() {
  const show = exportInterrupted && editKind === 'video' && !exporting && mode() === 'edit' && document.visibilityState === 'visible';
  $('export-banner').hidden = !show;
  $('edit-note').hidden = editKind !== 'video' || show;
}

let foregrounding = false;
async function onForeground() {
  if (document.visibilityState !== 'visible' || foregrounding) return;
  foregrounding = true;
  try {
    syncWakeLock();
    const it = interrupted;
    if (it) {
      // The recorder normally reports "stop" within a moment (that delivers the last chunk). If it does not, use what has arrived.
      if (!it.settled) await Promise.race([it.stopped, new Promise((res) => setTimeout(res, 400))]);
      settleInterrupted(it, true); interrupted = null;
    }
    if (mode() === 'camera') {
      const track = stream && stream.getVideoTracks()[0];
      if (!track || track.readyState === 'ended') await startCamera();
      else camVideo.play().catch(() => {});
    }
    if (it) await finishInterrupted(it);
    updateExportBanner();
  } finally { foregrounding = false; }
}

document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') onBackground(); else onForeground(); });
window.addEventListener('pagehide', onBackground);
document.addEventListener('freeze', onBackground);
window.addEventListener('pageshow', onForeground);
document.addEventListener('resume', onForeground);

// ---------- Capture mode (photo / video) ----------
async function setCapture(kind) {
  if (recorder || state.capture === kind) return;
  state.capture = kind;
  appEl.dataset.capture = kind;
  $('seg-photo').setAttribute('aria-checked', String(kind === 'photo'));
  $('seg-video').setAttribute('aria-checked', String(kind === 'video'));
  $('btn-shutter').setAttribute('aria-label', kind === 'photo' ? 'Take photo' : 'Start recording');
  if (renderer) renderer.setMaxLongSide(kind === 'video' ? VIDEO_MAX : PREVIEW_MAX);
  // The Photo profile may have opened a stream much bigger than Video mode wants (and the other way round):
  // reopen the camera with the right constraints. Skipped when both profiles get the same size anyway.
  if (mode() === 'camera' && stream && streamProfile !== kind && photoLong > PREVIEW_MAX) await startCamera();
  if (kind === 'video') {
    if (!recordingSupported(canvas)) { toast('Video recording is not supported on this browser.'); return; }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (_) {
      micStream = null;
      toast('Microphone unavailable. Videos will have no sound.');
    }
  } else {
    stopMic();
  }
}
function stopMic() {
  if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
}

// ---------- Captures (tray; kept in IndexedDB so unsaved ones survive the app being closed) ----------
// A capture: {id, kind, file, url, thumb, hq, createdAt, saved}. `saved` = the share sheet was used successfully.
// Persistence (store.js) is a copy: every write is async and best effort, memory stays the source of truth in a session.
const captures = [];
const MAX_CAPTURES = 10;
const HQ_KEEP = 3;      // only this many of the most recent photos keep their max-quality data (a 12 MP PNG is ~25 MB)
let reviewing = null;
const store = new CaptureStore();

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function snapshotThumb() {
  const c = document.createElement('canvas');
  const k = 160 / Math.max(canvas.width, canvas.height);
  c.width = Math.max(1, Math.round(canvas.width * k)); c.height = Math.max(1, Math.round(canvas.height * k));
  c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.6);
}

/**
 * @param {Blob} blob the standard file (JPEG / video)
 * @param {object|null} hq max-quality state from makeHq() for photos; null = no max quality for this capture
 */
function addCapture(blob, kind, ext, hq = null) {
  const file = new File([blob], `PopMask_${stamp()}.${ext}`, { type: blob.type });
  const cap = { id: Date.now() + Math.random(), kind, file, url: URL.createObjectURL(file), thumb: snapshotThumb(), hq: kind === 'photo' ? hq : null, createdAt: Date.now(), saved: false };
  if (cap.hq) cap.hq.name = file.name.replace(/\.[^.]+$/, '_max.png');
  captures.unshift(cap);
  while (captures.length > MAX_CAPTURES) dropCapture(captures.pop());
  enforceHqRetention();
  updateThumb();
  persistCapture(cap);
  return cap;
}

/** @param {boolean} forget also delete it from IndexedDB (false when the store already removed it) */
function dropCapture(cap, forget = true) {
  URL.revokeObjectURL(cap.url);
  releaseHq(cap);
  if (forget) store.remove(cap.id);
}

/** A recording that grew after its first save (the last chunk arrived): swap the file and store it again. */
function replaceCaptureFile(cap, blob) {
  URL.revokeObjectURL(cap.url);
  cap.file = new File([blob], cap.file.name, { type: blob.type });
  cap.url = URL.createObjectURL(cap.file);
  persistCapture(cap);
}

function persistCapture(cap) {
  store.put({ id: cap.id, kind: cap.kind, ext: cap.file.name.split('.').pop(), mime: cap.file.type, name: cap.file.name, createdAt: cap.createdAt,
    blob: cap.file, thumb: cap.thumb, saved: cap.saved }).then(onPruned);
}

/** The store threw some captures out (size cap / age): the tray follows, except for the one on screen. */
function onPruned(res) {
  if (!res || !res.del) return;
  let changed = false;
  for (const id of res.del) {
    const i = captures.findIndex((c) => c.id === id);
    if (i < 0 || captures[i] === reviewing) continue;
    dropCapture(captures.splice(i, 1)[0], false); changed = true;
  }
  if (changed) updateThumb();
}

/** The share sheet reported success: the capture counts as saved (iOS cannot say whether Save Image was picked). */
function markSaved(cap) {
  if (cap.saved) return;
  cap.saved = true;
  store.markSaved(cap.id);
  updateThumb();
}

function capFromRecord(r) {
  const file = new File([r.blob], r.name || `PopMask_${stamp()}.${r.ext || 'jpg'}`, { type: r.mime || r.blob.type });
  let hq = null;
  if (r.kind === 'photo') {
    hq = { state: 'gone', canvas: null, blob: null, file: null, url: null, name: '', w: 0, h: 0, cancelled: false };
    if (r.hq instanceof Blob) {
      const name = r.hqName || file.name.replace(/\.[^.]+$/, '_max.png');
      hq = { state: 'ready', canvas: null, blob: r.hq, file: new File([r.hq], name, { type: 'image/png' }), url: null, name, w: r.hqW || 0, h: r.hqH || 0, cancelled: false };
    }
  }
  return { id: r.id, kind: r.kind, file, url: URL.createObjectURL(file), thumb: typeof r.thumb === 'string' ? r.thumb : '', hq, createdAt: r.createdAt, saved: !!r.saved };
}

/** A thumbnail for a restored capture that has none stored: decoded from its blob, off the critical path. */
async function ensureThumb(cap) {
  if (cap.thumb) return;
  const c = document.createElement('canvas');
  try {
    let w, h, src, done = () => {};
    if (cap.kind === 'photo') {
      const b = await createImageBitmap(cap.file); src = b; w = b.width; h = b.height; done = () => b.close();
    } else {
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = cap.url;
      await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error('video decode error')); setTimeout(() => rej(new Error('timed out')), 4000); });
      src = v; w = v.videoWidth; h = v.videoHeight; done = () => { v.removeAttribute('src'); v.load(); };
    }
    const k = 160 / Math.max(w, h);
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
    done();
    cap.thumb = c.toDataURL('image/jpeg', 0.6);
  } catch (e) {
    console.warn('Could not make a thumbnail for a saved capture', e);
    c.width = c.height = 8; const g = c.getContext('2d'); g.fillStyle = '#2a2a30'; g.fillRect(0, 0, 8, 8);
    cap.thumb = c.toDataURL('image/png');
  }
  updateThumb();
}

let reminderCount = 0, reminderKinds = '', reminded = false;
/** Once per app launch, the first time the camera is up: say how many captures from last time were never saved. */
function maybeRemind() {
  if (reminded || !reminderCount || mode() !== 'camera') return;
  reminded = true;
  const n = reminderCount;
  const what = reminderKinds === 'photo' ? (n === 1 ? 'photo' : 'photos') : reminderKinds === 'video' ? (n === 1 ? 'video' : 'videos') : 'photos and videos';
  toast(`You have ${n} unsaved ${what} \u2014 tap the thumbnail to save ${n === 1 ? 'it' : 'them'}.`, 6000);
}

/** Load what an earlier launch left behind into the tray. */
async function restoreCaptures() {
  const recs = await store.loadAll();
  const fresh = [];
  for (const r of recs) if (!captures.some((c) => c.id === r.id)) fresh.push(capFromRecord(r));
  if (fresh.length) {
    captures.push(...fresh);
    captures.sort((a, b) => b.createdAt - a.createdAt);
    while (captures.length > MAX_CAPTURES) dropCapture(captures.pop());
    enforceHqRetention();
  }
  const unsaved = fresh.filter((c) => !c.saved && captures.includes(c));
  reminderCount = unsaved.length;
  reminderKinds = unsaved.every((c) => c.kind === unsaved[0].kind) && unsaved.length ? unsaved[0].kind : 'mixed';
  updateThumb();
  fresh.forEach((c) => { if (captures.includes(c)) ensureThumb(c); });
  maybeRemind();
}

// ---------- Max quality (full-size lossless PNG) ----------
// cap.hq = { state, canvas, blob, file, url, name, w, h, cancelled }
//   state: 'preparing' (full-size render exists, PNG not encoded yet) | 'ready' (file can be shared)
//        | 'failed' (encode failed) | 'unavailable' (no full-size render was possible) | 'gone' (released)
// The full-size canvas is kept only until the PNG is encoded; the PNG blob only for the HQ_KEEP newest photos.

/** Render the current frame at full source size, or return null (and warn) so the caller falls back to the preview size. */
function renderFullOrNull() {
  try { return renderer.renderFull(); }
  catch (e) { console.warn('Full-resolution render failed, using the preview size instead', e); return null; }
}

function makeHq(full) {
  if (!full) return { state: 'unavailable', canvas: null, blob: null, file: null, url: null, name: '', w: 0, h: 0, cancelled: false };
  return { state: 'preparing', canvas: full, blob: null, file: null, url: null, name: '', w: full.width, h: full.height, cancelled: false };
}

/** Cancel any encode and drop every reference (canvas, PNG blob, object URL). */
function releaseHq(cap) {
  const hq = cap && cap.hq;
  if (!hq || hq.state === 'gone') return;
  hq.cancelled = true;
  clearTimeout(hq.timer);
  if (hq.canvas) { releaseRender(hq.canvas); hq.canvas = null; }
  if (hq.url) { URL.revokeObjectURL(hq.url); hq.url = null; }
  hq.blob = null; hq.file = null;
  if (hq.state === 'preparing' || hq.state === 'ready') hq.state = 'gone';
  if (reviewing === cap) updateHqUi();
}

function enforceHqRetention() {
  let photos = 0;
  for (const c of captures) {
    if (c.kind !== 'photo' || !c.hq) continue;
    if (++photos > HQ_KEEP && c.hq.state !== 'gone') { releaseHq(c); store.clearHq(c.id); }
  }
}

function canvasToBlob(cv, type, q) {
  return new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image'))), type, q));
}

/** Encode the PNG in the background once the review sheet is up (yield to the UI first, the encode can take a second or two). */
function scheduleHqEncode(cap) {
  const hq = cap.hq;
  if (!hq || hq.state !== 'preparing' || hq.scheduled) return;
  hq.scheduled = true;
  requestAnimationFrame(() => {
    if (hq.cancelled) return;
    hq.timer = setTimeout(() => encodeHq(cap), 30);
  });
}

async function encodeHq(cap) {
  const hq = cap.hq;
  if (!hq || hq.cancelled || hq.state !== 'preparing') return;
  try {
    if (!hq.canvas || renderLost(hq.canvas)) throw new Error('the full-size picture was lost');
    const blob = await canvasToBlob(hq.canvas, 'image/png');
    if (hq.cancelled) return; // discarded (or aged out) while encoding: nothing to enable
    hq.blob = blob;
    hq.file = new File([blob], hq.name, { type: 'image/png' });
    hq.state = 'ready';
    if (captures.includes(cap)) store.setHq(cap.id, blob, hq.w, hq.h, hq.name).then(onPruned); // the PNG is kept too (3 newest photos)
  } catch (e) {
    if (hq.cancelled) return;
    console.warn('Max quality PNG could not be prepared', e);
    hq.state = 'failed';
  } finally {
    if (hq.canvas) { releaseRender(hq.canvas); hq.canvas = null; } // the pixels now live in the PNG
  }
  if (reviewing === cap) updateHqUi();
}

const mpText = (hq) => (hq.w * hq.h / 1e6).toFixed(1);
const mbText = (bytes) => (bytes / 1e6).toFixed(1);

function setHqCaption(main, lead = '') {
  const c = $('hq-caption');
  c.textContent = '';
  if (lead) { const l = document.createElement('span'); l.className = 'cap-long'; l.textContent = lead; c.appendChild(l); }
  c.appendChild(document.createTextNode(main));
}

/** Show the Save max quality button and its caption for the capture being reviewed. */
function updateHqUi() {
  const cap = reviewing, hq = cap && cap.kind === 'photo' ? cap.hq : null;
  $('hq-wrap').hidden = !hq;
  if (!hq) return;
  const btn = $('btn-save-hq');
  const lead = 'Full-size lossless ';
  const busy = hq.state === 'preparing';
  btn.disabled = hq.state !== 'ready';
  btn.classList.toggle('busy', busy);
  $('hq-spin').hidden = !busy;
  $('hq-label').textContent = busy ? 'Preparing max quality…' : 'Save max quality';
  if (busy) setHqCaption(`PNG · ${mpText(hq)} MP · preparing…`, lead);
  else if (hq.state === 'ready') setHqCaption(`PNG · ${mpText(hq)} MP · ${mbText(hq.blob.size)} MB`, lead);
  else if (hq.state === 'gone') setHqCaption('Max quality no longer available');
  else setHqCaption('Max quality unavailable for this photo');
}

function updateThumb() {
  const has = captures.length > 0;
  $('btn-thumb').hidden = !has;
  $('thumb-spacer').hidden = has;
  if (has) { const t = captures[0].thumb; if (t) $('thumb-img').src = t; else $('thumb-img').removeAttribute('src'); }
  const unsaved = captures.filter((c) => !c.saved).length; // a dot on the thumbnail: something here is not in Photos yet
  $('thumb-dot').hidden = !unsaved;
  $('btn-thumb').setAttribute('aria-label', unsaved ? `Recent captures, ${unsaved} not saved yet` : 'Recent captures');
}

function toBlob(type, q, cv = canvas) { return canvasToBlob(cv, type, q); }

/** Does a captured photo need the sharp still mask? Body modes do, and so does the background blur. */
const needSharpMask = () => (peopleKind() === 'body' && peopleReady()) || (state.blur && people.status === 'ready');

/**
 * Re-run the sharp still segmentation on the frame being captured and render that frame with it (as the People
 * mask in Body modes, and as the person mask of the background blur). Returns a function that puts the live camera
 * back, or null to capture with the live mask.
 */
async function useSharpMaskForCapture() {
  const vw = camVideo.videoWidth, vh = camVideo.videoHeight;
  if (!vw || !vh) return null;
  const frame = document.createElement('canvas');
  frame.width = vw; frame.height = vh;
  frame.getContext('2d').drawImage(camVideo, 0, 0);
  const done = processingNote();
  let res;
  try {
    res = await people.segmentStill(frame, vw, vh);
  } catch (e) {
    console.warn('Sharp mask failed, saving with the live mask', e);
    return null;
  } finally { done(); }
  renderer.setSource(frame, { live: false });
  if (peopleKind() === 'body') renderer.setMask(res.canvas);
  if (state.blur) renderer.setBlurMask(res.max >= 0.2 ? res.canvas : null);
  renderer.render();
  return () => { renderer.setSource(camVideo, { live: true }); rebuildMask(); };
}

async function takePhoto() {
  if (!renderer) return;
  captureBusy = true; applyBypass();            // a photo is always taken WITH the effect, even while a finger holds the original
  try {
    if (!renderer.render()) { toast('Camera is not ready yet.'); return; }
    let restore = null, full = null;
    try {
      if (needSharpMask()) restore = await useSharpMaskForCapture();
      // Full source resolution, same shader / colors / mask. The JPEG is encoded from it too (better than the capped preview).
      full = renderFullOrNull();
      if (!full) renderer.render(); // the preview-size fallback must show the effect too
      const pending = toBlob('image/jpeg', 0.92, full || canvas); // snapshots the pixels right now
      if (restore) { restore(); restore = null; }
      const cap = addCapture(await pending, 'photo', 'jpg', makeHq(full));
      full = null; // now owned by cap.hq
      openReview(cap);
    } catch (e) {
      if (restore) restore();
      if (full) releaseRender(full);
      toast('Could not save the photo: ' + e.message);
    }
  } finally { captureBusy = false; applyBypass(); }
}

async function toggleRecording() {
  if (recorder) return stopRecording();
  if (!recordingSupported(canvas)) { toast('Video recording is not supported on this browser.'); return; }
  try {
    renderer.render();
    recorder = new CanvasRecorder(canvas, micStream ? micStream.getAudioTracks() : []);
    recorder.start(1000); // a chunk every second: if iOS freezes the page, everything up to the last second is already collected
  } catch (e) {
    recorder = null; toast('Could not start recording: ' + e.message); return;
  }
  syncWakeLock();
  applyBypass(); // the recorder films the canvas: the original must never be shown while recording
  $('btn-shutter').classList.add('recording');
  $('btn-shutter').setAttribute('aria-label', 'Stop recording');
  for (const id of ['btn-flip', 'btn-library', 'seg-photo', 'seg-video']) $(id).disabled = true;
  const t = $('rec-timer'); t.hidden = false;
  const tick = () => {
    const s = Math.floor(recorder ? recorder.elapsed : 0);
    t.lastElementChild.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  tick(); recTimer = setInterval(tick, 250);
}

/** Shutter, timer and the buttons a recording locks go back to normal (the recorder is already null). */
function resetRecordingUi() {
  applyBypass();
  syncWakeLock();
  clearInterval(recTimer);
  $('rec-timer').hidden = true;
  $('btn-shutter').classList.remove('recording');
  $('btn-shutter').setAttribute('aria-label', 'Start recording');
  for (const id of ['btn-flip', 'btn-library', 'seg-photo', 'seg-video']) $(id).disabled = false;
}

async function stopRecording() {
  const r = recorder; recorder = null;
  resetRecordingUi();
  try {
    const { blob, ext } = await r.stop();
    if (!blob.size) throw new Error('The recording was empty');
    openReview(addCapture(blob, 'video', ext));
  } catch (e) { toast('Recording failed: ' + (e.message || e)); }
}

// ---------- Review sheet ----------
function openSheet(id) { $(id).hidden = false; }
function closeSheet(el) { el.hidden = true; if (el.id === 'sheet-review') clearReviewMedia(); }

function clearReviewMedia() {
  const m = $('review-media');
  m.querySelectorAll('video').forEach((v) => { v.pause(); v.removeAttribute('src'); v.load(); });
  m.textContent = '';
  reviewing = null;
}

function openReview(cap) {
  reviewing = cap;
  const m = $('review-media');
  m.textContent = '';
  let el;
  if (cap.kind === 'photo') { el = document.createElement('img'); el.alt = 'Captured photo'; el.src = cap.url; }
  else {
    el = document.createElement('video');
    el.src = cap.url; el.controls = true; el.playsInline = true; el.setAttribute('playsinline', ''); el.muted = false; el.loop = true;
  }
  m.appendChild(el);
  $('review-fallback').hidden = true;
  $('review-help').textContent = cap.kind !== 'photo' ? 'Tap Save to Photos, then choose Save Video.'
    : cap.hq ? 'Save to Photos = standard JPEG. Max quality = full-size lossless PNG (larger file). Then choose Save Image.'
    : 'Tap Save to Photos, then choose Save Image.';
  $('btn-save').querySelector('span').textContent = 'Save to Photos';
  updateHqUi();
  openSheet('sheet-review');
  scheduleHqEncode(cap);
}

/** @param {File} file the file being saved (JPEG or max-quality PNG); getUrl returns its object URL */
function showFallback(cap, why, file = cap.file, getUrl = () => cap.url) {
  const url = getUrl();
  const img = $('review-media').querySelector('img');
  if (img && cap.kind === 'photo') img.src = url; // press-and-hold saves the file that was asked for
  $('review-fallback').hidden = false;
  $('review-fallback-text').textContent = (why ? why + ' ' : '') + (cap.kind === 'photo'
    ? 'Press and hold the photo above, then tap Save to Photos. Or use the download link.'
    : 'Use the download link, then find the video in Files.');
  const a = $('review-download');
  a.href = url; a.download = file.name;
}

/**
 * IMPORTANT: no await/async before navigator.share(). iOS only allows share()
 * during a fresh user gesture, so the File is prepared in advance and share()
 * is called synchronously from the click event.
 */
function shareFile(cap, file, getUrl) {
  const data = { files: [file] };
  let ok = false;
  try { ok = typeof navigator.share === 'function' && (typeof navigator.canShare !== 'function' || navigator.canShare(data)); } catch (_) { ok = false; }
  if (!ok) { showFallback(cap, 'Saving straight to Photos is not available here.', file, getUrl); return; }
  let p;
  try { p = navigator.share(data); } catch (e) { showFallback(cap, 'The share sheet could not open.', file, getUrl); return; }
  Promise.resolve(p).then(() => markSaved(cap), (e) => {
    if (e && e.name === 'AbortError') return; // user closed the share sheet: not an error
    showFallback(cap, 'The share sheet could not open.', file, getUrl);
  });
}

function onSave() {
  const cap = reviewing;
  if (cap) shareFile(cap, cap.file, () => cap.url);
}

function onSaveHq() {
  const cap = reviewing, hq = cap && cap.hq;
  if (!hq || hq.state !== 'ready' || !hq.file) return;
  shareFile(cap, hq.file, () => hq.url || (hq.url = URL.createObjectURL(hq.file)));
}

function discardReview() {
  const cap = reviewing;
  if (!cap) return;
  const i = captures.indexOf(cap);
  if (i >= 0) captures.splice(i, 1);
  dropCapture(cap); // also cancels a PNG encode in progress and frees the full-size picture
  closeSheet($('sheet-review'));
  updateThumb();
}

function openTray() {
  const grid = $('tray-grid');
  grid.textContent = '';
  captures.forEach((c) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'tray-item';
    b.setAttribute('aria-label', (c.kind === 'photo' ? 'Photo ' : 'Video ') + c.file.name + (c.saved ? '' : ', not saved yet'));
    b.innerHTML = '<img alt=""><span class="badge"></span>' + (c.saved ? '' : '<i class="badge-dot" aria-hidden="true"></i>');
    if (c.thumb) b.querySelector('img').src = c.thumb;
    b.querySelector('.badge').textContent = c.kind === 'photo' ? 'Photo' : 'Video';
    b.addEventListener('click', () => { closeSheet($('sheet-tray')); openReview(c); });
    grid.appendChild(b);
  });
  $('tray-note').hidden = !captures.some((c) => !c.saved);
  openSheet('sheet-tray');
}

// ---------- Edit mode (library) ----------
function releaseEdit() {
  stopLoop();
  if (editVideo) { editVideo.pause(); editVideo.removeAttribute('src'); editVideo.load(); editVideo.remove(); editVideo = null; }
  if (editUrl) { URL.revokeObjectURL(editUrl); editUrl = null; }
  stillCanvas = null; stillFaces = null; stillBody = null; editKind = null;
  exportInterrupted = false; $('export-banner').hidden = true; // a new edit session starts clean
}

async function decodeImage(file) {
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch (_) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image(); img.src = url; await img.decode();
      return img; // browsers apply EXIF orientation to <img> by default
    } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
  }
}

async function loadFile(file) {
  if (!file || !renderer) return;
  stopCamera(); stopMic(); releaseEdit();
  const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|m4v|webm)$/i.test(file.name);
  try {
    if (isVideo) await loadEditVideo(file); else await loadEditImage(file);
  } catch (e) {
    console.warn('load failed', e);
    toast('That file could not be opened.');
    releaseEdit();
    await backToCamera();
    return;
  }
  setMode('edit');
  $('start-error').hidden = true;
  $('btn-export').textContent = isVideo ? 'Export video' : 'Save photo';
  updateExportBanner();
  $('progress').hidden = true;
  tracker.reset(); people.reset();
  rebuildMask();
  applyParams();
  showHintOnce();
  // A saved People mode / background blur whose model has not loaded yet loads now (and, for a photo, then runs its still detection).
  let pending = false;
  if (peopleKind() && detectorFor(peopleKind()).status === 'idle') { resumePeople(); pending = true; }
  if (state.blur && people.status === 'idle') { resumeBlur(); pending = true; }
  if (!pending && !isVideo) { const t = peopleToken; await computeStill(t); rebuildMask(); applyParams(); }
}

async function loadEditImage(file) {
  const src = await decodeImage(file);
  const sw = src.width || src.naturalWidth, sh = src.height || src.naturalHeight;
  const k = Math.min(1, 4096 / Math.max(sw, sh)); // GPU texture size cap
  stillCanvas = document.createElement('canvas');
  stillCanvas.width = Math.max(1, Math.round(sw * k)); stillCanvas.height = Math.max(1, Math.round(sh * k));
  stillCanvas.getContext('2d').drawImage(src, 0, 0, stillCanvas.width, stillCanvas.height);
  if (src.close) src.close();
  editKind = 'image';
  renderer.setMaxLongSide(0);
  renderer.setSource(stillCanvas, { live: false });
}

async function loadEditVideo(file) {
  editUrl = URL.createObjectURL(file);
  editVideo = document.createElement('video');
  editVideo.playsInline = true; editVideo.setAttribute('playsinline', ''); editVideo.muted = true; editVideo.loop = true;
  editVideo.style.cssText = camVideo.style.cssText;
  document.body.appendChild(editVideo);
  editVideo.src = editUrl;
  await new Promise((res, rej) => {
    editVideo.onloadeddata = res;
    editVideo.onerror = () => rej(new Error('video decode error'));
  });
  try { await editVideo.play(); } catch (_) { /* needs gesture on some browsers; first frame still renders */ }
  editKind = 'video';
  renderer.setMaxLongSide(1920);
  renderer.setSource(editVideo, { live: true });
  startLoop(editVideo);
}

async function backToCamera() {
  if (exporting) exporting.cancel = true;
  releaseEdit();
  const ok = await startCamera();
  if (!ok) setMode('start');
}

async function saveEdited() {
  if (editKind === 'image') {
    captureBusy = true; applyBypass(); // saved with the effect even while a finger holds the original
    try {
      renderer.render();
      const full = renderFullOrNull(); // the edited picture at its loaded size (<= 4096 px)
      try { openReview(addCapture(await toBlob('image/jpeg', 0.92, full || canvas), 'photo', 'jpg', makeHq(full))); }
      catch (e) { if (full) releaseRender(full); toast('Could not save the photo: ' + e.message); }
    } finally { captureBusy = false; applyBypass(); }
  } else if (editKind === 'video') {
    if (exporting) { exporting.cancel = true; return; }
    exportVideo();
  }
}

let exportVid = null;
/** Real-time export: replay the clip once through the pipeline while recording the canvas. */
function exportVideo() {
  if (!recordingSupported(canvas)) { toast('Video export is not supported on this browser.'); return; }
  const job = { cancel: false, interrupted: false, abortNow: null, wake: null };
  exporting = job;
  exportInterrupted = false; updateExportBanner();
  syncWakeLock(); // the export (and its progress screen) keeps the screen awake
  applyBypass(); // an export films the canvas: never the original
  const preview = editVideo;
  preview.pause();

  // Everything that needs the user gesture (play, AudioContext) happens synchronously here.
  const ev = document.createElement('video');
  ev.playsInline = true; ev.setAttribute('playsinline', ''); ev.preload = 'auto'; ev.loop = false;
  ev.style.cssText = camVideo.style.cssText;
  document.body.appendChild(ev);
  ev.src = editUrl;
  const tap = tapElementAudio(ev);
  const playP = ev.play();
  exportVid = ev;
  let rec = null;
  // Leaving the app: everything is stopped synchronously (iOS may freeze the page a moment later); the partial output is dropped.
  job.abortNow = () => {
    try { ev.pause(); } catch (_) { /* ignore */ }
    if (rec) rec.halt();
    if (tap) tap.close();
    if (job.wake) job.wake();
  };

  $('btn-export').textContent = 'Cancel export';
  $('progress').hidden = false; $('progress').firstElementChild.style.width = '0%';
  for (const id of ['btn-back', 'btn-pick-other']) $(id).disabled = true;

  (async () => {
    try {
      await playP;
      await new Promise((res) => { if (ev.readyState >= 2 && ev.videoWidth) res(); else ev.onloadeddata = res; });
      if (job.cancel) return;
      renderer.setSource(ev, { live: true });
      startLoop(ev);
      tracker.reset(); people.reset();
      ev.currentTime = 0;
      rec = new CanvasRecorder(canvas, tap && tap.track ? [tap.track] : []);
      rec.start();
      await new Promise((res) => {
        job.wake = res;
        ev.onended = res;
        const poll = setInterval(() => { if (job.cancel) { clearInterval(poll); res(); } }, 200);
        ev.addEventListener('ended', () => clearInterval(poll));
        if (job.cancel) res();
      });
      ev.pause();
      if (job.cancel) { rec.halt(); rec = null; return; } // cancelled or interrupted: a partial export is useless
      const out = await rec.stop();
      rec = null;
      if (!job.cancel) {
        if (!out.blob.size) throw new Error('empty recording');
        openReview(addCapture(out.blob, 'video', out.ext));
      }
    } catch (e) {
      console.warn('export failed', e);
      if (!job.cancel) toast('Export failed: ' + (e.message || e));
      if (rec) { try { rec.halt(); } catch (_) { /* ignore */ } }
    } finally {
      if (tap) tap.close();
      ev.pause(); ev.removeAttribute('src'); ev.load(); ev.remove();
      exportVid = null; exporting = null;
      syncWakeLock();
      applyBypass();
      if (editVideo === preview) { // still in edit mode
        renderer.setSource(preview, { live: true });
        startLoop(preview);
        preview.play().catch(() => {});
      }
      if (job.interrupted && editVideo === preview) exportInterrupted = true; // offered again when the app is back
      updateExportBanner();
      $('btn-export').textContent = 'Export video';
      $('progress').hidden = true;
      for (const id of ['btn-back', 'btn-pick-other']) $(id).disabled = false;
    }
  })();
}

// ---------- Adjust sheet (tone, background blur, recolor) ----------
const rgbCss = (c) => `rgb(${c.map((v) => Math.round(v * 255)).join(',')})`;

function buildToneList() {
  const box = $('tone-list');
  box.textContent = '';
  TONES.forEach((t, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'tone'; b.dataset.tone = t.id;
    b.setAttribute('role', 'radio'); b.setAttribute('aria-label', t.name);
    b.innerHTML = '<span class="tone-sw"></span><span class="tone-label"></span>';
    b.querySelector('.tone-label').textContent = t.label;
    // The swatch is a black-to-white ramp drawn through the same tone formula the shader uses.
    const stops = [0, 0.2, 0.4, 0.6, 0.8, 1].map((g) => `${rgbCss(toneRgb(i, g))} ${Math.round(g * 100)}%`);
    b.querySelector('.tone-sw').style.background = `linear-gradient(135deg, ${stops.join(', ')})`;
    b.addEventListener('click', () => { state.tone = t.id; save(); updateAdjustUI(); applyParams(); });
    box.appendChild(b);
  });
}

function renderRecolorList() {
  const box = $('recolor-list');
  box.textContent = '';
  if (!state.selected.length) {
    const p = document.createElement('p'); p.className = 'sec-empty'; p.textContent = 'Pick a color first, then you can show it as another color.';
    box.appendChild(p);
    return;
  }
  for (const id of state.selected) {
    const info = chipInfo(id); if (!info) continue;
    const as = state.recolor[id];
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'row recolor-row'; b.dataset.recolor = id;
    b.setAttribute('aria-label', `${info.label}: ${as ? 'shown as ' + nameOfHex(as) : 'kept as is'}. Change`);
    b.innerHTML = '<span class="dotc from"></span><span class="row-text"><b></b><small></small></span><span class="dotc to"></span><svg class="chev"><use href="#i-chevron"/></svg>';
    b.querySelector('.from').style.background = info.hex;
    b.querySelector('b').textContent = info.label;
    b.querySelector('small').textContent = as ? 'Shown as ' + nameOfHex(as) : 'Kept as is';
    const to = b.querySelector('.to');
    if (as) to.style.background = as; else to.classList.add('same');
    b.addEventListener('click', () => openColorSheet(id));
    box.appendChild(b);
  }
}

/** Refresh everything in the Adjust sheet that mirrors state (tone ring, blur switch, recolor rows) and the blur badge. */
function updateAdjustUI() {
  document.querySelectorAll('#tone-list [data-tone]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.tone === state.tone)));
  const sw = $('sw-blur');
  sw.setAttribute('aria-checked', String(state.blur));
  $('blur-state').textContent = state.blur ? 'On' : 'Off';
  $('rng-blur').disabled = !state.blur;
  $('rng-blur').closest('.slider').classList.toggle('off', !state.blur);
  $('blur-badge').hidden = !state.blur;
  $('btn-settings').setAttribute('aria-label', state.blur ? 'Adjust colors. Background blur is on' : 'Adjust colors');
  renderRecolorList();
}

// ---------- Color sheet ("Show as") ----------
let colorSheetId = null;

function buildColorGrid() {
  const grid = $('color-grid');
  grid.textContent = '';
  PRESETS.forEach((p) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'swatch-cell'; b.setAttribute('role', 'radio'); b.dataset.hex = p.hex;
    b.setAttribute('aria-label', p.label);
    b.innerHTML = '<span class="sw"></span><span class="sw-label"></span>';
    b.querySelector('.sw').style.background = p.hex;
    b.querySelector('.sw-label').textContent = p.label;
    b.addEventListener('click', () => { if (pressGuard) return; setRecolor(colorSheetId, p.hex); closeSheet($('sheet-color')); });
    grid.appendChild(b);
  });
  // "Custom…": a transparent <input type=color> over the cell opens the native picker.
  const c = document.createElement('div');
  c.className = 'swatch-cell custom'; c.setAttribute('role', 'radio'); c.id = 'color-custom';
  c.innerHTML = '<span class="sw"><svg><use href="#i-plus"/></svg></span><span class="sw-label">Custom…</span><input type="color" id="recolor-input" aria-label="Pick any color to show it as">';
  const input = c.querySelector('input');
  input.addEventListener('input', () => { if (colorSheetId) { setRecolor(colorSheetId, input.value); } });
  input.addEventListener('change', () => { if (colorSheetId) { setRecolor(colorSheetId, input.value); } closeSheet($('sheet-color')); });
  grid.appendChild(c);
}

function updateColorSheet() {
  const id = colorSheetId, as = id && state.recolor[id];
  $('color-keep').setAttribute('aria-checked', String(!as));
  let isPreset = false;
  $('color-grid').querySelectorAll('[data-hex]').forEach((b) => {
    const on = !!as && b.dataset.hex === as; if (on) isPreset = true;
    b.setAttribute('aria-checked', String(on));
  });
  const custom = $('color-custom');
  const customOn = !!as && !isPreset;
  custom.setAttribute('aria-checked', String(customOn));
  const sw = custom.querySelector('.sw');
  sw.style.background = customOn ? as : '';
  sw.classList.toggle('filled', customOn);
  if (customOn) $('recolor-input').value = as;
}

function openColorSheet(id) {
  const info = chipInfo(id);
  if (!info) return;
  colorSheetId = id;
  $('color-title').textContent = info.label;
  $('color-orig').style.background = info.hex;
  $('btn-remove-color').hidden = !(id === 'custom' || isSampledId(id));
  updateColorSheet();
  openSheet('sheet-color');
}

/** Show chip `id` as `hex` (null = keep as is). */
function setRecolor(id, hex) {
  if (!id || !chipInfo(id)) return;
  if (hex) state.recolor[id] = hex.toLowerCase(); else delete state.recolor[id];
  save(); renderChipsKeepScroll(); updateAdjustUI(); updateColorSheet(); applyParams();
}

// ---------- Wiring ----------
const fileInput = $('file-input');
function pickFile() { fileInput.value = ''; fileInput.click(); }
fileInput.addEventListener('change', () => { const f = fileInput.files && fileInput.files[0]; if (f) loadFile(f); });

$('btn-start').addEventListener('click', () => { startCamera(); });
$('btn-start-edit').addEventListener('click', pickFile);
$('btn-library').addEventListener('click', pickFile);
$('btn-pick-other').addEventListener('click', pickFile);
$('btn-back').addEventListener('click', backToCamera);
$('btn-flip').addEventListener('click', flipCamera);
$('btn-people').addEventListener('click', openPeopleSheet);
document.querySelectorAll('#people-list [data-people]').forEach((row) => {
  row.addEventListener('click', () => { closeSheet($('sheet-people')); setPeople(row.dataset.people); });
});
$('btn-settings').addEventListener('click', () => openSheet('sheet-settings'));
$('btn-thumb').addEventListener('click', openTray);
$('seg-photo').addEventListener('click', () => setCapture('photo'));
$('seg-video').addEventListener('click', () => setCapture('video'));
$('btn-shutter').addEventListener('click', () => { dismissHint(); if (state.capture === 'photo') takePhoto(); else toggleRecording(); });
$('btn-export').addEventListener('click', saveEdited);
$('btn-save').addEventListener('click', onSave);
$('btn-save-hq').addEventListener('click', onSaveHq);
$('btn-export-again').addEventListener('click', () => { exportInterrupted = false; updateExportBanner(); if (editKind === 'video' && !exporting) exportVideo(); });
$('btn-export-dismiss').addEventListener('click', () => { exportInterrupted = false; updateExportBanner(); });
$('btn-discard').addEventListener('click', discardReview);

document.querySelectorAll('.sheet').forEach((sheet) => {
  sheet.addEventListener('click', (e) => { if (e.target === sheet && !pressGuard) closeSheet(sheet); });
  sheet.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => closeSheet(sheet)));
});

function bindSlider(id, key) {
  const el = $(id);
  el.value = state[key];
  el.addEventListener('input', () => {
    state[key] = parseFloat(el.value);
    save();
    if (key === 'faceArea') rebuildMask();
    applyParams();
  });
}
bindSlider('rng-tol', 'tol'); bindSlider('rng-soft', 'soft'); bindSlider('rng-face', 'faceArea'); bindSlider('rng-edge', 'bodyEdge'); bindSlider('rng-blur', 'blurStrength');

$('sw-blur').addEventListener('click', () => setBlur(!state.blur));
$('color-keep').addEventListener('click', () => { if (pressGuard) return; setRecolor(colorSheetId, null); closeSheet($('sheet-color')); });
$('btn-remove-color').addEventListener('click', () => { const id = colorSheetId; closeSheet($('sheet-color')); removeColor(id); });

function openPeopleSheet() {
  openSheet('sheet-people');
  const cur = $('people-list').querySelector('[aria-checked="true"]');
  if (cur) cur.scrollIntoView({ block: 'nearest' }); // landscape: keep the selected row visible
}

buildToneList();
buildColorGrid();
renderChips();
updatePeopleUI();
updateAdjustUI();
updateThumb();
applyParams();

// Debug / test hook (harmless in production).
window.__popmask = {
  renderer, state, faces, people, tracker, captures, camVideo, store, setCapture, openReview, addCapture, setBlur, readSource,
  get micStream() { return micStream; }, get recorder() { return recorder; }, get exporting() { return exporting; }, get wakeLock() { return wakeLock; },
};
window.__popmask.restored = restoreCaptures().catch((e) => console.warn('Could not restore the saved captures', e));

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
