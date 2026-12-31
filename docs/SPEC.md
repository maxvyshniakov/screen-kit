# Screen-kit: capture and reproducible media

Owner-approved direction, 2026-11-05. Browser screenshots and terminal screenshots/animations
are the first product. Actual browser recordings and reusable takes provide the foundation
for later edited demo videos. This replaces the earlier video-first v0 ordering.

## Ownership and interface

Consumer repositories own recipes, data fixtures and application setup. Screen-kit owns
capture, reusable takes, export, comparisons and machine-readable evidence. The website owns
media import, demo pins, release retention, alt text, provenance notes and deployment.

A configuration module exports `{ cwd?, server?, defaults?, recipes: { name: recipe } }`. Names identify
artifacts, not application internals. Each recipe selects `source: 'browser' | 'terminal'`.
When `config.server` (`{ command, url, cwd?, env?, readyTimeout? }`) is set, `capture` reuses
`server.url` if already reachable, or spawns `command`, waits for readiness, and stops it on exit.
`capture` writes a run manifest, original takes and exports (supporting `--changed` to recapture
only recipes whose config or source drifted against an existing manifest); `status` checks
recipe/source drift; `review` verifies saved artifacts; `render` reuses saved takes without
running the application.
The public API and CLI cross the same modules. Browser and terminal input remain source-specific.

All external commands receive argument arrays. Recipes are trusted local executable configuration;
page JavaScript is an explicit preparation step. They are not a sandbox for untrusted recipes.
Capture work runs through the consumer's machine-slot wrapper and closes its own processes.

## Browser capture

