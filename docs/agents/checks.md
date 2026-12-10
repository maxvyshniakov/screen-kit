# Checks

## Focused
- One test file: `node --test test/<name>.test.mjs`; one test: add `--test-name-pattern "<title>"`.
- One gate step: `node scripts/run-tests.mjs <step>` (steps in [scripts/test-groups.mjs](../../scripts/test-groups.mjs)).
- Lint: `bun run lint` (oxlint, [.oxlintrc.json](../../.oxlintrc.json): the correctness rules of the eslint, unicorn,
  oxc, node, promise and import plugins; test files may reach a module namespace by a computed name).
- Changelog: `bun run check:changelogs` (format and versions); each commit's entry or `Changelog: none` trailer:
  `bunx package-kit check-changelog-entries origin/dev..HEAD` (the commit-msg hook, and CI for the pushed range). Kit drift (managed hooks, workflow pins): `bun run check:kit`.
- Terminal tests run real PTY applications and verify screen expectations and cleanup. Video tests encode and decode
  real files.
- macOS runs only nightly in CI, so code that depends on the platform (`ps` and `osascript` output, paths, the PTY)
  takes it as an input and gets a test with fake macOS input that also runs on Linux.

## Full gate
- Declarative verification lives in [.lanefather.toml](../../.lanefather.toml) `[[checks.steps]]`: first the cheap tier
  (`changelogs`, `kit`, `lint`, `gate-tests`), then six test steps (`terminal-tests`, `browser-tests`, `pipeline-tests`,
  `narration-tests`, `review-tests`, `render-tests`). `lanefather verify` leases two slots through Slotfather and runs
  up to two steps in parallel (`pipeline-tests`, `narration-tests`, `review-tests`, and `render-tests` drive Chromium,
  Remotion, and encoders; four at once starve Chromium until a Remotion page load times out). The pre-push hook
  (`lanefather hooks pre-push`) runs `lanefather verify` on each pushed commit in a clean worktree; run it by hand only
  to reproduce a hook failure.
- `bun run verify` runs [scripts/verify.mjs](../../scripts/verify.mjs) (used by CI, on Linux for every push and on
  macOS nightly ([publishing](publishing.md#ci)), and `package-kit release-gate`): it
  runs the same cheap-tier-first sequence under a two-slot Slotfather lease when `slotfather` is installed locally, or
  sequentially on CI without Slotfather.
- A lane check (`lanefather check <id>`, via `lanefather verify` and `.lanefather.toml` `[[checks.steps]]`) runs the
  steps whose inputs the lane's diff touches. A test step's inputs are its test files and everything they reach in the
  code ([scripts/step-inputs.mjs](../../scripts/step-inputs.mjs)): imports, dynamic imports, `new URL(...)` and path
  segments such as `join(REPO_ROOT, 'src', 'cli.mjs')`. Most of `src/` reaches most of the rest through `run.mjs`, so a
  source change still runs most steps; a test, fixture, example or doc change runs its own. `package.json`,
  `bun.lock` and `scripts/run-tests.mjs` run everything; a tracked path no step owns and no `[checks] inert` glob names
  runs everything too. [test/verify-steps.test.mjs](../../test/verify-steps.test.mjs) keeps that true: a new file either
  belongs to a step or is named in `inert`.

### Gate times
Measured on the owner's Mac, 2026-11-24: `bun run verify` 129 s under a two-slot lease; all files four at a time, 92 s. Per file: render-timeline 69 s,
review-video 51 s, narration 40 s, benchmark-pipeline 30 s, living-docs 27 s, audio-mix 9 s, terminal 7 s, the rest
under 5 s each. `.lanefather.toml` gives the render and pipeline steps (over a minute) a two-slot floor. Re-measure
with `node --test --test-concurrency=4 --test-reporter=tap test/*.test.mjs` after adding a slow test, and move files
between groups to keep them even.

## Heavy checks
- Captures, encoders and Remotion renders take a machine slot: `slotfather run -n 1 --label "<task or ticket> <what it
  does>" -- <command>` (two slots for `bun run verify`). The label is required.
- Never wrap `lanefather check`, `land` or `promote`, nor the pre-push hook, in `slotfather run --`: they lease their
  own slots.
- Performance measurements take every slot.

## Browser and visual
- Real browser acceptance: `slotfather run -n 1 --label "<task> browser acceptance" -- env SCREEN_KIT_BROWSER_TESTS=1
  node --test test/browser.test.mjs test/benchmark-pipeline.test.mjs test/architecture-seams.test.mjs`. The tests own
  a local fixture server and isolated browser sessions. Production browser acceptance also includes all of the
  personal site's `config/screens.json` recipes, with comparison artifacts retained outside the repository. P3 still
  verification checks actual encoded primaries and ICC profiles, not just a metadata tag.
- P3 video playback is checked only here, not in the gate: the "S3 unified Remotion session" test's `<video>`
  subtests skip without `SCREEN_KIT_BROWSER_TESTS=1`, because CI runners often render that frame black. The P3 render
  uses `REMOTION_BROWSER_EXECUTABLE`, else `SCREEN_KIT_CHROMIUM_PATH`, else Playwright's Chrome for Testing from its
  cache, else Remotion's headless shell: point one of the first two at a Chromium that decodes the H.264 fixture.
- Terminal pictures: capture the recipe (`screen-kit capture --config <file> --out <dir>`) and look at the PNG and a
  contact sheet of the WebP's frames; pictures go to a scratch directory, never into the repository. The
  `browser-verify` skill covers engine behaviour on this Mac.

## Pins
- `@maxvyshniakov/package-kit` 2.0.0 and `oxlint` 1.94.0, exact: the managed hooks and workflow references must match
  the kit, and a lint upgrade may add findings. Upgrade each on its own, with its findings fixed in the same commit.
- `@xterm/headless` 6.0.0: terminal rendering reads its cell API and two internals (an OSC 8 link's underline flag,
  `src/internal/terminal-raster.mjs`); check both after an upgrade.

## Review
- Review checks fixture isolation, take provenance, process cleanup, source/version guards and packed consumer
  parity. Consumers own import, pins and publication; capture alone does not approve a changed picture or publish it.
- A terminal rendering change is reviewed with the pictures: before and after, at a fractional cell size.
