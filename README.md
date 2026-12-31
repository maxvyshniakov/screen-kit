# screen-kit

[![CI](https://github.com/maxvyshniakov/screen-kit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/maxvyshniakov/screen-kit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/screen-kit)](https://www.npmjs.com/package/screen-kit)
[![Release](https://img.shields.io/github/v/release/maxvyshniakov/screen-kit)](https://github.com/maxvyshniakov/screen-kit/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux-lightgrey)](#setup)

**Programmatic, agent-operated product demo videos, screenshots, and terminal recordings.**

`screen-kit` turns declarative JavaScript recipes into polished, verified product demos — driving **real browser and PTY terminal input** (never synthesized UI), compiling into a renderer-neutral `timeline.json`, and rendering headlessly via **Remotion 4** in **Display P3 wide-gamut** across **16:9 YouTube**, **web loops**, and **9:16 Shorts** — complete with **Gemini 2.5 Pro TTS / Kokoro narration**, **Whisper forced word alignment**, **procedural UI SFX**, **voice-ducked music beds**, and **automated pixel-level QA**.

> Recipes live in your product repository. `screen-kit` owns capture, reusable takes, timeline choreography, rendering, narration, audio mixing, and machine-checkable review.

---

## Why screen-kit?

- **Living docs & website screenshots that never go stale** — keeping screenshots and feature clips up to date on a product site or docs portal is a notorious chore every time the UI changes. With `screen-kit`, you drop a declarative capture recipe into the consumer repository **once** and forget about manual screenshotting. Whenever the app evolves, run `screen-kit` (or let an agent run it in CI) to regenerate every screenshot, dark/light theme composite, cropped callout, and demo clip with verifiable provenance (`run.json`) and `--baseline` visual diffs.
- **Built for AI agents and CI from day one** — every step has a CLI and JSON contract (`capture` → `timeline` → `preview` → `narrate` → `audio-mix` → `render` → `review` → `publish`). No GUI editor required.
- **100% real UI, reusable takes** — capture once at Retina 2× / 60 fps (`quality` mode behind windows on macOS or headless on Linux/CI), then re-edit camera choreography, overlays, narration languages, or aspect ratios without relaunching your app.
- **Cinematic motion without manual keyframing** — semantic DOM locators (`selector`, `role`, `text`, `label`), minimum-jerk pointer trajectories, 60 Hz eased wheel/pinch sub-steps, and smooth `sine-in-out` per-step camera glides (`clampToWindow` prevents dark stage edges).
- **Display P3 wide-gamut end-to-end** — preserves `smpte432` / `iec61966-2-1` color from Chromium capture through frame-hold padding and Remotion 4 MP4/WebM export.
- **Multi-format & multi-language from one take** — export 16:9 `youtube-master`, `web-loop`, and `shorts` (9:16 `1080×1920 @ 60 fps` with smart-follow camera & safe HUD zones) in any language (`en`, `uk`, etc.).
- **Native macOS & browser chrome** — `macos-inset` (macOS Tahoe `hiddenInset` overlay traffic lights, zero extra bar), `macos`, `browser`, `device`, or `none`.
- **Automated quality gates** — contact sheets, baseline pixel diffs, freeze/black/gap detection, `ebur128` loudness checks, Netflix caption rule validation, `--verify-cursor` (`<= 2 px` pixel-marker verification), and optional Gemini multimodal visual review.

---

## Living Docs & Marketing Media (Write Once, Refresh Anytime)

Instead of manually retaking, cropping, and re-framing dozens of screenshots every release:

1. **Define recipes alongside your app or docs** (`docs/screens.mjs` or `screen-kit.config.mjs`) — one entry per docs screenshot, dark/light theme stack, terminal animation, or feature demo video.
2. **First run — capture and seed still baselines:**

```sh
# Capture all recipes (note: capture and status resolve --out/--manifest relative to the config folder: docs/)
screen-kit capture --config docs/screens.mjs --out public/media

# Seed approved still baselines (.png / .webp) into docs/baselines
screen-kit review --manifest docs/public/media/run.json --baseline docs/baselines --update-baselines
```

*(For video recipes, run `screen-kit review --manifest docs/public/media/run.json --out-dir docs/review` to inspect the generated contact sheets; if you also want frame-level video baselines, copy the approved `<out-dir>/<recipe>/stills` into `docs/baselines/<recipe>/stills`.)*

3. **Refresh anytime — check drift, recapture only what changed, and review diffs:**

```sh
# 1. Inspect recipe/source drift against the previous manifest
screen-kit status --config docs/screens.mjs --manifest public/media/run.json

# 2. Recapture only drifted recipes (--changed, or --only <name>)
screen-kit capture --config docs/screens.mjs --out public/media --changed

# 3. Verify hashes, dimensions, and write side-by-side still diffs (plus contact sheets for videos)
screen-kit review --manifest docs/public/media/run.json --baseline docs/baselines --out-dir docs/review
```

4. **Review what changed without clicking through every page** — `run.json` records the exact source git revision, SHA-256 hashes, dimensions, and checkpoints, while `review --out-dir` writes side-by-side still comparisons and video contact sheets so you only inspect real visual changes. When an intentional UI change looks good, re-run with `--update-baselines` to accept the new still baselines.

---

## Pipeline Overview

```text
recipe.mjs (in consumer repo)
   │
   ▼  screen-kit capture
raw take (take.mp4 / take.cast) + event-track.json + run.json
   │
   ▼  screen-kit timeline
timeline.json v1  (stage, window chrome, camera keyframes, overlays, outputs)
   │
   ├──▶ screen-kit preview      → fast contact sheet of key step frames
   ├──▶ screen-kit narrate      → Gemini 2.5 Pro TTS / Kokoro + Whisper alignment + SRT/VTT
   ├──▶ screen-kit audio-mix    → voice + procedural UI SFX + -30 LUFS music with voice ducking
   │
   ▼  screen-kit render (Remotion 4, Display P3)
youtube-master.mp4 (16:9) · web-loop.webm · shorts.mp4 (9:16) · poster.png
   │
   ▼  screen-kit review
review.json (provenance, --verify-cursor <= 2px, ebur128, Netflix captions, contact sheet)
   │
   ▼  screen-kit publish (opt-in)
web bundle (VP9/AV1 + H.264 + WebP poster + embed.html) · YouTube upload (--dry-run supported)
```

---

## Setup

Install `screen-kit` from npm:

```sh
bun add -D screen-kit
# or
npm install -D screen-kit
```

### Chromium for browser capture

`screen-kit` drives browser capture via `playwright-core`, which does not bundle a Chromium binary. Provide one in either of two ways:

```sh
# Option 1: Install Playwright's managed Chromium (using the bundled playwright-core CLI)
bunx playwright-core install chromium
# or: npx playwright-core install chromium

# Option 2: Point to an existing local Chrome / Chromium binary
export SCREEN_KIT_CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

If neither is set, `screen-kit` checks Playwright's browser cache and standard system Chrome/Chromium install paths automatically.

### System tools (macOS)

```sh
brew install ffmpeg   # Python 3 is also required for PTY terminal capture
bunx screen-kit --help
```

### System tools (Linux — Debian / Ubuntu)

```sh
sudo apt-get update
sudo apt-get install -y ffmpeg python3
bunx screen-kit --help
```

### Optional Capabilities

| Capability | Requirement |
|---|---|
| **Gemini 2.5 Pro TTS**, multimodal review, Imagen assets, Lyria music | `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) sent via `x-goog-api-key` header |
| **Offline TTS fallback** | `kokoro` / `kokoro-tts` on `PATH` (or Python `kokoro` package) |
| **Local forced word alignment** | `mlx_whisper` (Apple Silicon) or `whisper-cli` (`whisper.cpp`) on `PATH` |
| **Opt-in YouTube upload** | `YOUTUBE_ACCESS_TOKEN` OAuth Bearer token (never called without explicit invocation) |

Bundled terminal fonts (JetBrains Mono & Noto Sans Symbols 2) include their licenses in [`fonts/`](fonts/).

---

## Quickstart

Write a standalone recipe in your project (see [`examples/`](examples/) for full real-world configs):

```js
// demo.screen-kit.mjs
export default {
  cwd: '.',
  defaults: {
    source: 'browser',
    url: 'http://127.0.0.1:3000',
    captureMode: 'quality', // 'quality' (Retina 2x 60fps) or 'headless' (CI)
    windowless: true,       // default: quality takes put no window on the screen; false records a real window behind yours
    colorSpace: 'p3',       // 'p3' (Display P3) or 'srgb'
    viewport: [1440, 810],
    fps: 60,
    themes: ['dark'],
    review: { gaps: { maxDroppedFrames: 0 } }, // optional: allow encoder drops on busy machines (maxDroppedFrames, maxGapMs, maxRawGaps)
  },
  recipes: {
    showcase: {
      ready: '[data-testid="canvas"]',
      setup: ["document.querySelector('.app-shell')?.setAttribute('data-native-titlebar', 'true')"],
      presentation: {
        stage: { width: 1920, height: 1080, padding: 88, background: { type: 'image', src: 'wallpaper.jpg', fit: 'cover' } },
        window: { frame: 'macos-inset', width: 1440, height: 810 },
        camera: { outputWidth: 1920, outputHeight: 1080 },
        overlays: { cursor: { enabled: true }, ripples: { enabled: true }, keystrokes: { enabled: true } },
        outputs: ['youtube-master', 'shorts'],
      },
      steps: [
        {
          type: 'click',
          target: { role: 'button', name: 'New Workflow' },
          camera: { zoom: 1.25, target: 'target', clampToWindow: true },
          narration: {
            en: 'Click any action card to inspect and configure its parameters.',
            uk: 'Натисніть на будь-яку картку дії, щоб налаштувати її параметри.',
          },
        },
        {
          type: 'key',
          key: 'l',
          modifiers: ['Shift', 'Meta'],
          camera: 'wide',
          narration: {
            en: 'And tidy the entire workflow with a single keyboard shortcut.',
            uk: 'І впорядкуйте весь сценарій одним клавіатурним скороченням.',
          },
        },
      ],
    },
  },
};
```

Run the unified pipeline end-to-end:

```sh
# Fast contact-sheet preview of key step frames (seconds, before full encode)
screen-kit run --config demo.screen-kit.mjs --out out/demo --preview-only

# Full capture -> timeline -> narrate -> Remotion 4 render (16:9 + 9:16 Shorts) -> review
screen-kit run --config demo.screen-kit.mjs --out out/demo \
  --profiles youtube-master,shorts --color-space p3 \
  --narration en --aligner whisper --verify-cursor

# Re-render in another language reusing the exact same captured take
screen-kit run --config demo.screen-kit.mjs --out out/demo-uk \
  --reuse-take --profiles youtube-master,shorts --color-space p3 \
  --narration uk --aligner whisper
```

### Multi-step flows and Chrome extensions (stills)

`shots` photographs a flow in one visit: each shot continues from the page the one before it left. With `extension`, a
Chrome extension runs in that page.

```js
recipes: {
  'add-word': {
    source: 'browser',
    url: 'https://en.wikipedia.org/wiki/Coffee',
    extension: 'abcdefghijklmnopabcdefghijklmnop',   // Chrome Web Store id, or an unpacked folder
    viewport: [1280, 800], scale: 2, themes: ['light'], quality: 84,
    shots: [
      { name: 'lookup', steps: [{ click: { word: 'beverage' }, clickCount: 2 }, { wait: { text: 'Save' } }] },
      { name: 'saved', steps: [{ click: { text: 'Save' } }], clip: '{ x: 90, y: 170, width: 800, height: 500 }' },
      { name: 'list', steps: [{ goto: 'extension:/app.html' }] },
    ],
  },
}
```

- Writes `add-word-lookup.webp`, `add-word-saved.webp` and so on, listed as `outputs` in `run.json`. A shot takes
  `name`, `steps`, `clip`, `settle`, `ready`; the rest is the recipe's.
- `{ word, within, nth, offset }` targets a word in running text, which has no element of its own. `offset` moves the
  point from the word's centre, to reach what an extension draws beside it inside a closed shadow root.
- `{ drag: { from, to } }` presses, moves and releases, as a reader selecting text does. With `edge: 'start'` or `'end'` a
  word target means that edge instead of the centre, so
  `{ drag: { from: { word: 'filtered out', edge: 'start' }, to: { word: 'filtered out', edge: 'end' } } }` selects the phrase.
  Both ends must fit in the window together; the page is scrolled so they do.
- On a site you do not control, `images: 'best-effort'` keeps one dead image from failing the capture. A `{ goto }` step
  keeps the recipe's `images` and timeouts, and a relative address is resolved against the current page.
- `{ clickExtensionIcon: true }` presses the extension's toolbar icon. An icon that opens a popup has no page to
  photograph there: open the popup's own page with `{ goto: 'extension:/popup.html' }`.
- A store id is downloaded at its current version on every capture, into a throwaway profile; `run.json` records the
  version. Extensions need Playwright's Chromium: Google Chrome ignores `--load-extension`, and the capture stops
  instead of photographing a page without the extension. `screen-kit run` records takes, so it refuses `extension` and
  `shots`.

### Touch input (phone takes)

`input: 'touch'` records a browser take as a phone: the context gets `hasTouch` and `isMobile`, Chromium starts with
`--touch-events=enabled`, and the page matches `(pointer: coarse)` and `(hover: none)` (the take fails if it does not).
The mouse never moves; every step drives one finger through real touch events (CDP `Input.dispatchTouchEvent`), so the
page sees `touchstart` / `touchmove` / `touchend` and touch pointer events, and native scrolling and swipe handlers react.
Mouse steps (`click`, `hover`, `drag`, `wheel`, `gesture`, `pointerdown`) are refused in a touch recipe and touch steps in
a mouse recipe; `type` with a `target` taps it first. `isMobile` honours the page's `<meta name="viewport">`.
As with mouse takes, a 3x 60 fps take needs `captureMode: 'quality'`; headless screencast frames are 1x unless
`browserArgs` adds `--force-device-scale-factor=3` (then about 16 fps).

```js
recipes: {
  'date-range-phone': {
    source: 'browser',
    input: 'touch',
    viewport: [390, 844],
    deviceScaleFactor: 3,
    fps: 60,
    colorSpace: 'p3',
    steps: [
      { type: 'tap', target: { role: 'button', name: 'Pick dates' }, settle: 0.5, label: 'open drawer' },
      { type: 'swipe', from: '[data-calendar]', deltaX: -260, duration: 0.3, label: 'next month' },
      {
        type: 'longPress', target: '[data-day="2026-12-08"]', hold: 0.6, label: 'select range',
        path: ['[data-day="2026-12-17"]', { to: [380, 520], hold: 1.2 }, '[data-day="2027-01-06"]'],
      },
      { type: 'swipe', from: [195, 420], deltaY: 400, duration: 0.25, easing: 'ease-in', label: 'dismiss' },
    ],
  },
}
```

| Step | Fields (times in seconds, points as `[x, y]` CSS px or any target locator) |
|---|---|
| `tap` | `target` (or `tap`, or `x`/`y`; default: the finger's last point), `hold` 0.06, `count` 1-3 (2 = double tap), `settle` |
| `swipe` | `from` (or `target`, `x`/`y`), `to` or `deltaX`/`deltaY`, `duration` 0.35, `easing` `'linear'`, `hold` 0.03 before moving, `releaseHold` 0, `settle` |
| `longPress` | `target` (or `from`, `x`/`y`), `hold` 0.6, then optionally `to` + `duration`, or `path`: points or `{ to, duration, hold, easing }` legs; `easing` `'minimum-jerk'`, `releaseHold` 0.05, `settle` |
| `touchdown` | `target` (or `x`/`y`) |
| `touchmove` | `to` (or `target`, `x`/`y`, or `deltaX`/`deltaY` from the finger), `duration` (default from distance), `easing` `'minimum-jerk'` |
| `touchup` | `settle` |

- Moves are sampled every frame (up to 60 Hz) like the mouse glide. `easing` is `minimum-jerk`, `linear`, `ease-in`,
  `ease-out`, `ease-in-out`, `sine-in-out`, `quint-in-out`, `expo-out` or `smoothstep`; `linear` and `ease-in` lift the
  finger while it still moves (a flick), `minimum-jerk` and `ease-out` stop it first.
- A long-press path resolves each point when the finger heads for it, so a point may name an element that appears on
  the way (a month that turned while the finger held at an edge). A leg's `hold` keeps the finger still there.
- Every step takes `label`, `camera`, `narration` and `sound` like the mouse steps. The event track records `input: 'touch'`,
  pointer events with `pointerType: 'touch'`, a `swipe` gesture per swipe and a `drag` gesture per long-press drag.
- The timeline draws a finger instead of the arrow (`overlays.cursor.style` defaults to `'finger'`): a soft translucent
  circle while touching, with a short trail while it moves, that swells and fades when lifted. Taps keep their ripples;
  the `Swipe` pill shows like the trackpad pill, the `Drag` pill only with `overlays.gestures.includeDrag: true`, and
  `overlays.gestures.enabled: false` hides both.

---

## CLI Reference

Run `screen-kit --help` for the authoritative list of commands and flags.

| Command | Purpose |
|---|---|
| `screen-kit run` | Unified pipeline: `capture` → `timeline` → (`narrate`) → `preview` / `render` → `review`. |
| `screen-kit capture` | Record browser or PTY terminal takes with provenance manifest (`run.json`) and `event-track.json`. |
| `screen-kit status` | Read-only inspection of recipe and source drift against an existing manifest. |
| `screen-kit timeline` | Compile `event-track.json` + recipe into validated, renderer-neutral `timeline.json` v1. |
| `screen-kit preview` | Render key step frames of `timeline.json` into a fast contact sheet. |
| `screen-kit narrate` | Synthesize per-step speech, apply frame-hold padding, align words, and emit `.srt`/`.vtt` captions. |
| `screen-kit audio-mix` | Mix narration, procedural UI SFX, and music beds with voice ducking and `ebur128` checks. |
| `screen-kit render` | Render `timeline.json` via Remotion 4, or re-export saved `.cast`/`.gif`/video takes. |
| `screen-kit review` | Verify manifests, hashes, video/audio/caption quality, cursor accuracy, baseline diffs, and optional multimodal checks. |
| `screen-kit publish` | Export self-contained web bundles or opt-in YouTube uploads (`--dry-run` supported). |
| `screen-kit asset` | Opt-in Imagen / Gemini Image API generator for non-UI assets only (wallpapers, thumbnails). |

---

## Terminal Recordings & Stills

`screen-kit` records real PTY terminal sessions (`.cast` asciicast v2) and renders them to PNG stills, lossless animated WebP or silent MP4/WebM (through FFmpeg). Frames are drawn straight from the replayed terminal's cells in 24-bit colour, with no intermediate GIF: every cell sits on whole pixels, box drawing and block elements are geometry that joins seamlessly at any `lineHeight`, text uses the bundled JetBrains Mono (Screen Kit Mono), and two-cell emoji use the system colour emoji font (Apple Color Emoji, Noto Color Emoji).

A scenario is a list of steps that run in order against a live `@xterm/headless` screen, so nothing depends on guessed start-up delays:

```js
// terminal.screen-kit.mjs
export default { recipes: { dashboard: {
  source: 'terminal', command: ['godfather'], columns: 156, rows: 43,
  theme: 'seti',                                   // 'ghostty' | 'seti' | 'prolight' | { bg, fg, palette }
  fps: 4,
  steps: [
    { waitFor: ['SLOTS', '1 2 3 pages'], startCapture: true, timeout: 15 },  // the animation starts here
    { key: 'j', hold: 1.5 },                       // 'Enter', 'Shift+Tab', 'Up', 'PageDown', 'Ctrl+C', 'Alt+x', 'j', ['j', 'j']
    { wheel: { col: 149, row: 11, down: 4 }, hold: 1.5 },   // SGR 1006 wheel; up: n scrolls up
    { click: { col: 20, row: 9, button: 'left' } },          // SGR 1006 press + release
    { input: 'raw text', hold: 2 },                // raw bytes, when nothing else fits
  ],
  outputs: [                                       // one take, several renders; or format/at/start for one
    { format: 'png', at: 0.3 },                    // dashboard.png, 0.3 s after startCapture
    { suffix: '-navigation', format: 'webp' },     // dashboard-navigation.webp, from startCapture to the end
    { name: 'dashboard-clip', format: 'mp4', fps: 30 },
  ],
} } };
```

A step runs `waitFor` (all strings on screen, else it fails after `timeout`, 15 s by default, showing the screen), then `startCapture`, then its one action (`key`, `wheel`, `click` or `input`), then `hold`. The take ends when the last step does: end on a `hold` to leave a reading pause. The command may exit first, as a printing command does: later `waitFor` and `hold` steps see its last screen, while an action after the exit, or a nonzero exit status, fails the capture. Each `waitFor` is checked again on the saved take at the moment it was met. An output's name may not be another recipe's. An output's `at` and `start` count from `startCapture` (else from the take's beginning); a still defaults to the last screen, an animation to `startCapture` or else the application's first drawn screen. Other options: `fps` (4 by default), `fontSize`, `lineHeight`, `fontFamily`, `fontDir`.

Capture the recipe once (producing the configured outputs plus `out/screens/takes/dashboard.cast`), then re-render the saved take anytime without launching the application again:

```sh
screen-kit capture --config terminal.screen-kit.mjs --out out/screens

screen-kit render --input out/screens/takes/dashboard.cast --out demo.webp --fps 4
screen-kit render --input out/screens/takes/dashboard.cast --out still.png --at 4
screen-kit render --input out/screens/takes/dashboard.cast --out demo.mp4 --fps 30
```

---

## Documentation & Verification

- **Architecture & Contracts:** [`docs/SPEC.md`](docs/SPEC.md)
- **End-to-End Benchmarks:** [`docs/benchmarks.md`](docs/benchmarks.md)
- **Example Recipes:** [`examples/straylight.screen-kit.mjs`](examples/straylight.screen-kit.mjs), [`examples/data-grid.screen-kit.mjs`](examples/data-grid.screen-kit.mjs)
- **Verification Gate:** `bun run verify` runs the changelog and package-kit checks, `oxlint`, and the test suite in seven steps, in CI on Linux for every push and on macOS nightly; a lane check runs only the steps a change touches ([docs/agents/checks.md](docs/agents/checks.md)). Real browser tests are opt-in (`SCREEN_KIT_BROWSER_TESTS=1`).

## License

[MIT](LICENSE)
