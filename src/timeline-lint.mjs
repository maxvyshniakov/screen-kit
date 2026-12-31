import { cameraAffineMatrix, isLensActive } from './timeline.mjs';
import { computeCameraTransform } from './timeline-scene.mjs';
import { isFiniteNumber, isObject } from './internal/values.mjs';

const DEFAULT_MIN_SHOT_SECONDS = 2;
const DEFAULT_MAX_SHOT_SECONDS = 9;
const MAX_DRIFT_ZOOM = 1.25;
/** Largest drift across the screen, as a share of the camera's output width. */
const MAX_DRIFT_TRAVEL = 0.3;
const MIN_TILT_PITCH = 30;
const MAX_TILT_PITCH = 60;
const UPSAMPLING_WARN = 1.25;
const UPSAMPLING_ERROR = 2;
const MIN_CUE_SPACING = 0.06;
const MIN_CUE_CUT_DISTANCE = 0.1;
/** Absorbs floating-point noise, so a value exactly at a limit passes. */
const EPS = 1e-6;

const isPositive = (value) => isFiniteNumber(value) && value > 0;
const isTilted = (kf) => (kf.pitch ?? 0) !== 0 || (kf.yaw ?? 0) !== 0;

function isUsableKeyframe(kf, index, keyframes) {
  return (
    isObject(kf) &&
    [kf.t, kf.x, kf.y, kf.pitch ?? 0, kf.yaw ?? 0].every(isFiniteNumber) &&
    kf.t >= 0 &&
    isPositive(kf.zoom) &&
    (index === 0 || kf.t >= keyframes[index - 1]?.t)
  );
}

/**
 * Split keyframes into the shots a viewer sees. The camera rests on its first keyframe from 0 s and on
 * its last one until the take ends, so the outer shots reach that far. A shot that lasts no time (extra
 * keyframes at the time of a cut) is never on screen and is left out.
 */
function splitShots(keyframes, takeDuration) {
  const groups = [];
  for (const kf of keyframes) {
    const group = groups.at(-1);
    if (group && kf.t > group.at(-1).t) group.push(kf);
    else groups.push([kf]);
  }
  const shots = groups.map((group, i) => ({
    keyframes: group,
    start: i === 0 ? 0 : group[0].t,
    end: i === groups.length - 1 ? Math.max(group.at(-1).t, takeDuration ?? 0) : group.at(-1).t,
  }));
  const visible = shots.filter((shot) => shot.end > shot.start);
  return visible.length > 0 ? visible : shots.slice(-1);
}

/** On-screen length of the stage move `(dx, dy)` as framed by `kf`; a tilt shortens it. */
function screenTravel(kf, dx, dy) {
  const [a, b, c, d] = cameraAffineMatrix(kf);
  return Math.hypot(a * dx + c * dy, b * dx + d * dy);
}

/**
 * The largest zoom ratio and on-screen travel between any two keyframes of a shot. Travel is measured in
 * the framing that shows it larger, so a shot and its reverse drift equally far.
 */
function measureDrift(keyframes) {
  let zoom = 1;
  let travel = 0;
  keyframes.forEach((a, i) => {
    for (const b of keyframes.slice(i + 1)) {
      zoom = Math.max(zoom, b.zoom / a.zoom, a.zoom / b.zoom);
      const move = [b.x - a.x, b.y - a.y];
      travel = Math.max(travel, screenTravel(a, ...move), screenTravel(b, ...move));
    }
  });
  return { zoom, travel };
}

/**
 * Times that cover a shot's closest framing: every keyframe in it, and the middle between neighbours. The
 * portrait track may cut inside the shot, and at a cut the sampler only sees the later side, so the moment
 * just before each portrait keyframe counts too.
 */
function shotSampleTimes(shot, isLast, camera) {
  const lastVisible = isLast ? shot.end : Math.max(shot.start, shot.end - EPS);
  const inside = [
    ...shot.keyframes.map((kf) => kf.t),
    ...(camera.verticalKeyframes ?? []).flatMap((kf) => [kf.t - EPS, kf.t]),
  ]
    .filter((t) => t > shot.start && t < lastVisible);
  const times = [shot.start, ...inside, lastVisible].sort((a, b) => a - b);
  return times.flatMap((t, i) => (i === 0 ? [t] : [(times[i - 1] + t) / 2, t]));
}

