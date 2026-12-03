# Implementation status

2026-11-05. The initial delivery created a private GitHub repository; the owner made it public on the same day. Registry publication and site media import remain separate actions.

Implemented:

- Browser screenshots: real input, explicit consumer preparation, readiness, URL/Storybook,
  catalog revisions, themes, crops, bands, composites and Display P3 preservation.
- Terminal capture: actual PTY, real keys/mouse, xterm screen assertions, complete process-group
  cleanup, reusable ANSI/input takes, PNG and animated lossless WebP.
- Browser recording and silent MP4/WebM export; saved terminal takes can be re-rendered without
  running their application. Measured output timing is recorded separately from requested timing.
- Capture manifests, source/recipe identity, take/artifact hashes, drift checks and review.
- Personal site migration: consumer-owned recipes, explicit preparation, local private package,
  immutable catalog sources, complete-run/import guards and site-owned media/pin integration.
- Slotfather navigation: historical queue, recorded workload metrics, active/waiting selection and moving history.
  Missing historical measurements are identified in the fixture rather than invented.

Acceptance evidence:

- Node tests drive real PTY input, validate navigation, verify failure reports and artifact
  tampering, replay casts without modifying them, and encode/decode actual video frames.
- Real browser tests cover delayed mount, actual input, crop/theme/ICC handling, preparation
  exactly once, intentionally opened content preservation and timed WebM recording.
- The website acceptance set is all 20 existing case recipes, including multi-theme and
  desktop/phone composite captures. Captures are temporary comparison artifacts, not imported.

## Independent review dispositions

The configured Anthropic reviewer was unavailable due to its weekly quota. Two blind passes
used separate fresh OpenAI contexts; reviewers did not edit files or run gates.

Spec pass (3 findings):

1. Sibling checkout dependency: fixed by a vendored private tarball and standalone install check.
2. Mutable current catalog stamped as a fixed revision: fixed by resolving then capturing the
   immutable release, with a real browser fixture regression.
3. Failed partial site capture importable: fixed by status/expected-selection evidence and
   complete-run guards before import.

Standards pass (6 findings, including the two catalog/report findings above):

1. Mutable catalog provenance: fixed as above.
2. TERM-ignoring descendant survives leader: reproduced and fixed with owned-group escalation;
   a real grandchild regression verifies cleanup.
3. Generic readiness changes consumer content: reproduced and fixed with explicit one-time
   consumer preparation; the opened-alert browser regression now passes.
4. Supported raw casts fail review: reproduced and fixed with asciicast structure/time checks;
   capture-to-review and tampered-event regressions cover it.
5. Out-of-order settle times can verify future content: reproduced and fixed by timestamp-order
   replay; the regression now rejects content absent at the asserted time.
6. Failed partial report: fixed as above.

One correction round was applied. No second reviewer pass was used to claim convergence.

## Edited-video, narration, and publishing increments

The subsequent edited-video tracks from [docs/SPEC.md](SPEC.md) are now implemented:

- **Renderer-neutral timeline & Remotion 4 renderer:** `timeline.json` v1 compilation and validation,
  stage/window chrome (`macos-inset`, `macos`, `browser`, `device`, `none`), camera choreography,
  screen-space overlays (cursor, click ripples, wheel/gesture indicators, keystroke pills, captions),
  fast preview contact sheets (`preview`), and headless Remotion 4 rendering (`render`) for
  `web-loop`, `youtube-master` (16:9), and `shorts` (9:16).
- **Display P3 video preservation:** end-to-end `colorSpace: 'p3'` across browser capture, frame-hold
  padding, Remotion stills/video export, and web bundles; real-browser acceptance remains opt-in
  via `SCREEN_KIT_BROWSER_TESTS=1`.
- **Narration, captions, and audio mix:** `narrate` (Gemini 2.5 Pro TTS and offline Kokoro fallback,
  frame-hold video padding, Whisper/Gemini/proportional forced word alignment, Netflix-validated
  `.srt`/`.vtt` and opt-in `--burn-captions`) and `audio-mix` (procedural UI SFX, music beds,
  voice ducking, and `ebur128` loudness verification).
- **Publishing & non-UI assets:** `publish` (self-contained web clip bundles and opt-in YouTube
  upload with `--dry-run`) and `asset` (opt-in Imagen / Gemini Image API for wallpapers and
  thumbnails only).
- **Automated video review:** duration/fps/cadence, freeze/black/gap checks, pixel-marker cursor
  verification (`--verify-cursor`), baseline diffs (`--baseline` / `--update-baselines`), and
  optional Gemini `--multimodal` review.
