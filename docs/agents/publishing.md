# Publishing

## Branches

- Repository `maxvyshniakov/screen-kit`, public (owner-authorized 2026-11-05). Everyday destination: `dev`. `main`
  only for a release the owner asked for.
- Lanefather's `reference-transaction` hook (owned by `lanefather hooks sync`, along with `pre-push`; `package-kit hooks
  sync` owns only `commit-msg`) refuses local commits on `dev` and `main`: work on a lane
  ([orchestration](orchestration.md)).

## Gate

- The `pre-push` hook (`lanefather hooks sync`, invoking `lanefather hooks pre-push`) runs `lanefather verify` on each
  pushed commit in a clean worktree ([checks](checks.md#full-gate)). Do not run it by hand just before a push: the hook
  does.
- Release-mode verification (`--release`) is enforced by `.github/workflows/release-npm.yml` (`bun run verify --
  --release`) and `package-kit release-gate`.

## Push

- `lanefather promote <sha>` takes the landing lock, pushes that exact commit to `dev` and moves the local branch.
- A release: `lanefather promote <release-sha> --ship` pushes it to `dev` and `main`, only with the owner's word.

## CI

- `.github/workflows/ci.yml` runs `bun run verify` and the changelog-entry check on Linux for pushes to `dev` and
  `main` and for pull requests, and blocks them. Follow the pushed SHA's run to its result:
  `gh run list -R maxvyshniakov/screen-kit --workflow ci.yml --commit <sha>`.
- `.github/workflows/macos.yml` runs the same gate on macOS every night from `dev`, the default branch, and on demand:
  `gh workflow run macos.yml -R maxvyshniakov/screen-kit --ref <branch>`. It blocks nothing. A red run in "Verify" is a
  defect to fix; a run cancelled with no steps after 15 minutes only found no hosted runner.

## Release

- Owner's explicit authorization for each npm publish.
- No push waits for macOS: look at the last nightly run first (`gh run list -R maxvyshniakov/screen-kit --workflow
  macos.yml -L 1`).
- Cut the version on a lane: `bun run release <patch|minor|major>` moves `## Unreleased` into the new version in
  `CHANGELOG.md` and sets `package.json`. Land, then `promote --ship`.
- Publish from CI: `gh workflow run release-npm.yml -R maxvyshniakov/screen-kit --ref main` (npm trusted publishing,
  OIDC, with provenance). Never `npm publish` from this Mac.

## Install

- Consumers pin an exact version. A local unpublished tarball may be vendored by a consumer with its source digest
  and archive hash.

## Report

- The pushed SHA, its CI result, and for a release the published version and the workflow run link.

## Media publishing and non-UI assets

- `screen-kit publish --target web` exports a local, self-contained web bundle (VP9/AV1 WebM, H.264 MP4, WebP poster,
  `embed.html`, and a `bundle.json` provenance manifest).
- `screen-kit publish --target youtube` is opt-in and never invoked by `capture`, `render` or `run`. `--dry-run`
  validates metadata, captions and thumbnail locally; a live upload needs the owner's explicit authorization and an
  OAuth token (`YOUTUBE_ACCESS_TOKEN`). The YouTube Data API v3 cannot upload extra audio-language tracks: add them in
  YouTube Studio.
- `screen-kit asset --kind thumbnail|wallpaper` (Imagen / Gemini Image API via `x-goog-api-key`) is opt-in, for non-UI
  assets only (stage wallpapers, YouTube thumbnails, covers), and never synthesizes UI frames.