/** What is missing to compute the upsampling of the timeline, or `null` when it can be computed. */
function findGeometryGap({ take, window: win, stage, camera, outputs }) {
  if (![take?.viewport?.width, take?.viewport?.height, take?.viewport?.deviceScaleFactor].every(isPositive)) {
    return 'take.viewport needs a positive width, height and deviceScaleFactor';
  }
  if (![win?.x, win?.y].every(isFiniteNumber) || ![win?.width, win?.height].every(isPositive)) {
    return 'window needs x, y and a positive width and height';
  }
  if (![stage?.width, stage?.height].every(isPositive)) return 'stage needs a positive width and height';
  if (![camera.outputWidth, camera.outputHeight].every(isPositive)) {
    return 'camera needs a positive outputWidth and outputHeight';
  }
  if (outputs !== undefined && !(Array.isArray(outputs) && outputs.every((o) => [o?.width, o?.height].every(isPositive)))) {
    return 'outputs must be an array of outputs with a positive width and height';
  }
  const vertical = camera.verticalKeyframes;
  if (vertical !== undefined && !(Array.isArray(vertical) && vertical.every(isUsableKeyframe))) {
    return 'camera.verticalKeyframes has a malformed keyframe';
  }
  return null;
}

function lintUpsampling(report, timeline, shots) {
  const { take, camera } = timeline;
  const outputs = timeline.outputs?.length
    ? timeline.outputs
    : [{ id: 'camera', width: camera.outputWidth, height: camera.outputHeight }];
  shots.forEach((shot, shotIndex) => {
    const times = shotSampleTimes(shot, shotIndex === shots.length - 1, camera);
    for (const output of outputs) {
      let upsampling = 0;
      for (const t of times) {
        // The renderer's own transform, so letterboxing and portrait reframing count. `effectiveScale` is
        // in output px per stage px; pitch only ever squeezes the picture, so it needs no more source px.
        const state = computeCameraTransform(camera, t, output.width, output.height, timeline);
        const visibleStageWidth = state.logicalWidth / state.effectiveScale;
        const visibleCssWidth = (visibleStageWidth / timeline.window.width) * take.viewport.width;
        upsampling = Math.max(upsampling, state.logicalWidth / (visibleCssWidth * take.viewport.deviceScaleFactor));
      }
      if (upsampling <= UPSAMPLING_WARN + EPS) continue;
      const level = upsampling > UPSAMPLING_ERROR + EPS ? 'error' : 'warn';
      const limit = level === 'error' ? UPSAMPLING_ERROR : UPSAMPLING_WARN;
      report(
        level,
        'upsampling',
        `shot ${shotIndex + 1} enlarges the take ${upsampling.toFixed(2)}x on output "${output.id}" (${output.width}x${output.height}); keep it at or under ${limit}x with a higher deviceScaleFactor or a lower zoom`,
        { t: shot.start, shotIndex }
      );
    }
  });
}

function lintShots(report, camera, shots, { minShotSeconds, maxShotSeconds }) {
  shots.forEach((shot, shotIndex) => {
    const name = `shot ${shotIndex + 1}`;
    const at = { t: shot.start, shotIndex };
    const length = shot.end - shot.start;
    if (length < minShotSeconds - EPS || length > maxShotSeconds + EPS) {
      report('warn', 'held-shot', `${name} lasts ${length.toFixed(2)} s; a held shot lasts ${minShotSeconds} to ${maxShotSeconds} s`, at);
    }

    const { zoom, travel } = measureDrift(shot.keyframes);
    if (zoom > MAX_DRIFT_ZOOM + EPS) {
      report('warn', 'drift', `${name} zooms by ${zoom.toFixed(2)}x; a drift stays within ${MAX_DRIFT_ZOOM}x`, at);
    }
    const maxTravel = camera.outputWidth * MAX_DRIFT_TRAVEL;
    if (travel > maxTravel + EPS) {
      report('warn', 'drift', `${name} travels ${travel.toFixed(0)} px on screen; a drift stays within ${maxTravel.toFixed(0)} px`, at);
    }

    const tilted = shot.keyframes.filter(isTilted);
    const badAngle = tilted.find((kf) => {
      const pitch = Math.abs(kf.pitch ?? 0);
      return pitch < MIN_TILT_PITCH || pitch > MAX_TILT_PITCH;
    });
    if (badAngle) {
      report('warn', 'angle', `${name} is pitched ${badAngle.pitch ?? 0} degrees; a tilted view sits between ${MIN_TILT_PITCH} and ${MAX_TILT_PITCH}`, at);
    }
    if (tilted.length > 0 && isLensActive(camera.lens) && !(Array.isArray(camera.lens.focus) && camera.lens.focus.length > 0)) {
      report('error', 'focus', `${name} is tilted under a lens that has no focus keyframe`, at);
    }
  });

  const angles = new Set(
    shots.slice(1, -1).flatMap((shot) => shot.keyframes.map((kf) => `${kf.pitch ?? 0}/${kf.yaw ?? 0}`))
  );
  if (angles.size > 1) {
    report('warn', 'one-angle', `the shots between the first and the last use ${angles.size} angles (pitch/yaw ${[...angles].join(', ')}); they share one`);
  }
}

