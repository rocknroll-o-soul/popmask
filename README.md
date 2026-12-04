# PopMask

Keep one to three colors in your photos and videos and turn everything else gray. Pick a color straight from the picture, choose the look of the gray (sepia, blue and more), blur the background, or show a kept color as a different color. The **People** control can keep faces or whole bodies gray (so a red or orange pick does not turn skin red or orange) or keep them in full color (a person in color on a black-and-white scene).

PopMask is a web app. You put it on the internet once (free), open it in Safari on your iPhone, and add it to your Home Screen. After that it opens like a normal app. Nothing you shoot is uploaded anywhere; everything runs on your phone.

## Put it online for free (GitHub Pages)

You need a free GitHub account (github.com). You do not need to install anything or write code.

### From a computer

1. Sign in at github.com and click the **+** at the top right, then **New repository**.
2. Name it `popmask`, choose **Public**, and click **Create repository**.
3. Click **uploading an existing file** (a link on the new repository page).
4. Open the `colorpop` folder on your computer. Select **everything inside it** (index.html, app.js, styles.css, the `icons` folder and the other files) and drag it into the browser window. Do not upload the `tests` folder; it is only for developers.
5. Scroll down and click **Commit changes**.
6. Go to **Settings**, then **Pages** (left menu).
7. Under **Build and deployment**, set **Source** to **Deploy from a branch**, choose branch **main** and folder **/ (root)**, then click **Save**.
8. Wait one or two minutes and refresh the page. A link appears at the top, like `https://YOURNAME.github.io/popmask/`. That is your app.

### From a phone

1. In Safari, open github.com, sign in, and create a new repository as above (tap the **+** icon, **New repository**, make it **Public**).
2. GitHub's website on a phone cannot upload folders. The easiest route is to do the upload steps (3 to 5 above) once on any computer, such as a friend's or a library computer, then finish steps 6 to 8 on your phone. Alternatively, use the GitHub app or the free web editor at github.dev to add the files.
3. Turn on Pages in **Settings**, then **Pages**, as in steps 6 to 8 above.

## Install it on your iPhone

1. On your iPhone, open **Safari** and go to your link (the `github.io` address).
2. Tap the **Share** button (square with an arrow), scroll down, and tap **Add to Home Screen**, then **Add**.
3. Open **PopMask** from the Home Screen. Tap **Start camera** and allow camera access. For video, also allow the microphone when you switch to Video.

Use the Home Screen icon every time. It gives a full-screen camera with no Safari bars.

### How to use it

1. Tap up to 3 colors along the bottom. Everything else turns gray. Swipe the row for more colors, or tap **+** for any custom color.
2. Tap the **People** button (top left) and pick one mode. Only one is active at a time:
   - **Off**: only your picked colors decide.
   - **Face · B&W**: faces stay gray, even if their skin matches a picked color.
   - **Face · Color**: faces keep their natural color, even if no picked color matches.
   - **Body · B&W**: whole people (hair, skin, clothes) stay gray.
   - **Body · Color**: whole people keep natural color. With no colors picked, you get people in color on a black-and-white background.

   The first time you use a mode it downloads a small model, so it needs a connection once; after that it works offline. Body modes use a fast mask for the live preview and a sharper one when you take or edit a photo (the sharper model downloads the first time you take a photo in a Body mode).
3. The sliders button opens **Adjust**, in sections (scroll inside it; **Done** always stays at the bottom):
   - **Color range & edges**: Color range and Edge softness.
   - **Tone**: the look of the gray parts. Neutral (the default), Sepia, Blue, Contrast, Faded (soft, lifted blacks) or Warm (selenium: brown-purple shadows). Colors you keep are not toned.
   - **Background blur**: switch on to blur everything behind people (works with any People mode, live, in photos and in videos); Strength goes from Light to Strong. A dot on the Adjust button shows that blur is on. It needs the body model once (like Body modes). If nobody is in the picture, nothing is blurred. If it cannot load, the switch turns itself off and everything else keeps working.
   - **Recolor**: lists your kept colors; tap one to show it as another color (see below).
   - **People**: **Face area** (Face modes) or **Body edge** (Body modes, soft to tight outline). Hidden when People is Off.
4. **Pick a color from the picture:** tap **Pick** (first chip), then tap the photo. The color under your finger becomes a **Picked** chip and is selected (the ring follows your finger; it picks when you lift). Up to 3 Picked chips are kept (the oldest goes when you pick a 4th), and they are remembered. Tap **Pick** again or press Esc to cancel. It reads the real picture, not the gray result, and works in the camera and when editing.
5. **Press and hold the picture** (about a quarter of a second) to see the original; an **Original** pill shows. Let go to bring the effect back. It does not trigger from buttons or chips, and not while you are recording (the recording would film the original). Photos and videos are always saved with the effect.
6. **Show a color as another color:** press and hold a color chip (about half a second) or tap it in Adjust > Recolor. Choose **Keep as is**, one of 8 colors, or **Custom…**. A recolored chip shows a split swatch (its color on the left, the new color on the right). Picked and custom chips also have **Remove this color**. Recolor keeps each pixel's own brightness and saturation, and does not change people kept in natural color by a People Color mode.
7. Tap the shutter. For video, switch to **Video**, tap the shutter to start and again to stop.
8. On the review screen tap **Save to Photos**, then choose **Save Image** or **Save Video** in the iOS share sheet.
   For photos there is also **Save max quality** (the outlined button under it). **Save to Photos** gives a standard JPEG (small file). **Save max quality** gives the same picture as a full-size, lossless PNG (a much bigger file, roughly 20 to 30 MB for a 12 megapixel photo). It shows "Preparing max quality…" for a second or two while the PNG is made, and the caption under it shows the size. PopMask keeps max quality for your 3 most recent photos in the session; older ones say "Max quality no longer available". Videos only have the normal Save button.