- A fresh isolated `playwright-core` Chromium context (using `SCREEN_KIT_CHROMIUM_PATH`,
  Playwright's cached Chromium, or a system Chrome/Chromium install), with fonts/images and
  app readiness checked.
- URL or Storybook source pinned to catalog revision; verify build identity and story existence.
- Theme, story args, viewport, pixel scale, real input and optional preparation code.
- Whole viewport, crop, multiple bands, multiple themes and desktop/phone composites.
- Several stills from one visit (`shots`), each continuing from the page the one before it left, so a multi-step
  flow is photographed the way a user meets it. They land in `run.json` as the recipe's `outputs`.
- A Chrome extension running in the page (`extension`: a Chrome Web Store id or an unpacked folder), in a fresh
  profile per capture. A store id is downloaded at its current version each time and the manifest records it. The
  extension is third-party code: it runs in that throwaway profile only, never in the owner's browser.
- Keep Display P3 profiles and encoded colour values through crop, stacking and WebP export.
- Mouse or touch input (`input: 'mouse' | 'touch'`). Touch emulates a phone (coarse pointer, no hover, Touch Events
  API) and drives one finger with real touch events: tap, swipe, long press with a drag path, and the
  touchdown/touchmove/touchup primitives. The timeline draws a finger instead of the arrow.
- Record actual browser interaction for MP4/WebM takes. Report measured duration/frame counts;
  requested timing is not evidence of achieved frame rate.

The website's existing recipes are the migration acceptance set, including composites, bands,
open controls and two-theme captures. A local private tarball makes its checkout self-contained;
consumer CI must not depend on a sibling developer checkout.

## Terminal capture

- Execute the real application in a PTY with explicit rows/columns and environment.
- Run the recipe's steps in order against a live terminal emulator fed the recorded output:
  wait for screen text (`waitFor`), send real keys and SGR mouse input, pause (`hold`). No step
  depends on a guessed delay. Save the original ANSI stream and input event track as a reusable
  asciicast take; replay re-checks each wait at the moment it was met.
- Export static PNG, lossless animated WebP, and video from saved takes, several from one take.
  Frame rate is explicit; an animation starts at the step that marks it. Fonts, terminal palette and line height are fixed capture settings.
- Ghostty's built-in default palette and JetBrains Mono are the default terminal presentation;
  symbol fallback fonts and licenses ship with the tool. Rendering is headless terminal
  emulation, not a screenshot of the Ghostty window.
- Fixture mode is application-owned and must not touch the live queue or other production data.
  Provenance describes recorded data, redactions and unavailable measurements.

Slotfather acceptance: a frozen real historical scene; navigate active and waiting lanes with
actual key input; dwell long enough to read details; return to the original selection. No
invented completion storm or synthetic CPU waveform. Static frames and animations share the
same application and fixture. Historical aggregate metrics must be identified as such.

## Evidence and refresh

A run records source revision/dirty state, recipe hash, tool version, output hashes and sizes,
dimensions, frame count/duration, take hashes, events and assertion results. Failure leaves an
inspectable failed manifest, never an apparently successful partial run. Pixel comparisons and
before/after previews support human review; they do not automatically approve changed content.

Changing a recipe, source revision or saved artifact invalidates its prior evidence. `capture --changed`
reuses unchanged entries from an existing manifest while recapturing only drifted recipes. `review --baseline`
compares still outputs against approved baselines (writing diffs when `--out-dir` is given), and
`review --baseline <dir> --update-baselines` explicitly seeds or refreshes approved baselines from
verified captures. Consumers can add product-specific checks before importing results. A screenshot
is not proof of smooth motion or achieved video cadence.

## Video beyond raw capture

Owner-approved direction, 2026-11-21. Raw browser recording and reusable takes are in place.
Edited product videos ship in explicit increments behind a replaceable renderer boundary:

### Increment 1: silent edited demo engine

- **Dual capture modes:** `quality` (headful Chromium behind the owner's windows on a Retina
  display, 2× at 60 fps, with focus handback per [retina-spike.md](research/retina-spike.md))
  and `headless` (CI and fast checks). A tab-capture take is exactly the viewport times the
  scale: the window grows by the measured height of Chrome's own bars before recording starts,
  and a quality take of any other size, from either backend, fails before the export.
  `windowless: true` (or `--windowless`) records a quality take in Chrome's `--headless=new`
  mode, with no window to come to the front; with a window, a refused focus handback is
  reported in `warnings` and on stderr. Both capture mode and measured duration/frame count/fps
  are recorded in `run.json`.
- **Clean takes and event track:** capture the viewport without a baked-in cursor alongside a
  structured event track (minimum-jerk pointer samples, presses, wheel, CDP trackpad gestures,
  drag sessions, keys with modifiers, window metadata).
- **Renderer-neutral timeline:** a versioned JSON timeline describing `stage`, `window` frame
  (browser chrome, macOS window, device bezel), camera keyframes, screen-space overlay layers
  (cursor, click ripple, wheel/gesture indicator, finger dots, keystroke pills, captions) and
  audio track slots.
- **Renderer:** Remotion 4 invoked headlessly via CLI, reading only the timeline JSON so the
  renderer can be swapped later without changing recipes or takes. Outputs: web loop
  (VP9/AV1 WebM, H.264 MP4, poster) and 1440p60 YouTube master.
- **Automated video review:** deterministic assertions (duration, fps, size, capture gaps,
  freeze/black detection, cursor within 2 px of event track, camera inside stage, per-step
  stills, contact sheet and diff against last approved render), plus optional multimodal
  agent review (Gemini inspecting rendered video and contact sheets for visual/semantic defects).
  Config `defaults` and individual recipes may set `review: { gaps: { maxDroppedFrames, maxGapMs, maxRawGaps } }`
  (recipe overrides `defaults`, which overrides the built-in default of `0` dropped frames); changes
  invalidate the recipe hash for `--changed` and `status`.
- **Benchmarks:** Data Grid (Storybook horizontal rubber-band) as the fast smoke benchmark,
  Straylight Desktop's scenario editor (palette drag, pan/pinch-zoom, marquee and Shift/⌘
  selection, shortcuts, macOS window on stage), and the Datepicker with presets and date ranges
  as the cinematic showcase benchmark (tilted close-ups, DoF lens, hard cuts, `ruido` SFX, and
  automated grammar/onset review).

### Increment 3: cinematic camera, optical lens, and semantic UI sound

Owner-approved direction, 2026-12-31. Extends the renderer-neutral `timeline.json` and Remotion
pipeline with editorial camera craft and semantic procedural UI sound without introducing a
separate motion model or breaking real-video capture:

