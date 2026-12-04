# Browser take capture gaps (2026-12-04, #27)

Question: why do 60 fps Display P3 Data Grid takes (quality mode, 1440 × 810 at DPR 2) fail
review with "Raw capture gap failure", and did 0.3.0 regress the capture?

Answer: **no regression, and the capture keeps every painted frame.** The check counted time in
which the page painted nothing. Tab capture and CDP screencast are both damage-driven: no paint,
no frame.

Setup: owner's Mac (120 Hz display), Chrome for Testing 159.0.8154.6, machine load 17–30 from
other work even under `slotfather run -n all`. All rows are **[probe]** runs with scripts kept
outside the repository.

| Evidence | Result |
| --- | --- |
| 0.2.2 (screencast) vs 0.3.0 (tab-capture, screencast), resize | rawFps 22.3 / 22.4 / 21.4; 12 / 8 / 17 active-motion gaps: same |
| Published resize loop, captured 2026-12-03 from a pre-release tab-capture tree | rawFps 23.4, 8 active-motion gaps, max 231 ms; its run had already failed review |
| Gap check code (`computeRawCaptureStats`, active-motion windows, review) | identical in 0.2.2 and 0.3.0 |
| Page `requestAnimationFrame` during drags | 117–120 Hz: the main thread keeps up |
| Column widths per frame during resize drags | first change 150–200 ms after each drag window opens; then 39–53 changes per second |
| New frames in the take per drag window vs width changes | 22 vs 14, 40 vs 30, 26 vs 25: capture ≥ paints |
| Synthetic page changing every frame, `getDisplayMedia` at 2880 × 1620 | 59.8–60.3 fps delivered, 0–5 gaps in 3 s; recorder packets match |
| CDP screencast, same page, DPR 2 | 43–57 fps with 18–31 gaps (JPEG/PNG encode per frame) |
| `MediaStreamTrack.stats` on the captured track | present in Chrome 159: totalFrames, discardedFrames, deliveredFrames |

Findings:
- The active-motion windows come from the input schedule: a drag's whole duration from before
  `pointerdown`. A drag opens with ~45 ms of press, then minimum-jerk samples under 1 px each, and
  the Data Grid starts resizing only past its activation distance. Nothing new is painted, so no
  frame arrives, and the check reported 100–230 ms gaps.
- Mid-drag, the capture has no gaps; the Data Grid itself paints resize steps at ~40–50 Hz.
- Chrome reports what it lost: frames the capture produced but discarded, and delivered frames
  the encoder never wrote. With the fix, resize and pinning report 0 dropped frames of 109 and 209.
- Screencast at DPR 2 does drop painted frames on this machine; it has no such counters, so its
  takes keep the gap heuristic.
- The recorder's encoder does lose painted frames on this machine: across the eight Data Grid
  recipes, delivered minus encoded frames was 0–2 per take (overflow-snap 1–2, scroll 1, reorder
  0–3) and 10–28 for quick-find. Capture discards were 0 in every take. The takes ended with the page idle, so these are not frames cut off
  at stop. Chromium's MediaRecorder discards a frame when about 10 are already queued in the
  encoder, so each loss marks an encoder stall of roughly 170 ms. They count as drops. The count is
  a lower bound: frames the recorder encodes between `start()` and its `start` event are not in
  the delivered count.