9. The picture button at the bottom left lets you pick an existing photo or video from your library and apply the effect to it.

## If you leave the app

iOS freezes a web app the moment you switch apps or lock the phone. PopMask rescues what it can:

- **Recording:** the clip is stopped and kept (it is collected every second, so at most the last moment is lost). When you come back the camera restarts and the clip opens for review with a note. A clip shorter than half a second is dropped.
- **Exporting a library video:** the export is cancelled (a half export is useless). Back in PopMask, a card says "Export stopped when you left the app" with **Start export again** and **Dismiss**. Keep PopMask open until the export finishes.
- **Screen stays awake** while recording or exporting (where the iPhone supports it).
- **Unsaved photos and videos are remembered** (up to 10, 300 MB, 7 days; max quality PNG only for the 3 newest photos), even if iOS closes the app. A dot on the thumbnail means something is not saved to Photos yet, and once per launch a message tells you how many. A capture counts as saved once the iOS share sheet reports success. Discard deletes it for good. If the phone blocks this storage, PopMask keeps working and just forgets captures when closed.

## Updating the app

If you change any file, also change `CACHE = 'popmask-v6'` in `sw.js` to a new name (for example `popmask-v7`). Otherwise phones keep showing the old cached version.

## Known iOS limitations

- **Saving is a two-step process.** Web pages cannot write to Photos directly. Tapping **Save to Photos** opens the iOS share sheet, where you tap **Save Image** or **Save Video**. If sharing is not available, you get a download link, or you can press and hold the photo to save it.
- **Library videos export in real time.** Exporting an existing video plays it once while recording, so a 30 second clip takes about 30 seconds. Keep the screen on and the app in the foreground.
- **"Max quality" is not RAW.** True RAW or DNG files cannot be made by a web app: Safari only hands web pages the processed camera stream, never sensor RAW. Save max quality means the largest picture the camera stream allows (up to 4032 x 3024 where iOS offers it), saved losslessly as PNG with your color effect applied. It is not the unedited original.
- **Big photos, smooth preview.** In Photo mode the camera asks iOS for its largest stream, but the live preview is drawn at no more than 1920 px on the long side so it stays smooth. The full-size picture is rendered once when you tap the shutter. If that fails (for example, low memory), PopMask quietly saves the preview-size photo and Save max quality is unavailable for that shot.
- **Video format and quality.** Recordings are capped at 1280 x 720 for smooth frame rates. Safari may produce MP4 (H.264) or WebM depending on the iOS version; MP4 saves to Photos, WebM may not. Library photos are limited to 4096 pixels on the long side.
- **Background blur costs speed.** It adds two small blur passes and the body detector to every frame (plus the face detector in a Face mode), so older iPhones may preview a bit slower. Saved photos use a larger blur buffer than the live view but the same look.
- **Press and hold** on iPhone: the picture ignores the long-press menu, but check it feels right on your phone.
- **Front camera** previews and saves mirrored, like the iOS Camera app.
- **Camera stops in the background.** If you switch apps and come back, the camera restarts automatically. See "If you leave the app" below for what happens to a recording or export.
- **No zoom, flash, or lens switching.** Only front and back cameras are offered.
- **Face and body detection** need one online use to download the library and models (several MB each), then are cached. If one cannot load, colors still work, People returns to Off and shows "Unavailable"; tap People to retry.
- **Body masks are approximate.** Live video uses a light model, so edges can shimmer a little; photos use a sharper one. Very busy scenes or partly hidden people may be cut off imperfectly.
- **iOS clears website data** for sites you do not use for several weeks (Home Screen apps are exempt in most cases). Your color choices could reset, and the offline cache may need refilling.
- **Camera permission:** if you tapped Don't Allow, open **Settings, Safari, Camera** (and Microphone) and choose Ask or Allow, then reopen PopMask.
- PopMask needs **iOS 15.4 or newer** for best results; it needs HTTPS, which GitHub Pages provides.

## Files

| File | Purpose |
| --- | --- |
| `index.html`, `styles.css` | App screen and styling |
| `app.js` | State, camera and edit modes, capture, saving |
| `renderer.js` | WebGL color-pop shader (person masks, tone, recolor, background blur, before/after) |
| `faces.js` | Face detection (MediaPipe), face mask, shared MediaPipe loader |
| `people.js` | Body segmentation (MediaPipe): live and still person masks |
| `recorder.js` | Video recording |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installable app and offline support |
| `tests/` | Automated tests for developers (not needed to host) |
