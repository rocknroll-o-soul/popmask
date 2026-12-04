// app.js — state, UI wiring, camera/edit modes, capture and save.
import { Renderer } from './renderer.js';
import { FaceDetection, FaceTracker, buildMask } from './faces.js';
import { CanvasRecorder, recordingSupported, tapElementAudio } from './recorder.js';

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

// ---------- State & persistence ----------
const STORE = 'popmask.v1';
const state = {
  selected: ['red'],      // ordered by selection time; oldest first
  custom: null,           // '#rrggbb' or null
  tol: 0.06, soft: 0.03, faceArea: 1.35,
  faceMask: false,
  facing: 'environment',
  capture: 'photo',       // 'photo' | 'video'
};
function load() {
  try {
    const o = JSON.parse(localStorage.getItem(STORE) || '{}');
    if (Array.isArray(o.selected)) state.selected = o.selected.slice(0, MAX_COLORS);
    if (typeof o.custom === 'string' && /^#[0-9a-f]{6}$/i.test(o.custom)) state.custom = o.custom;
    for (const k of ['tol', 'soft', 'faceArea']) if (typeof o[k] === 'number') state[k] = o[k];
  } catch (_) { /* storage unavailable: use defaults */ }
}
function save() {
  try {
    localStorage.setItem(STORE, JSON.stringify({
      selected: state.selected, custom: state.custom, tol: state.tol, soft: state.soft, faceArea: state.faceArea,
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
const maskCanvas = document.createElement('canvas');
let stillBoxes = [];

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
let exporting = null;   // {cancel: bool} while exporting a library video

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
function setMode(m) { appEl.dataset.mode = m; }
function mode() { return appEl.dataset.mode; }

function showStartError(msg) {
  const box = $('start-error');
  box.textContent = msg;
  box.hidden = false;
}

function applyParams() {
  if (!renderer) return;
  const hues = state.selected.map((id) => {
    if (id === 'custom') return state.custom ? hexToHsv(state.custom).h : null;
    const p = PRESETS.find((x) => x.id === id);
    return p ? p.hue : null;
  }).filter((h) => h !== null);
  renderer.setParams({
    hues, tol: state.tol, soft: state.soft,
    faceOn: state.faceMask && faces.status === 'ready',
    mirror: state.facing === 'user' && mode() === 'camera',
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
function renderChips() {
  const box = $('chips');
  box.textContent = '';
  const mk = (id, label, hex) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip'; b.dataset.id = id;
    b.setAttribute('aria-pressed', String(state.selected.includes(id)));
    b.setAttribute('aria-label', label);
    b.innerHTML = '<span class="dot"><svg><use href="#i-check"/></svg></span><span class="label"></span>';
    b.querySelector('.dot').style.background = hex;
    b.querySelector('.label').textContent = label;
    b.addEventListener('click', () => toggleColor(id));
    return b;
  };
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

function dismissHint() {
  $('hint').hidden = true;
  try { localStorage.setItem('popmask.hint', '1'); } catch (_) { /* ignore */ }
}

function labelOf(id) {
  return id === 'custom' ? 'Custom' : (PRESETS.find((p) => p.id === id) || {}).label;
}

function toggleColor(id) {
  dismissHint();
  const i = state.selected.indexOf(id);
  if (i >= 0) {
    state.selected.splice(i, 1);
  } else {
    state.selected.push(id);
    if (state.selected.length > MAX_COLORS) {
      const dropped = state.selected.shift(); // oldest out
      toast(`Up to ${MAX_COLORS} colors. Replaced ${labelOf(dropped)}.`);
    }
  }
  save(); renderChipsKeepScroll(); applyParams();
}

function renderChipsKeepScroll() {
  const box = $('chips'); const x = box.scrollLeft;
  renderChips(); box.scrollLeft = x;
}

function setCustom(hex, final) {
  state.custom = hex;
  if (!state.selected.includes('custom')) {
    state.selected.push('custom');
    if (state.selected.length > MAX_COLORS) {
      const dropped = state.selected.shift();
      toast(`Up to ${MAX_COLORS} colors. Replaced ${labelOf(dropped)}.`);
    }
  }
  dismissHint();
  // Update visuals in place while the native picker is open (don't rebuild the input).
  if (final) {
    save();
    const hsv = hexToHsv(hex);
    if (hsv.s < 0.2) toast('That color is close to gray, so it will not pop much.');
    renderChipsKeepScroll();
  } else {
    const chip = $('chips').querySelector('.chip[data-id="custom"]');
    if (chip) chip.querySelector('.dot').style.background = hex;
  }
  applyParams();
}

// ---------- Face mask ----------
let faceStatusTimer = 0;
function setFaceNote(text, cls) {
  const n = $('face-status');
  clearTimeout(faceStatusTimer);
  if (!text) { n.hidden = true; return; }
  n.textContent = text; n.className = 'chip-note' + (cls ? ' ' + cls : ''); n.hidden = false;
  if (cls !== 'loading') faceStatusTimer = setTimeout(() => { n.hidden = true; }, 5000);
}

function updateFaceUI(kind) {
  const b = $('btn-face'), s = $('face-state');
  b.classList.remove('error', 'loading');
  b.setAttribute('aria-pressed', String(state.faceMask && kind !== 'error'));
  if (kind === 'loading') { b.classList.add('loading'); s.textContent = 'Loading'; }
  else if (kind === 'error') { b.classList.add('error'); s.textContent = 'Unavailable'; }
  else s.textContent = state.faceMask ? 'On' : 'Off';
}

async function toggleFaceMask() {
  if (state.faceMask) {
    state.faceMask = false; setFaceNote(''); updateFaceUI(); applyParams(); return;
  }
  state.faceMask = true;
  if (faces.status !== 'ready') {
    updateFaceUI('loading');
    setFaceNote('Loading face detection…', 'loading');
    try {
      await faces.load();
    } catch (e) {
      console.warn('Face detection failed to load', e);
      state.faceMask = false;
      updateFaceUI('error');
      setFaceNote('Face detection could not load. Colors still work. Tap Face mask to retry.', 'error');
      applyParams();
      return;
    }
    if (!state.faceMask) return; // toggled off while loading
  }
  setFaceNote('');
  updateFaceUI();
  if (editKind === 'image') await detectStill();
  tracker.reset();
  rebuildMask();
  applyParams();
}

async function detectStill() {
  if (!stillCanvas) return;
  try {
    stillBoxes = await faces.detectImage(stillCanvas, stillCanvas.width, stillCanvas.height);
    if (!stillBoxes.length) toast('No faces found in this photo.');
  } catch (e) {
    console.warn(e); stillBoxes = [];
  }
}

function currentFaces() { return editKind === 'image' ? stillBoxes : tracker.tracks; }

function rebuildMask() {
  if (!renderer) return;
  const [w, h] = editKind === 'image' && stillCanvas ? [stillCanvas.width, stillCanvas.height]
    : [activeVideo.videoWidth || 16, activeVideo.videoHeight || 9];
  buildMask(maskCanvas, currentFaces(), w / h, state.faceArea);
  renderer.setFaceMask(maskCanvas);
}

let lastDet = 0;
function maybeDetect(now) {
  if (!state.faceMask || faces.status !== 'ready' || editKind === 'image') return;
  if (now - lastDet < 66) return;
  lastDet = now;
  try {
    tracker.update(faces.detectVideo(activeVideo, now), now);
    rebuildMask();
  } catch (e) { console.warn('detect failed', e); }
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

async function openStream(facing) {
  const md = navigator.mediaDevices;
  if (!md || !md.getUserMedia) throw new Error('no mediaDevices');
  try {
    return await md.getUserMedia({ audio: false, video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
  } catch (e) {
    if (e && e.name === 'OverconstrainedError') return await md.getUserMedia({ audio: false, video: true });
    throw e;
  }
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
    stream = await openStream(state.facing);
  } catch (e) {
    console.warn('camera error', e);
    setMode('start');
    showStartError(cameraErrorMessage(e));
    return false;
  }
  camVideo.srcObject = stream;
  try { await camVideo.play(); } catch (_) { /* autoplay muted should succeed; ignore */ }
  editKind = null;
  setMode('camera');
  $('start-error').hidden = true;
  renderer.setSource(camVideo, { live: true });
  renderer.setMaxLongSide(state.capture === 'video' ? 1280 : 0);
  tracker.reset(); stillBoxes = [];
  applyParams();
  startLoop(camVideo);
  showHintOnce();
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

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || mode() !== 'camera') return;
  const track = stream && stream.getVideoTracks()[0];
  if (!track || track.readyState === 'ended') startCamera();
  else camVideo.play().catch(() => {});
});

// ---------- Capture mode (photo / video) ----------
async function setCapture(kind) {
  if (recorder || state.capture === kind) return;
  state.capture = kind;
  appEl.dataset.capture = kind;
  $('seg-photo').setAttribute('aria-checked', String(kind === 'photo'));
  $('seg-video').setAttribute('aria-checked', String(kind === 'video'));
  $('btn-shutter').setAttribute('aria-label', kind === 'photo' ? 'Take photo' : 'Start recording');
  if (renderer) renderer.setMaxLongSide(kind === 'video' ? 1280 : 0);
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

// ---------- Captures (in-memory tray) ----------
const captures = [];
const MAX_CAPTURES = 10;
let reviewing = null;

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

function addCapture(blob, kind, ext) {
  const file = new File([blob], `PopMask_${stamp()}.${ext}`, { type: blob.type });
  const cap = { id: Date.now() + Math.random(), kind, file, url: URL.createObjectURL(file), thumb: snapshotThumb() };
  captures.unshift(cap);
  while (captures.length > MAX_CAPTURES) URL.revokeObjectURL(captures.pop().url);
  updateThumb();
  return cap;
}

function updateThumb() {
  const has = captures.length > 0;
  $('btn-thumb').hidden = !has;
  $('thumb-spacer').hidden = has;
  if (has) $('thumb-img').src = captures[0].thumb;
}

function toBlob(type, q) {
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode image'))), type, q));
}

async function takePhoto() {
  if (!renderer || !renderer.render()) { toast('Camera is not ready yet.'); return; }
  try {
    const blob = await toBlob('image/jpeg', 0.92);
    openReview(addCapture(blob, 'photo', 'jpg'));
  } catch (e) { toast('Could not save the photo: ' + e.message); }
}

async function toggleRecording() {
  if (recorder) return stopRecording();
  if (!recordingSupported(canvas)) { toast('Video recording is not supported on this browser.'); return; }
  try {
    renderer.render();
    recorder = new CanvasRecorder(canvas, micStream ? micStream.getAudioTracks() : []);
    recorder.start();
  } catch (e) {
    recorder = null; toast('Could not start recording: ' + e.message); return;
  }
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

async function stopRecording() {
  const r = recorder; recorder = null;
  clearInterval(recTimer);
  $('rec-timer').hidden = true;
  $('btn-shutter').classList.remove('recording');
  $('btn-shutter').setAttribute('aria-label', 'Start recording');
  for (const id of ['btn-flip', 'btn-library', 'seg-photo', 'seg-video']) $(id).disabled = false;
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
  $('review-help').textContent = cap.kind === 'photo'
    ? 'Tap Save to Photos, then choose Save Image.' : 'Tap Save to Photos, then choose Save Video.';
  $('btn-save').querySelector('span').textContent = 'Save to Photos';
  openSheet('sheet-review');
}

function showFallback(cap, why) {
  $('review-fallback').hidden = false;
  $('review-fallback-text').textContent = (why ? why + ' ' : '') + (cap.kind === 'photo'
    ? 'Press and hold the photo above, then tap Save to Photos. Or use the download link.'
    : 'Use the download link, then find the video in Files.');
  const a = $('review-download');
  a.href = cap.url; a.download = cap.file.name;
}

/**
 * IMPORTANT: no await/async before navigator.share(). iOS only allows share()
 * during a fresh user gesture, so the File is prepared in advance and share()
 * is called synchronously from the click event.
 */
function onSave() {
  const cap = reviewing;
  if (!cap) return;
  const data = { files: [cap.file] };
  let ok = false;
  try { ok = typeof navigator.share === 'function' && (typeof navigator.canShare !== 'function' || navigator.canShare(data)); } catch (_) { ok = false; }
  if (!ok) { showFallback(cap, 'Saving straight to Photos is not available here.'); return; }
  let p;
  try { p = navigator.share(data); } catch (e) { showFallback(cap, 'The share sheet could not open.'); return; }
  Promise.resolve(p).catch((e) => {
    if (e && e.name === 'AbortError') return; // user closed the share sheet: not an error
    showFallback(cap, 'The share sheet could not open.');
  });
}

function discardReview() {
  const cap = reviewing;
  if (!cap) return;
  const i = captures.indexOf(cap);
  if (i >= 0) captures.splice(i, 1);
  URL.revokeObjectURL(cap.url);
  closeSheet($('sheet-review'));
  updateThumb();
}

function openTray() {
  const grid = $('tray-grid');
  grid.textContent = '';
  captures.forEach((c) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'tray-item';
    b.setAttribute('aria-label', (c.kind === 'photo' ? 'Photo ' : 'Video ') + c.file.name);
    b.innerHTML = '<img alt=""><span class="badge"></span>';
    b.querySelector('img').src = c.thumb;
    b.querySelector('.badge').textContent = c.kind === 'photo' ? 'Photo' : 'Video';
    b.addEventListener('click', () => { closeSheet($('sheet-tray')); openReview(c); });
    grid.appendChild(b);
  });
  openSheet('sheet-tray');
}

// ---------- Edit mode (library) ----------
function releaseEdit() {
  stopLoop();
  if (editVideo) { editVideo.pause(); editVideo.removeAttribute('src'); editVideo.load(); editVideo.remove(); editVideo = null; }
  if (editUrl) { URL.revokeObjectURL(editUrl); editUrl = null; }
  stillCanvas = null; stillBoxes = []; editKind = null;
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
  $('edit-note').hidden = !isVideo;
  $('progress').hidden = true;
  tracker.reset();
  if (state.faceMask && faces.status === 'ready' && !isVideo) await detectStill();
  rebuildMask();
  applyParams();
  showHintOnce();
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
    renderer.render();
    try { openReview(addCapture(await toBlob('image/jpeg', 0.92), 'photo', 'jpg')); }
    catch (e) { toast('Could not save the photo: ' + e.message); }
  } else if (editKind === 'video') {
    if (exporting) { exporting.cancel = true; return; }
    exportVideo();
  }
}

let exportVid = null;
/** Real-time export: replay the clip once through the pipeline while recording the canvas. */
function exportVideo() {
  if (!recordingSupported(canvas)) { toast('Video export is not supported on this browser.'); return; }
  const job = { cancel: false };
  exporting = job;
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

  $('btn-export').textContent = 'Cancel export';
  $('progress').hidden = false; $('progress').firstElementChild.style.width = '0%';
  for (const id of ['btn-back', 'btn-pick-other']) $(id).disabled = true;

  (async () => {
    let rec = null;
    try {
      await playP;
      await new Promise((res) => { if (ev.readyState >= 2 && ev.videoWidth) res(); else ev.onloadeddata = res; });
      renderer.setSource(ev, { live: true });
      startLoop(ev);
      tracker.reset();
      ev.currentTime = 0;
      rec = new CanvasRecorder(canvas, tap && tap.track ? [tap.track] : []);
      rec.start();
      await new Promise((res) => {
        ev.onended = res;
        const poll = setInterval(() => { if (job.cancel) { clearInterval(poll); res(); } }, 200);
        ev.addEventListener('ended', () => clearInterval(poll));
      });
      ev.pause();
      const out = await rec.stop();
      rec = null;
      if (!job.cancel) {
        if (!out.blob.size) throw new Error('empty recording');
        openReview(addCapture(out.blob, 'video', out.ext));
      }
    } catch (e) {
      console.warn('export failed', e);
      if (!job.cancel) toast('Export failed: ' + (e.message || e));
      if (rec) { try { await rec.stop(); } catch (_) { /* ignore */ } }
    } finally {
      if (tap) tap.close();
      ev.pause(); ev.removeAttribute('src'); ev.load(); ev.remove();
      exportVid = null; exporting = null;
      if (editVideo === preview) { // still in edit mode
        renderer.setSource(preview, { live: true });
        startLoop(preview);
        preview.play().catch(() => {});
      }
      $('btn-export').textContent = 'Export video';
      $('progress').hidden = true;
      for (const id of ['btn-back', 'btn-pick-other']) $(id).disabled = false;
    }
  })();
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
$('btn-face').addEventListener('click', toggleFaceMask);
$('btn-settings').addEventListener('click', () => openSheet('sheet-settings'));
$('btn-thumb').addEventListener('click', openTray);
$('seg-photo').addEventListener('click', () => setCapture('photo'));
$('seg-video').addEventListener('click', () => setCapture('video'));
$('btn-shutter').addEventListener('click', () => { dismissHint(); if (state.capture === 'photo') takePhoto(); else toggleRecording(); });
$('btn-export').addEventListener('click', saveEdited);
$('btn-save').addEventListener('click', onSave);
$('btn-discard').addEventListener('click', discardReview);

document.querySelectorAll('.sheet').forEach((sheet) => {
  sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(sheet); });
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
bindSlider('rng-tol', 'tol'); bindSlider('rng-soft', 'soft'); bindSlider('rng-face', 'faceArea');

renderChips();
updateFaceUI();
updateThumb();
applyParams();

// Debug / test hook (harmless in production).
window.__popmask = { renderer, state, faces, tracker, captures, setCapture, openReview, addCapture };

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
