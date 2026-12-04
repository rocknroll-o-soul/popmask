// sw.js — offline support. Bump CACHE whenever any app file changes,
// otherwise returning visitors keep seeing the old cached version.
const CACHE = 'popmask-v6';
const SHELL = [
  './', 'index.html', 'styles.css', 'app.js', 'renderer.js', 'faces.js', 'people.js', 'recorder.js', 'store.js',
  'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];
// Third-party files that are cached the first time they are fetched.
const CDN_HOSTS = ['cdn.jsdelivr.net', 'storage.googleapis.com'];
// The MediaPipe models (face + body segmentation) live on CDN_HOSTS, so the rule above caches them
// on first use. They are listed so it is clear what makes the app work offline:
//   face_detector/blaze_face_short_range, image_segmenter/selfie_segmenter (live body mask),
//   image_segmenter/selfie_multiclass_256x256 (sharp body mask for stills).
const MODEL_URLS = [
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite',
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !CDN_HOSTS.includes(url.hostname) && !MODEL_URLS.includes(req.url)) return;

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: sameOrigin });
    if (hit) return hit;
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  })());
});