- **One motion model with orthographic tilt and cuts:** `camera.keyframes` supports optional
  `pitch` and `yaw` (2D affine `matrix()`, no CSS `perspective` so parallel edges stay parallel
  and rasterization stays sharp), geometric/exponential zoom interpolation (`a.z * (b.z / a.z) ** u`),
  and cut transitions (`fadeIn`, `fadeOut` to the stage ground). Coincident timestamps remain cuts;
  cuts never remap take time (pacing is controlled via recipe `hold`/`pause`). Tilted keyframes
  require a `solid` stage background and are rejected on portrait 9:16 outputs in v1. The legacy
  step-camera `focus` alias is removed in favor of `target`, reserving `focus` for the optical lens.
- **Optical DoF lens:** optional `camera.lens` (`{ blur, band, angle, focus: [{ t, target }] }`,
  with `target: 'pointer' | [vx, vy]`; `angle: 'auto'`, the default, turns the blur axis with the
  tilted rows so the row in focus is equally sharp from end to end, and a number of degrees fixes it
  to the frame) renders a 12-layer quadrature `backdrop-filter: blur()` stack plus atmospheric haze
  and vignette into the solid ground (~2.3× frame cost, 100% deterministic across repeated renders).
  Cursor and click ripples render below the lens (projected via the 2×2 affine camera matrix so
  screen-space cursor accuracy stays within 2 px); HUD pills and captions render above the lens.
- **Sharpness budget:** video takes are rasterized at `deviceScaleFactor` (2–4×); upsampling factor
  `outputWidth / (visibleCssWidth * deviceScaleFactor)` is checked by the linter (warn > 1.25×,
  error > 2×). Optional `stage.color: 'source' | 'mono'` applies `grayscale(1)` on the outer stage.
- **Semantic procedural UI SFX (`ruido`) and decoupled muxing:** vendors `@anaarsonist/ruido` (MIT)
  with loudness-matched timbres (`wood`, `glass`, `synth`) and 11 semantic cues (`type`, `select`,
  `tap`, `toggle`, `open`, `close`, `success`, `warning`, `error`, `notify`, `loading`) rendered
  offline via headless Chromium `OfflineAudioContext` with seeded determinism and fixed calibrated
  gain. `compileTimeline` compiles explicit `audio.cues[]` directly from the event track (including
  typed characters with pitch/pan micro-variation, step-level `sound` overrides, and quieter
  interface responses). Picture renders silent and audio is muxed via `-c:v copy` so timbre/cue
  changes rescore without re-rendering video.
- **Opt-in grammar lint and post-render checks:** `lintTimeline(timeline, options)` checks held-shot
  length (2–9 s), drift (< 1.25× zoom, < 30% travel), tilt angle (30–60° and consistent middle-shot
  angle), required lens focus, upsampling budget, and audio cue spacing (≥ 60 ms except type-to-type;
  ≥ 100 ms from cuts). `review-video` adds a single-frame glitch spike detector, PCM acoustic onset
  verification for `audio.cues[]`, fade-window exemptions for `blackdetect`, and strips lens/fade/mono
  from the cursor-verification render copy.

### Separate and subsequent tracks

- **Display P3 video preservation:** optional `colorSpace: 'srgb' | 'p3'` across browser takes,
  `timeline.json` (`take.colorSpace` / `outputs[].colorSpace`), headless Remotion rendering,
  and web publishing; Increment 1 defaults to sRGB/BT.709 when omitted.
- **Increment 2 — narration and captions:** Gemini TTS via CLI/API as the primary cloud voice
  provider (`gemini-2.5-pro-preview-tts` default, `speed: 1.1`) with local Kokoro as the offline
  fallback; forced word alignment, Netflix-style sidecar captions (burned-in captions opt-in via
  `--burn-captions`), `max(action, 0.12 s + speech + 0.22 s)` step timing, and audio/caption
  review checks.
- **Non-UI generated assets:** image generation may be used for stage wallpapers, covers and
  thumbnails. Generative video (e.g., Veo) is excluded from core UI capture; UI footage always
  comes from real engines.
- **Publishing:** source recipes stay beside consumers. No hosted publishing, YouTube upload,
  or paid-service activation is implied by a capture command.