function lintCues(report, cues, cuts) {
  // A muted cue makes no sound, so it cannot crowd another one or land on a cut.
  const sorted = cues.filter((cue) => cue.volume !== 0).sort((a, b) => a.t - b.t);
  sorted.forEach((cue, i) => {
    const previous = sorted[i - 1];
    // Typed characters arrive about every 65 ms and read as one sound.
    const typing = previous?.cue === 'type' && cue.cue === 'type';
    if (previous && !typing && cue.t - previous.t < MIN_CUE_SPACING - EPS) {
      report('warn', 'one-moment-one-sound', `cues "${previous.cue}" at ${previous.t} s and "${cue.cue}" at ${cue.t} s are less than ${MIN_CUE_SPACING * 1000} ms apart`, { t: cue.t });
    }
    const cut = cuts.find((t) => Math.abs(t - cue.t) < MIN_CUE_CUT_DISTANCE - EPS);
    if (cut !== undefined) {
      report('warn', 'no-sound-on-a-cut', `cue "${cue.cue}" at ${cue.t} s sits on the cut at ${cut} s`, { t: cue.t });
    }
  });
}

/**
 * Check a compiled timeline against the film grammar: shot length, drift, tilt, lens focus, sharpness and
 * sound spacing. Opt-in and advisory: nothing calls it during a render, and it never throws. A timeline too
 * malformed to judge gets an `invalid-timeline` error; `validateTimeline` says exactly what is wrong with it.
 *
 * @param {object} timeline
 * @param {{ minShotSeconds?: number, maxShotSeconds?: number }} [options]
 * @returns {{ ok: boolean, errors: object[], warnings: object[], issues: { level: 'error'|'warn', rule: string, message: string, t?: number, shotIndex?: number }[] }}
 */
export function lintTimeline(timeline, options = {}) {
  const issues = [];
  const report = (level, rule, message, where = {}) => issues.push({ level, rule, message, ...where });
  const invalid = (message) => report('error', 'invalid-timeline', message);

  const { minShotSeconds = DEFAULT_MIN_SHOT_SECONDS, maxShotSeconds = DEFAULT_MAX_SHOT_SECONDS } = options ?? {};
  const camera = timeline?.camera;
  const keyframes = camera?.keyframes;
  let shots = [];
  if (!Array.isArray(keyframes) || keyframes.length === 0 || !keyframes.every(isUsableKeyframe)) {
    invalid('camera.keyframes must be a non-empty array of { t, x, y, zoom } in time order');
  } else {
    const duration = timeline.take?.duration;
    shots = splitShots(keyframes, isPositive(duration) ? duration : undefined);
    lintShots(report, camera, shots, { minShotSeconds, maxShotSeconds });
    try {
      const gap = findGeometryGap(timeline);
      if (gap) invalid(`cannot check sharpness: ${gap}`);
      else lintUpsampling(report, timeline, shots);
    } catch (error) {
      // The camera sampler throws on what only `validateTimeline` checks, such as an unknown easing.
      invalid(`cannot check sharpness: ${error.message}`);
    }
  }

  const cues = timeline?.audio?.cues ?? [];
  if (Array.isArray(cues) && cues.every((cue) => isFiniteNumber(cue?.t))) {
    lintCues(report, cues, shots.slice(1).map((shot) => shot.start));
  } else {
    invalid('audio.cues must be an array of cues with a finite t');
  }

  const errors = issues.filter((issue) => issue.level === 'error');
  const warnings = issues.filter((issue) => issue.level === 'warn');
  return { ok: errors.length === 0, errors, warnings, issues };
}
