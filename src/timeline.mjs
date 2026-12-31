/**
 * Renderer-neutral timeline.json v1 schema, validator, compiler, and projection helpers.
 *
 * Coordinate spaces:
 * - Viewport space: CSS pixels of the recorded take (`[0..take.viewport.width, 0..take.viewport.height]`).
 *   Overlay anchor points (`cursor.samples`, `ripples`, `gestures`) stay in viewport space so
 *   post-capture edits to `camera` or `window` in `timeline.json` keep overlays aligned automatically.
 * - Stage space: logical composition canvas (`[0..stage.width, 0..stage.height]`).
 *   `window.{x, y, width, height}` locates the take's viewport content rectangle on the stage;
 *   frame chrome (`macos`, `browser`, `device`) renders around the content rectangle within stage padding.
 *   `camera.keyframes[].{x, y}` is the camera center in stage space.
 * - Screen space: output frame pixels (`[0..camera.outputWidth, 0..camera.outputHeight]`).
 *   Overlays are projected via `projectViewportToScreen(x, y, timeline, t)` and drawn at constant size.
 */

export const TIMELINE_VERSION = 1;
export const EVENT_TRACK_VERSION = 1;

export const CAPTURE_MODES = ['quality', 'headless'];
export const COLOR_SPACES = ['srgb', 'p3'];
export const WINDOW_FRAMES = ['none', 'macos', 'macos-inset', 'browser', 'device'];
export const BACKGROUND_TYPES = ['solid', 'gradient', 'image'];
export const IMAGE_FITS = ['cover', 'contain', 'fill'];
export const CAMERA_EASINGS = [
  'linear',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'sine-in-out',
  'quint-in-out',
  'expo-out',
  'smoothstep',
  'hold',
];
export const CURSOR_STYLES = ['macos', 'pointer', 'dot', 'ring', 'finger'];
/** Input devices a browser take can drive: `mouse` (default) or `touch` (phone emulation). */
export const TAKE_INPUTS = ['mouse', 'touch'];
export const POINTER_TYPES = ['mouse', 'touch'];
/** Seconds a lifted finger stays on screen while it fades out. */
export const TOUCH_LIFT_DURATION = 0.2;
export const MOUSE_BUTTONS = ['left', 'right', 'middle'];
export const GESTURE_KINDS = ['wheel', 'scroll', 'pinch', 'pan', 'swipe', 'drag', 'touch'];
export const OUTPUT_FORMATS = ['mp4', 'webm', 'png', 'webp'];
export const SAFE_OUTPUT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
export const AUDIO_TRACK_KINDS = ['narration', 'sfx', 'music', 'master'];
/** Procedural UI sound timbres (`audio.timbre`). */
export const AUDIO_TIMBRES = ['wood', 'glass', 'synth'];
/** Semantic UI sound cues (`audio.cues[].cue`, step-level `sound`). */
export const AUDIO_CUES = [
  'tap',
  'type',
  'select',
  'toggle',
  'open',
  'close',
  'success',
  'warning',
  'error',
  'notify',
  'loading',
];
export const AUDIO_CUE_EMPHASES = ['subtle', 'normal', 'strong'];
/** `source` keeps the take's colours; `mono` renders the whole frame in greyscale. */
export const STAGE_COLORS = ['source', 'mono'];
export const MAX_CAMERA_PITCH = 80;
export const MAX_CAMERA_YAW = 180;
/** Largest `audio.cues[].pitch` shift, in semitones either way. */
export const MAX_CUE_PITCH = 24;
/** Optical lens defaults: blur px per px of distance, sharp half-band (px), near-side factor, axis (`auto` or deg). */
export const DEFAULT_LENS_BLUR = 0.05;
export const DEFAULT_LENS_BAND = 150;
export const DEFAULT_LENS_NEAR = 0.85;
export const DEFAULT_LENS_ANGLE = 'auto';
export const MIN_LENS_NEAR = 0.05;
export const STEP_CAMERA_FOCUSES = ['target', 'pointer', 'window'];
export const DEFAULT_STEP_CAMERA_LEAD = 1.3;
export const DEFAULT_STEP_CAMERA_HOLD = 0.35;
export const DEFAULT_STEP_CAMERA_EASING = 'sine-in-out';
export const DEFAULT_PORTRAIT_ASPECT_RATIO = 9 / 16;

const EVENT_TYPES = new Set([
  'pointermove',
  'pointerdown',
  'pointerup',
  'wheel',
  'gesture',
  'drag',
  'key',
  'step',
]);
const WHEEL_PHASES = new Set([
  'began',
  'changed',
  'stationary',
  'ended',
  'cancelled',
  'mayBegin',
  'maybegin',
  'none',
]);
const KEY_ACTIONS = new Set(['press', 'down', 'up']);
const VALID_MODIFIERS = new Set(['Meta', 'Control', 'Alt', 'Shift']);
const EASING_ALIASES = {
  linear: 'linear',
  'ease-in': 'ease-in',
  easeIn: 'ease-in',
  'ease-out': 'ease-out',
  easeOut: 'ease-out',
  'ease-in-out': 'ease-in-out',
  easeInOut: 'ease-in-out',
  'sine-in-out': 'sine-in-out',
  sineInOut: 'sine-in-out',
  'quint-in-out': 'quint-in-out',
  quintInOut: 'quint-in-out',
  'expo-out': 'expo-out',
  expoOut: 'expo-out',
  smoothstep: 'smoothstep',
  hold: 'hold',
  step: 'hold',
};

const MODIFIER_SYMBOLS = {
  Meta: '⌘',
  Command: '⌘',
  Cmd: '⌘',
  Control: '⌃',
  Ctrl: '⌃',
  Alt: '⌥',
  Option: '⌥',
  Shift: '⇧',
};

const KEY_LABELS = {
  Enter: '↩',
  Return: '↩',
  Escape: 'Esc',
  Esc: 'Esc',
  Backspace: '⌫',
  Delete: '⌦',
  Tab: '⇥',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  ' ': 'Space',
  Space: 'Space',
};

const SELECT_CUE_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Enter',
  'Return',
  'Tab',
  ' ',
  'Space',
]);
/** Micro-variation cycled over typed characters so a typed word does not sound like one repeated sample. */
const TYPE_CUE_PITCHES = [0, 0.7, -0.5, 0.4];
const TYPE_CUE_PANS = [-0.1, 0.06, -0.04, 0.1];

const EPS = 1e-6;
const BOUND_SAMPLE_SUBDIVISIONS = 16;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPositiveNumber = (value) => isFiniteNumber(value) && value > 0;
const isNonNegativeNumber = (value) => isFiniteNumber(value) && value >= 0;
const isPositiveInteger = (value) => Number.isInteger(value) && value > 0;
const isNonNegativeInteger = (value) => Number.isInteger(value) && value >= 0;
const isCueVolume = (value) => isNonNegativeNumber(value) && value <= 2;
const normalizeZero = (value) => (Object.is(value, -0) ? 0 : value);
const roundTime = (value) => normalizeZero(Math.round(value * 1e6) / 1e6);

/** Evaluate a named camera easing curve at progress `u` in `[0, 1]`. */
export function applyEasing(easing, u) {
  const clamped = u <= 0 ? 0 : u >= 1 ? 1 : u;
  switch (easing) {
    case 'linear':
      return clamped;
    case 'ease-in':
      return clamped * clamped * clamped;
    case 'ease-out':
      return 1 - (1 - clamped) ** 3;
    case 'ease-in-out':
      return clamped < 0.5 ? 4 * clamped * clamped * clamped : 1 - ((-2 * clamped + 2) ** 3) / 2;
    case 'sine-in-out':
      return normalizeZero(-(Math.cos(Math.PI * clamped) - 1) / 2);
    case 'quint-in-out':
      return clamped < 0.5 ? 16 * clamped ** 5 : 1 - ((-2 * clamped + 2) ** 5) / 2;
    case 'expo-out':
      return clamped >= 1 ? 1 : 1 - 2 ** (-10 * clamped);
    case 'smoothstep':
      return clamped * clamped * (3 - 2 * clamped);
    case 'hold':
      return clamped < 1 ? 0 : 1;
    default:
      throw Error(`Unsupported camera easing: ${String(easing)}`);
  }
}

/**
 * Binary-search a sorted array of timed records (`item.t` monotonically non-decreasing)
 * and return the rightmost index `i` where `items[i].t <= t` (or `-1` if `items` is empty
 * or `t < items[0].t`). Preserves exact right-continuous cut behavior on duplicate timestamps.
 */
export function findUpperBoundIndex(items, t) {
  if (!Array.isArray(items) || items.length === 0) return -1;
  if (t < items[0].t) return -1;
  let lo = 0;
  let hi = items.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (items[mid].t <= t) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

const isTilted = (sample) => (sample?.pitch ?? 0) !== 0 || (sample?.yaw ?? 0) !== 0;

/**
 * Opacity of the camera shot (the keyframes between two cuts) active at `t`. `fadeIn` belongs to
 * the keyframe that opens the shot, `fadeOut` to the keyframe that closes it.
 */
function sampleShotFade(keyframes, index, t) {
  let first = Math.max(0, index);
  while (first > 0 && keyframes[first - 1].t < keyframes[first].t) first -= 1;
  let last = Math.max(0, index);
  while (last + 1 < keyframes.length && keyframes[last + 1].t > keyframes[last].t) last += 1;

  const start = keyframes[first].t;
  const end = keyframes[last].t;
  const fadeIn = keyframes[first].fadeIn ?? 0;
  const fadeOut = keyframes[last].fadeOut ?? 0;
  const inOpacity = fadeIn > 0 ? applyEasing('ease-out', (t - start) / fadeIn) : 1;
  const outOpacity =
    fadeOut > 0 && end > start ? 1 - applyEasing('ease-in-out', (t - (end - fadeOut)) / fadeOut) : 1;
  return inOpacity * outOpacity;
}

/**
 * Sample the camera state `{ x, y, zoom, pitch, yaw, fadeOpacity }` at timestamp `t` (seconds).
 * For segment `[keyframes[i], keyframes[i + 1]]`, `keyframes[i + 1].easing` governs the
 * transition arriving at `keyframes[i + 1]`. Coincident timestamps act as right-continuous cuts.
 * Zoom interpolates geometrically, so a push-in moves at an even perceived speed.
 */
export function sampleCamera(camera, t) {
  if (!isObject(camera) || !Array.isArray(camera.keyframes) || camera.keyframes.length === 0) {
    throw Error('camera must have at least one keyframe');
  }
  if (!isFiniteNumber(t)) throw Error('sampleCamera requires a finite timestamp t');

  const { keyframes } = camera;
  const index = findUpperBoundIndex(keyframes, t);
  const from = keyframes[Math.max(0, index)];
  const to = index >= 0 ? keyframes[index + 1] : undefined;
  const factor =
    !to || from.t === t || to.t === from.t ? 0 : applyEasing(to.easing, (t - from.t) / (to.t - from.t));
  const mix = (a, b) => normalizeZero(factor === 0 ? a : a + (b - a) * factor);
  return {
    x: mix(from.x, to?.x),
    y: mix(from.y, to?.y),
    zoom: factor === 0 ? from.zoom : from.zoom * (to.zoom / from.zoom) ** factor,
    pitch: mix(from.pitch ?? 0, to?.pitch ?? 0),
    yaw: mix(from.yaw ?? 0, to?.yaw ?? 0),
    fadeOpacity: sampleShotFade(keyframes, index, t),
  };
}

/**
 * The 2x2 part `[a, b, c, d]` of the camera's CSS `matrix(a, b, c, d, tx, ty)` for a camera sample
 * or keyframe. The stage plane is turned by `yaw` in its own plane, then tipped back by `pitch`,
 * without perspective: parallel edges stay parallel and the browser rasterizes at full scale.
 */
export function cameraAffineMatrix({ zoom, pitch = 0, yaw = 0 }) {
  const tip = Math.cos((pitch * Math.PI) / 180);
  const cg = Math.cos((yaw * Math.PI) / 180);
  const sg = Math.sin((yaw * Math.PI) / 180);
  return [zoom * cg, zoom * sg * tip, -zoom * sg, zoom * cg * tip].map(normalizeZero);
}

/**
 * Angle, in degrees clockwise, at which the camera shows the stage's horizontal rows on screen: `yaw`
 * turns them and `pitch` flattens the turn.
 */
export function cameraRowAngle(sample) {
  const [a, b] = cameraAffineMatrix(sample);
  return normalizeZero((Math.atan2(b, a) * 180) / Math.PI);
}

/** Half width and height, in stage px, of the box around everything the output frame shows. */
function cameraVisibleHalfExtents(sample, outputWidth, outputHeight) {
  if (!isTilted(sample)) {
    return { halfW: outputWidth / (2 * sample.zoom), halfH: outputHeight / (2 * sample.zoom) };
  }
  // The extreme output corners mapped through the inverse matrix.
  const [a, b, c, d] = cameraAffineMatrix(sample).map(Math.abs);
  const det = sample.zoom ** 2 * Math.cos((sample.pitch ?? 0) * (Math.PI / 180));
  return {
    halfW: (d * outputWidth + c * outputHeight) / (2 * det),
    halfH: (b * outputWidth + a * outputHeight) / (2 * det),
  };
}

/**
 * Compute the visible camera rectangle in stage coordinates at a sample or timestamp `t`. For a
 * tilted camera this is the bounding box of the four output corners mapped back onto the stage, so
 * the box is inside the stage exactly when all four corners are.
 */
export function cameraViewportRect(camera, sampleOrTime) {
  const sample = typeof sampleOrTime === 'number' ? sampleCamera(camera, sampleOrTime) : sampleOrTime;
  const { halfW, halfH } = cameraVisibleHalfExtents(sample, camera.outputWidth, camera.outputHeight);
  const width = halfW * 2;
  const height = halfH * 2;
  const left = normalizeZero(sample.x - halfW);
  const top = normalizeZero(sample.y - halfH);
  return {
    left,
    top,
    right: normalizeZero(left + width),
    bottom: normalizeZero(top + height),
    width: normalizeZero(width),
    height: normalizeZero(height),
  };
}

/**
 * Compute the maximum stage-space `(width, height)` rectangle matching `aspectRatio`
 * (default 9:16) that fits strictly inside `stage`.
 */
export function portraitBaseDimensions(stage, aspectRatio = DEFAULT_PORTRAIT_ASPECT_RATIO) {
  if (!isObject(stage) || !isPositiveNumber(stage.width) || !isPositiveNumber(stage.height)) {
    throw Error('stage must have positive width and height');
  }
  if (!isPositiveNumber(aspectRatio)) {
    throw Error('aspectRatio must be a positive finite number');
  }
  const height = Math.min(stage.height, stage.width / aspectRatio);
  const width = height * aspectRatio;
  return {
    width: normalizeZero(width),
    height: normalizeZero(height),
  };
}

/** Sample the cursor overlay in viewport coordinates at timestamp `t`, or `null` if unavailable. */
export function sampleCursor(cursor, t) {
  if (!isObject(cursor) || !cursor.enabled || !Array.isArray(cursor.samples) || cursor.samples.length === 0) {
    return null;
  }
  if (!isFiniteNumber(t)) throw Error('sampleCursor requires a finite timestamp t');

  const { samples } = cursor;
  if (t < samples[0].t) {
    const first = samples[0];
    return { x: normalizeZero(first.x), y: normalizeZero(first.y), pressed: first.pressed, visible: first.visible };
  }
  const last = samples[samples.length - 1];
  if (t >= last.t) {
    return { x: normalizeZero(last.x), y: normalizeZero(last.y), pressed: last.pressed, visible: last.visible };
  }

  const index = findUpperBoundIndex(samples, t);
  const from = samples[index];
  const to = samples[index + 1];
  if (!to || from.t === t || to.t === from.t) {
    return { x: normalizeZero(from.x), y: normalizeZero(from.y), pressed: from.pressed, visible: from.visible };
  }

  const u = (t - from.t) / (to.t - from.t);
  return {
    x: normalizeZero(from.x + (to.x - from.x) * u),
    y: normalizeZero(from.y + (to.y - from.y) * u),
    pressed: from.pressed,
    visible: from.visible,
  };
}

/** Project a point in take viewport space into stage coordinates. */
export function projectViewportToStage(x, y, timeline) {
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
    throw Error('projectViewportToStage requires finite x and y coordinates');
  }
  const viewport = timeline?.take?.viewport;
  const win = timeline?.window;
  if (!viewport || !isPositiveNumber(viewport.width) || !isPositiveNumber(viewport.height)) {
    throw Error('timeline.take.viewport must have positive width and height');
  }
  if (!win || !isFiniteNumber(win.x) || !isFiniteNumber(win.y) || !isPositiveNumber(win.width) || !isPositiveNumber(win.height)) {
    throw Error('timeline.window must have valid x, y, width, and height');
  }
  return {
    x: normalizeZero(win.x + (x / viewport.width) * win.width),
    y: normalizeZero(win.y + (y / viewport.height) * win.height),
  };
}

/**
 * Project a point in take viewport space into screen (output frame) coordinates at time `t`.
 * Shared by the Remotion renderer and automated video review cursor checks.
 */
export function projectViewportToScreen(x, y, timeline, t) {
  const stagePoint = projectViewportToStage(x, y, timeline);
  const camera = timeline?.camera;
  if (!camera || !isPositiveNumber(camera.outputWidth) || !isPositiveNumber(camera.outputHeight)) {
    throw Error('timeline.camera must have positive outputWidth and outputHeight');
  }
  const sample = sampleCamera(camera, t);
  const [a, b, c, d] = cameraAffineMatrix(sample);
  const dx = stagePoint.x - sample.x;
  const dy = stagePoint.y - sample.y;
  return {
    x: normalizeZero(a * dx + c * dy + camera.outputWidth / 2),
    y: normalizeZero(b * dx + d * dy + camera.outputHeight / 2),
  };
}

function checkCameraBounds(pushIssue, path, label, camera, stage, sample) {
  const rect = cameraViewportRect(camera, sample);
  if (
    rect.left < -EPS ||
    rect.top < -EPS ||
    rect.right > stage.width + EPS ||
    rect.bottom > stage.height + EPS
  ) {
    pushIssue(
      'CAMERA_OUT_OF_BOUNDS',
      path,
      `${label}: visible camera rect [${rect.left.toFixed(2)}..${rect.right.toFixed(2)}, ${rect.top.toFixed(2)}..${rect.bottom.toFixed(2)}] leaves stage [0..${stage.width}, 0..${stage.height}]`
    );
  }
}

/** Check the optional `pitch`, `yaw`, `fadeIn` and `fadeOut` of `keyframes[index]`. */
function checkKeyframeShotFields(pushIssue, prefix, keyframes, index) {
  const kf = keyframes[index];
  let ok = true;
  const fail = (field, message) => {
    ok = false;
    pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.${field}`, `${prefix}.${field} ${message}`);
  };
  for (const [field, limit] of [['pitch', MAX_CAMERA_PITCH], ['yaw', MAX_CAMERA_YAW]]) {
    if (kf[field] !== undefined && !(isFiniteNumber(kf[field]) && Math.abs(kf[field]) <= limit)) {
      fail(field, `must be between -${limit} and ${limit} degrees`);
    }
  }
  for (const field of ['fadeIn', 'fadeOut']) {
    if (kf[field] !== undefined && !isNonNegativeNumber(kf[field])) {
      fail(field, 'must be a non-negative finite number');
    }
  }
  // A fade anywhere but at the edge of a shot would never be drawn, so it is an authoring mistake.
  const continuesPrevious = index > 0 && keyframes[index - 1]?.t < kf.t;
  const continuesNext = keyframes[index + 1]?.t > kf.t;
  const shadowedByNext = keyframes[index + 1]?.t === kf.t;
  if (kf.fadeIn > 0 && (continuesPrevious || shadowedByNext)) {
    fail('fadeIn', 'is only allowed on the keyframe that opens a shot (the first one, or the last one at the time of a cut)');
  }
  if (kf.fadeOut > 0 && (continuesNext || !continuesPrevious)) {
    fail('fadeOut', 'is only allowed on the keyframe that closes a shot (the last one, or the one before a cut) and needs an earlier keyframe in that shot');
  }
  return ok;
}

/** Tilted shots need a flat ground to melt into, and have no portrait reframing in v1. */
function checkTiltRestrictions(pushIssue, timeline) {
  const camera = timeline.camera;
  if (!isObject(camera)) return;
  for (const list of ['keyframes', 'verticalKeyframes']) {
    if (!Array.isArray(camera[list])) continue;
    const index = camera[list].findIndex((kf) => isObject(kf) && isTilted(kf));
    if (index < 0) continue;
    const path = `timeline.camera.${list}[${index}]`;
    if (timeline.stage?.background?.type !== 'solid') {
      pushIssue('CAMERA_TILT_UNSUPPORTED', path, `${path} is tilted: pitch and yaw need timeline.stage.background.type "solid"`);
    }
    if (camera.verticalKeyframes !== undefined) {
      pushIssue('CAMERA_TILT_UNSUPPORTED', path, `${path} is tilted: pitch and yaw cannot be combined with timeline.camera.verticalKeyframes`);
    }
    const portrait = Array.isArray(timeline.outputs)
      ? timeline.outputs.find((output) => isObject(output) && output.height > output.width)
      : undefined;
    if (portrait) {
      pushIssue('CAMERA_TILT_UNSUPPORTED', path, `${path} is tilted: pitch and yaw are not supported on portrait outputs (${portrait.id} is ${portrait.width}x${portrait.height})`);
    }
  }
}

/** Whether `camera.lens` draws anything: present, not switched off, and with a blur above zero. */
export function isLensActive(lens) {
  return isObject(lens) && lens.enabled !== false && (lens.blur ?? DEFAULT_LENS_BLUR) > 0;
}

function checkCameraLens(pushIssue, lens, stage) {
  const prefix = 'timeline.camera.lens';
  const fail = (path, message) => pushIssue('CAMERA_LENS_INVALID', path, `${path} ${message}`);
  if (!isObject(lens)) {
    fail(prefix, 'must be an object');
    return;
  }
  if (lens.enabled !== undefined && typeof lens.enabled !== 'boolean') fail(`${prefix}.enabled`, 'must be a boolean');
  for (const field of ['blur', 'band']) {
    if (lens[field] !== undefined && !isNonNegativeNumber(lens[field])) {
      fail(`${prefix}.${field}`, 'must be a non-negative finite number');
    }
  }
  if (lens.near !== undefined && !(isFiniteNumber(lens.near) && lens.near >= MIN_LENS_NEAR)) {
    fail(`${prefix}.near`, `must be a finite number >= ${MIN_LENS_NEAR}`);
  }
  if (lens.angle !== undefined && lens.angle !== 'auto' && !isFiniteNumber(lens.angle)) {
    fail(`${prefix}.angle`, 'must be "auto" or a finite number of degrees');
  }

  const active = isLensActive(lens);
  if (active && stage?.background?.type !== 'solid') fail(prefix, 'needs timeline.stage.background.type "solid"');
  if (lens.focus === undefined && !active) return;
  if (!Array.isArray(lens.focus) || (active && lens.focus.length === 0)) {
    fail(`${prefix}.focus`, 'must be a non-empty array of { t, target }');
    return;
  }
  let prevT = 0;
  lens.focus.forEach((kf, i) => {
    const path = `${prefix}.focus[${i}]`;
    if (!isObject(kf)) {
      fail(path, 'must be an object');
      return;
    }
    if (!isNonNegativeNumber(kf.t)) fail(`${path}.t`, 'must be a non-negative finite number');
    else {
      if (kf.t < prevT) fail(`${path}.t`, `(${kf.t}) must be monotonically non-decreasing (previous ${prevT})`);
      prevT = kf.t;
    }
    if (kf.target !== 'pointer' && !(Array.isArray(kf.target) && kf.target.length === 2 && kf.target.every(isFiniteNumber))) {
      fail(`${path}.target`, 'must be "pointer" or [vx, vy]');
    }
    if (kf.easing !== undefined && !CAMERA_EASINGS.includes(kf.easing)) {
      fail(`${path}.easing`, `must be one of ${CAMERA_EASINGS.join(', ')}`);
    }
  });
}

function checkAudioCues(pushIssue, audio) {
  if (audio.timbre !== undefined && !AUDIO_TIMBRES.includes(audio.timbre)) {
    pushIssue('SCHEMA_INVALID', 'timeline.audio.timbre', `timeline.audio.timbre must be one of ${AUDIO_TIMBRES.join(', ')}`);
  }
  if (audio.cues === undefined) return;
  if (!Array.isArray(audio.cues)) {
    pushIssue('SCHEMA_INVALID', 'timeline.audio.cues', 'timeline.audio.cues must be an array');
    return;
  }
  let prevT = 0;
  audio.cues.forEach((cue, i) => {
    const prefix = `timeline.audio.cues[${i}]`;
    const fail = (field, message) => pushIssue('SCHEMA_INVALID', `${prefix}.${field}`, `${prefix}.${field} ${message}`);
    if (!isObject(cue)) {
      pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
      return;
    }
    if (!isNonNegativeNumber(cue.t)) fail('t', 'must be a non-negative finite number');
    else {
      if (cue.t < prevT) fail('t', `(${cue.t}) must be monotonically non-decreasing (previous ${prevT})`);
      prevT = cue.t;
    }
    if (!AUDIO_CUES.includes(cue.cue)) fail('cue', `must be one of ${AUDIO_CUES.join(', ')}`);
    if (cue.emphasis !== undefined && !AUDIO_CUE_EMPHASES.includes(cue.emphasis)) {
      fail('emphasis', `must be one of ${AUDIO_CUE_EMPHASES.join(', ')}`);
    }
    if (cue.pitch !== undefined && !(isFiniteNumber(cue.pitch) && Math.abs(cue.pitch) <= MAX_CUE_PITCH)) {
      fail('pitch', `must be between -${MAX_CUE_PITCH} and ${MAX_CUE_PITCH} semitones`);
    }
    if (cue.pan !== undefined && !(isFiniteNumber(cue.pan) && Math.abs(cue.pan) <= 1)) fail('pan', 'must be between -1 and 1');
    if (cue.volume !== undefined && !isCueVolume(cue.volume)) fail('volume', 'must be between 0 and 2');
  });
}

function isValidCameraTargetSpec(target) {
  if (STEP_CAMERA_FOCUSES.includes(target)) return true;
  if (Array.isArray(target) && target.length === 2 && target.every(isFiniteNumber)) return true;
  if (isObject(target) && isFiniteNumber(target.x) && isFiniteNumber(target.y)) return true;
  return false;
}

/** Validate a per-step declarative `camera` hint (`'wide'` or `{ zoom, target?, easing?, lead?, hold?, clampToWindow? }`). */
export function validateStepCameraHint(camera, label = 'camera') {
  const errors = [];
  if (camera === 'wide') {
    return { ok: true, errors };
  }
  if (!isObject(camera)) {
    errors.push(`${label} must be "wide" or an object`);
    return { ok: false, errors };
  }
  if (camera.zoom === undefined) {
    if (camera.target !== 'window') {
      errors.push(`${label}.zoom must be a positive finite number`);
    }
  } else if (!isPositiveNumber(camera.zoom)) {
    errors.push(`${label}.zoom must be a positive finite number`);
  }
  if (camera.focus !== undefined) {
    errors.push(`${label}.focus is not supported; use ${label}.target`);
  }
  if (camera.target !== undefined && !isValidCameraTargetSpec(camera.target)) {
    errors.push(`${label}.target must be "target", "pointer", "window", or [vx, vy]`);
  }
  if (camera.easing !== undefined) {
    const normalized = EASING_ALIASES[camera.easing] ?? camera.easing;
    if (!CAMERA_EASINGS.includes(normalized)) {
      errors.push(`${label}.easing must be one of ${CAMERA_EASINGS.join(', ')}`);
    }
  }
  if (camera.lead !== undefined && !isNonNegativeNumber(camera.lead)) {
    errors.push(`${label}.lead must be a non-negative finite number`);
  }
  if (camera.hold !== undefined && !isNonNegativeNumber(camera.hold)) {
    errors.push(`${label}.hold must be a non-negative finite number`);
  }
  if (camera.clampToWindow !== undefined && typeof camera.clampToWindow !== 'boolean') {
    errors.push(`${label}.clampToWindow must be a boolean`);
  }
  return { ok: errors.length === 0, errors };
}

/** Validate a per-step `narration` value (string or `{ [lang]: string }` map). */
export function validateStepNarration(narration, label = 'narration') {
  const errors = [];
  if (typeof narration === 'string') {
    return { ok: true, errors };
  }
  if (
    isObject(narration) &&
    Object.values(narration).every((value) => typeof value === 'string')
  ) {
    return { ok: true, errors };
  }
  errors.push(`${label} must be a string or an object mapping language codes to strings`);
  return { ok: false, errors };
}

/** Validate a per-step `sound` (a semantic cue name or `{ cue, volume?, emphasis? }`). */
export function validateStepSound(sound, label = 'sound') {
  const errors = [];
  if (typeof sound !== 'string' && !isObject(sound)) {
    errors.push(`${label} must be a cue name or { cue, volume?, emphasis? }`);
    return { ok: false, errors };
  }
  const { cue, volume, emphasis } = typeof sound === 'string' ? { cue: sound } : sound;
  if (!AUDIO_CUES.includes(cue)) {
    errors.push(`${label}${isObject(sound) ? '.cue' : ''} must be one of ${AUDIO_CUES.join(', ')}`);
  }
  if (volume !== undefined && !isCueVolume(volume)) {
    errors.push(`${label}.volume must be between 0 and 2`);
  }
  if (emphasis !== undefined && !AUDIO_CUE_EMPHASES.includes(emphasis)) {
    errors.push(`${label}.emphasis must be one of ${AUDIO_CUE_EMPHASES.join(', ')}`);
  }
  return { ok: errors.length === 0, errors };
}

/** Validate an Event Track v1 object and return `{ ok, errors }`. */
export function validateEventTrack(eventTrack) {
  const errors = [];
  if (!isObject(eventTrack)) {
    return { ok: false, errors: ['eventTrack must be an object'] };
  }
  if (eventTrack.version !== EVENT_TRACK_VERSION) {
    errors.push(`eventTrack.version must be ${EVENT_TRACK_VERSION}`);
  }
  if (eventTrack.captureMode !== undefined && !CAPTURE_MODES.includes(eventTrack.captureMode)) {
    errors.push(`Invalid capture mode: eventTrack.captureMode must be one of ${CAPTURE_MODES.join(', ')}`);
  }
  if (
    eventTrack.startedAt !== undefined &&
    (typeof eventTrack.startedAt !== 'string' || Number.isNaN(Date.parse(eventTrack.startedAt)))
  ) {
    errors.push('eventTrack.startedAt must be a valid ISO timestamp');
  }
  if (eventTrack.viewport !== undefined) {
    if (!isObject(eventTrack.viewport)) {
      errors.push('eventTrack.viewport must be an object');
    } else {
      if (!isPositiveNumber(eventTrack.viewport.width)) errors.push('eventTrack.viewport.width must be a positive number');
      if (!isPositiveNumber(eventTrack.viewport.height)) errors.push('eventTrack.viewport.height must be a positive number');
      if (!isPositiveNumber(eventTrack.viewport.deviceScaleFactor)) {
        errors.push('eventTrack.viewport.deviceScaleFactor must be a positive number');
      }
    }
  }
  if (eventTrack.video !== undefined) {
    if (!isObject(eventTrack.video)) {
      errors.push('eventTrack.video must be an object');
    } else {
      if (eventTrack.video.file !== undefined && !isNonEmptyString(eventTrack.video.file)) {
        errors.push('eventTrack.video.file must be a non-empty string');
      }
      if (eventTrack.video.width !== undefined && !isPositiveInteger(eventTrack.video.width)) {
        errors.push('eventTrack.video.width must be a positive integer');
      }
      if (eventTrack.video.height !== undefined && !isPositiveInteger(eventTrack.video.height)) {
        errors.push('eventTrack.video.height must be a positive integer');
      }
      if (eventTrack.video.fps !== undefined && !isPositiveNumber(eventTrack.video.fps)) {
        errors.push('eventTrack.video.fps must be a positive number');
      }
      if (eventTrack.video.encodedFps !== undefined && !isPositiveNumber(eventTrack.video.encodedFps)) {
        errors.push('eventTrack.video.encodedFps must be a positive number');
      }
      if (eventTrack.video.duration !== undefined && !isPositiveNumber(eventTrack.video.duration)) {
        errors.push('eventTrack.video.duration must be a positive number');
      }
      if (eventTrack.video.frames !== undefined && !isPositiveInteger(eventTrack.video.frames)) {
        errors.push('eventTrack.video.frames must be a positive integer');
      }
      if (
        eventTrack.video.colorSpace !== undefined &&
        !COLOR_SPACES.includes(eventTrack.video.colorSpace)
      ) {
        errors.push(`eventTrack.video.colorSpace must be one of ${COLOR_SPACES.join(', ')}`);
      }
      if (eventTrack.video.capture !== undefined) {
        const cap = eventTrack.video.capture;
        if (!isObject(cap)) {
          errors.push('eventTrack.video.capture must be an object');
        } else {
          if (cap.rawFrames !== undefined && !isNonNegativeInteger(cap.rawFrames)) {
            errors.push('eventTrack.video.capture.rawFrames must be a non-negative integer');
          }
          if (cap.firstFrameAt !== undefined && cap.firstFrameAt !== null && !isNonNegativeNumber(cap.firstFrameAt)) {
            errors.push('eventTrack.video.capture.firstFrameAt must be null or a non-negative number');
          }
          if (cap.lastFrameAt !== undefined && cap.lastFrameAt !== null && !isNonNegativeNumber(cap.lastFrameAt)) {
            errors.push('eventTrack.video.capture.lastFrameAt must be null or a non-negative number');
          }
          if (cap.elapsedDuration !== undefined && !isNonNegativeNumber(cap.elapsedDuration)) {
            errors.push('eventTrack.video.capture.elapsedDuration must be a non-negative number');
          }
          if (cap.rawFps !== undefined && !isNonNegativeNumber(cap.rawFps)) {
            errors.push('eventTrack.video.capture.rawFps must be a non-negative number');
          }
          if (cap.maxGapMs !== undefined && !isNonNegativeNumber(cap.maxGapMs)) {
            errors.push('eventTrack.video.capture.maxGapMs must be a non-negative number');
          }
          if (cap.gapsOver2Frames !== undefined && !isNonNegativeInteger(cap.gapsOver2Frames)) {
            errors.push('eventTrack.video.capture.gapsOver2Frames must be a non-negative integer');
          }
          if (
            cap.activeMotionGapsOver2Frames !== undefined &&
            !isNonNegativeInteger(cap.activeMotionGapsOver2Frames)
          ) {
            errors.push(
              'eventTrack.video.capture.activeMotionGapsOver2Frames must be a non-negative integer'
            );
          }
          if (cap.activeMotionMaxGapMs !== undefined && !isNonNegativeNumber(cap.activeMotionMaxGapMs)) {
            errors.push('eventTrack.video.capture.activeMotionMaxGapMs must be a non-negative number');
          }
          if (cap.activeMotionWindows !== undefined) {
            if (!Array.isArray(cap.activeMotionWindows)) {
              errors.push('eventTrack.video.capture.activeMotionWindows must be an array');
            } else {
              cap.activeMotionWindows.forEach((win, wi) => {
                const validTuple =
                  Array.isArray(win) &&
                  win.length === 2 &&
                  isNonNegativeNumber(win[0]) &&
                  isNonNegativeNumber(win[1]) &&
                  win[1] >= win[0];
                const validObj =
                  isObject(win) &&
                  isNonNegativeNumber(win.start) &&
                  isNonNegativeNumber(win.end) &&
                  win.end >= win.start;
                if (!validTuple && !validObj) {
                  errors.push(
                    `eventTrack.video.capture.activeMotionWindows[${wi}] must be { start, end } with 0 <= start <= end`
                  );
                }
              });
            }
          }
          if (cap.truncated !== undefined && typeof cap.truncated !== 'boolean') {
            errors.push('eventTrack.video.capture.truncated must be a boolean');
          }
          if (cap.durationExceeded !== undefined && typeof cap.durationExceeded !== 'boolean') {
            errors.push('eventTrack.video.capture.durationExceeded must be a boolean');
          }
        }
      }
    }
  }

  if (!Array.isArray(eventTrack.events)) {
    errors.push('eventTrack.events must be an array');
    return { ok: errors.length === 0, errors };
  }

  if (eventTrack.input !== undefined && !TAKE_INPUTS.includes(eventTrack.input)) {
    errors.push(`eventTrack.input must be one of ${TAKE_INPUTS.join(', ')}`);
  }

  let prevT = 0;
  eventTrack.events.forEach((event, index) => {
    const prefix = `eventTrack.events[${index}]`;
    if (!isObject(event)) {
      errors.push(`${prefix} must be an object`);
      return;
    }
    if (!isNonNegativeNumber(event.t)) {
      errors.push(`${prefix}.t must be a finite number >= 0`);
    } else {
      if (index > 0 && event.t < prevT) {
        errors.push(`${prefix}.t (${event.t}) must be monotonically non-decreasing (previous ${prevT})`);
      }
      prevT = event.t;
    }
    if (!EVENT_TYPES.has(event.type)) {
      errors.push(`${prefix}.type must be one of ${[...EVENT_TYPES].join(', ')}`);
      return;
    }

    if (event.pointerType !== undefined && !POINTER_TYPES.includes(event.pointerType)) {
      errors.push(`${prefix}.pointerType must be one of ${POINTER_TYPES.join(', ')}`);
    }

    switch (event.type) {
      case 'pointermove':
      case 'pointerdown':
      case 'pointerup':
        if (!isFiniteNumber(event.x) || !isFiniteNumber(event.y)) {
          errors.push(`${prefix} (${event.type}) requires finite x and y`);
        }
        if (event.button !== undefined && !MOUSE_BUTTONS.includes(event.button)) {
          errors.push(`${prefix}.button must be a valid button (${MOUSE_BUTTONS.join(', ')})`);
        }
        if (
          (event.type === 'pointerdown' || event.type === 'pointerup') &&
          event.modifiers !== undefined
        ) {
          if (
            !Array.isArray(event.modifiers) ||
            event.modifiers.some((mod) => !VALID_MODIFIERS.has(mod))
          ) {
            errors.push(
              `${prefix}.modifiers must be an array of canonical modifiers (${[...VALID_MODIFIERS].join(', ')})`
            );
          }
        }
        break;
      case 'wheel':
        if (!isFiniteNumber(event.x) || !isFiniteNumber(event.y)) {
          errors.push(`${prefix} (wheel) requires finite x and y`);
        }
        if (!isFiniteNumber(event.deltaX) || !isFiniteNumber(event.deltaY)) {
          errors.push(`${prefix} (wheel) requires finite deltaX and deltaY`);
        }
        if (event.phase !== undefined && !WHEEL_PHASES.has(event.phase)) {
          errors.push(`${prefix}.phase must be one of ${[...WHEEL_PHASES].join(', ')}`);
        }
        if (event.duration !== undefined && !isNonNegativeNumber(event.duration)) {
          errors.push(`${prefix}.duration must be a non-negative number`);
        }
        break;
      case 'gesture':
        if (!GESTURE_KINDS.includes(event.kind)) {
          errors.push(`${prefix}.kind must be one of ${GESTURE_KINDS.join(', ')}`);
        }
        if (!isFiniteNumber(event.x) || !isFiniteNumber(event.y)) {
          errors.push(`${prefix} (gesture) requires finite x and y`);
        }
        if (event.deltaX !== undefined && !isFiniteNumber(event.deltaX)) {
          errors.push(`${prefix}.deltaX must be a finite number`);
        }
        if (event.deltaY !== undefined && !isFiniteNumber(event.deltaY)) {
          errors.push(`${prefix}.deltaY must be a finite number`);
        }
        if (event.duration !== undefined && !isNonNegativeNumber(event.duration)) {
          errors.push(`${prefix}.duration must be a non-negative number`);
        }
        break;
      case 'drag':
        if (!Array.isArray(event.from) || event.from.length !== 2 || !event.from.every(isFiniteNumber)) {
          errors.push(`${prefix} (drag) .from must be a [x, y] pair of finite numbers`);
        }
        if (!Array.isArray(event.to) || event.to.length !== 2 || !event.to.every(isFiniteNumber)) {
          errors.push(`${prefix} (drag) .to must be a [x, y] pair of finite numbers`);
        }
        if (!isNonNegativeNumber(event.duration)) {
          errors.push(`${prefix} (drag) .duration must be a non-negative finite number`);
        }
        if (event.button !== undefined && !MOUSE_BUTTONS.includes(event.button)) {
          errors.push(`${prefix} (drag) .button must be a valid button (${MOUSE_BUTTONS.join(', ')})`);
        }
        break;
      case 'key':
        if (
          typeof event.key !== 'string' ||
          event.key.length === 0 ||
          (event.key !== ' ' && event.key.trim().length === 0)
        ) {
          errors.push(`${prefix}.key must be a non-empty string`);
        }
        if (event.modifiers !== undefined) {
          if (
            !Array.isArray(event.modifiers) ||
            event.modifiers.some((mod) => !VALID_MODIFIERS.has(mod))
          ) {
            errors.push(
              `${prefix}.modifiers must be an array of canonical modifiers (${[...VALID_MODIFIERS].join(', ')})`
            );
          }
        }
        if (event.action !== undefined && !KEY_ACTIONS.has(event.action)) {
          errors.push(`${prefix}.action must be one of ${[...KEY_ACTIONS].join(', ')}`);
        }
        if (event.duration !== undefined && !isNonNegativeNumber(event.duration)) {
          errors.push(`${prefix}.duration must be a non-negative number`);
        }
        if (event.typing !== undefined && typeof event.typing !== 'boolean') {
          errors.push(`${prefix}.typing must be a boolean`);
        }
        break;
      case 'step':
        if (!isNonNegativeInteger(event.index)) {
          errors.push(`${prefix}.index must be a non-negative integer`);
        }
        if (event.label !== undefined && typeof event.label !== 'string') {
          errors.push(`${prefix}.label must be a string when provided`);
        }
        if (event.target !== undefined) {
          if (
            !Array.isArray(event.target) ||
            event.target.length !== 2 ||
            !event.target.every(isFiniteNumber)
          ) {
            errors.push(`${prefix}.target must be a [vx, vy] pair of finite numbers`);
          }
        }
        if (event.camera !== undefined) {
          const camCheck = validateStepCameraHint(event.camera, `${prefix}.camera`);
          for (const err of camCheck.errors) errors.push(err);
        }
        if (event.narration !== undefined) {
          const narrCheck = validateStepNarration(event.narration, `${prefix}.narration`);
          for (const err of narrCheck.errors) errors.push(err);
        }
        if (event.sound !== undefined) {
          errors.push(...validateStepSound(event.sound, `${prefix}.sound`).errors);
        }
        if (event.interactive !== undefined && typeof event.interactive !== 'boolean') {
          errors.push(`${prefix}.interactive must be a boolean`);
        }
        break;
    }
  });

  return { ok: errors.length === 0, errors };
}

function attachNonEnumerableIssues(result, issues) {
  Object.defineProperty(result, 'issues', {
    value: issues,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return result;
}

/**
 * Validate a `timeline.json` v1 structure, timestamps, dimensions, frame types, and strict
 * camera bounds inside the stage across both keyframes and interpolated samples.
 * Never throws; returns `{ ok, errors }` with structured `issues: [{ code, path, message }]`
 * attached as a non-enumerable property (preserving `{ ok, errors }` `deepEqual` compatibility).
 */
export function validateTimeline(timeline) {
  const errors = [];
  const issues = [];
  const pushIssue = (code, path, message) => {
    errors.push(message);
    issues.push({ code, path, message });
  };

  if (!isObject(timeline)) {
    pushIssue('SCHEMA_INVALID', 'timeline', 'timeline must be an object');
    return attachNonEnumerableIssues({ ok: false, errors }, issues);
  }
  if (timeline.version !== TIMELINE_VERSION) {
    pushIssue('SCHEMA_INVALID', 'timeline.version', `timeline.version must be ${TIMELINE_VERSION}`);
  }

  // take
  if (!isObject(timeline.take)) {
    pushIssue('SCHEMA_INVALID', 'timeline.take', 'timeline.take must be an object');
  } else {
    const { take } = timeline;
    if (!isNonEmptyString(take.video)) pushIssue('SCHEMA_INVALID', 'timeline.take.video', 'timeline.take.video must be a non-empty string');
    if (!isNonEmptyString(take.eventTrack)) pushIssue('SCHEMA_INVALID', 'timeline.take.eventTrack', 'timeline.take.eventTrack must be a non-empty string');
    if (!isPositiveInteger(take.width)) pushIssue('SCHEMA_INVALID', 'timeline.take.width', 'timeline.take.width must be a positive integer');
    if (!isPositiveInteger(take.height)) pushIssue('SCHEMA_INVALID', 'timeline.take.height', 'timeline.take.height must be a positive integer');
    if (!isPositiveNumber(take.fps)) pushIssue('SCHEMA_INVALID', 'timeline.take.fps', 'timeline.take.fps must be a positive number');
    if (!isPositiveNumber(take.duration)) pushIssue('SCHEMA_INVALID', 'timeline.take.duration', 'timeline.take.duration must be a positive number');
    if (!isPositiveInteger(take.frames)) pushIssue('SCHEMA_INVALID', 'timeline.take.frames', 'timeline.take.frames must be a positive integer');
    if (!CAPTURE_MODES.includes(take.captureMode)) {
      pushIssue('SCHEMA_INVALID', 'timeline.take.captureMode', `timeline.take.captureMode must be one of ${CAPTURE_MODES.join(', ')}`);
    }
    if (take.colorSpace !== undefined && !COLOR_SPACES.includes(take.colorSpace)) {
      pushIssue('SCHEMA_INVALID', 'timeline.take.colorSpace', `timeline.take.colorSpace must be one of ${COLOR_SPACES.join(', ')}`);
    }
    if (!isObject(take.viewport)) {
      pushIssue('SCHEMA_INVALID', 'timeline.take.viewport', 'timeline.take.viewport must be an object');
    } else {
      if (!isPositiveNumber(take.viewport.width)) pushIssue('SCHEMA_INVALID', 'timeline.take.viewport.width', 'timeline.take.viewport.width must be a positive number');
      if (!isPositiveNumber(take.viewport.height)) pushIssue('SCHEMA_INVALID', 'timeline.take.viewport.height', 'timeline.take.viewport.height must be a positive number');
      if (!isPositiveNumber(take.viewport.deviceScaleFactor)) {
        pushIssue('SCHEMA_INVALID', 'timeline.take.viewport.deviceScaleFactor', 'timeline.take.viewport.deviceScaleFactor must be a positive number');
      }
    }
  }

  // stage
  let stageValidDimensions = false;
  if (!isObject(timeline.stage)) {
    pushIssue('SCHEMA_INVALID', 'timeline.stage', 'timeline.stage must be an object');
  } else {
    const { stage } = timeline;
    const widthOk = isPositiveNumber(stage.width);
    const heightOk = isPositiveNumber(stage.height);
    if (!widthOk) pushIssue('SCHEMA_INVALID', 'timeline.stage.width', 'timeline.stage.width must be a positive number');
    if (!heightOk) pushIssue('SCHEMA_INVALID', 'timeline.stage.height', 'timeline.stage.height must be a positive number');
    stageValidDimensions = widthOk && heightOk;

    if (!isNonNegativeNumber(stage.padding)) {
      pushIssue('SCHEMA_INVALID', 'timeline.stage.padding', 'timeline.stage.padding must be a non-negative number');
    }
    if (stage.color !== undefined && !STAGE_COLORS.includes(stage.color)) {
      pushIssue('SCHEMA_INVALID', 'timeline.stage.color', `timeline.stage.color must be one of ${STAGE_COLORS.join(', ')}`);
    }
    if (!isObject(stage.background)) {
      pushIssue('SCHEMA_INVALID', 'timeline.stage.background', 'timeline.stage.background must be an object');
    } else {
      const bg = stage.background;
      if (!BACKGROUND_TYPES.includes(bg.type)) {
        pushIssue('SCHEMA_INVALID', 'timeline.stage.background.type', `timeline.stage.background.type must be one of ${BACKGROUND_TYPES.join(', ')}`);
      } else if (bg.type === 'solid') {
        if (!isNonEmptyString(bg.color)) pushIssue('SCHEMA_INVALID', 'timeline.stage.background.color', 'timeline.stage.background.color must be a non-empty string');
      } else if (bg.type === 'gradient') {
        if (bg.angle !== undefined && !isFiniteNumber(bg.angle)) {
          pushIssue('SCHEMA_INVALID', 'timeline.stage.background.angle', 'timeline.stage.background.angle must be a finite number');
        }
        if (!Array.isArray(bg.stops) || bg.stops.length < 2) {
          pushIssue('SCHEMA_INVALID', 'timeline.stage.background.stops', 'timeline.stage.background.stops must be an array of at least 2 color stops');
        } else {
          let prevOffset = 0;
          bg.stops.forEach((stop, i) => {
            const stopPrefix = `timeline.stage.background.stops[${i}]`;
            if (!isObject(stop)) {
              pushIssue('SCHEMA_INVALID', stopPrefix, `${stopPrefix} must be an object`);
              return;
            }
            if (!isNonEmptyString(stop.color)) {
              pushIssue('SCHEMA_INVALID', `${stopPrefix}.color`, `${stopPrefix}.color must be a non-empty string`);
            }
            if (!isFiniteNumber(stop.offset) || stop.offset < 0 || stop.offset > 1) {
              pushIssue('SCHEMA_INVALID', `${stopPrefix}.offset`, `${stopPrefix}.offset must be between 0 and 1`);
            } else {
              if (i > 0 && stop.offset < prevOffset) {
                pushIssue('SCHEMA_INVALID', `${stopPrefix}.offset`, `${stopPrefix}.offset must be monotonically non-decreasing`);
              }
              prevOffset = stop.offset;
            }
          });
        }
      } else if (bg.type === 'image') {
        if (!isNonEmptyString(bg.src)) pushIssue('SCHEMA_INVALID', 'timeline.stage.background.src', 'timeline.stage.background.src must be a non-empty string');
        if (bg.fit !== undefined && !IMAGE_FITS.includes(bg.fit)) {
          pushIssue('SCHEMA_INVALID', 'timeline.stage.background.fit', `timeline.stage.background.fit must be one of ${IMAGE_FITS.join(', ')}`);
        }
      }
    }
  }

  // window
  if (!isObject(timeline.window)) {
    pushIssue('SCHEMA_INVALID', 'timeline.window', 'timeline.window must be an object');
  } else {
    const win = timeline.window;
    if (!WINDOW_FRAMES.includes(win.frame)) {
      pushIssue('SCHEMA_INVALID', 'timeline.window.frame', `timeline.window.frame must be one of ${WINDOW_FRAMES.join(', ')}`);
    }
    if (win.title !== undefined && typeof win.title !== 'string') {
      pushIssue('SCHEMA_INVALID', 'timeline.window.title', 'timeline.window.title must be a string');
    }
    const xOk = isNonNegativeNumber(win.x);
    const yOk = isNonNegativeNumber(win.y);
    const wOk = isPositiveNumber(win.width);
    const hOk = isPositiveNumber(win.height);
    if (!xOk) pushIssue('SCHEMA_INVALID', 'timeline.window.x', 'timeline.window.x must be a non-negative number');
    if (!yOk) pushIssue('SCHEMA_INVALID', 'timeline.window.y', 'timeline.window.y must be a non-negative number');
    if (!wOk) pushIssue('SCHEMA_INVALID', 'timeline.window.width', 'timeline.window.width must be a positive number');
    if (!hOk) pushIssue('SCHEMA_INVALID', 'timeline.window.height', 'timeline.window.height must be a positive number');
    if (stageValidDimensions && xOk && yOk && wOk && hOk) {
      if (win.x + win.width > timeline.stage.width + EPS || win.y + win.height > timeline.stage.height + EPS) {
        pushIssue(
          'WINDOW_OUT_OF_BOUNDS',
          'timeline.window',
          `timeline.window [${win.x}..${win.x + win.width}, ${win.y}..${win.y + win.height}] exceeds stage [0..${timeline.stage.width}, 0..${timeline.stage.height}]`
        );
      }
    }
    if (win.borderRadius !== undefined && !isNonNegativeNumber(win.borderRadius)) {
      pushIssue('SCHEMA_INVALID', 'timeline.window.borderRadius', 'timeline.window.borderRadius must be a non-negative number');
    }
    if (win.shadow !== undefined && typeof win.shadow !== 'boolean') {
      pushIssue('SCHEMA_INVALID', 'timeline.window.shadow', 'timeline.window.shadow must be a boolean');
    }
    if (win.trafficLights !== undefined && typeof win.trafficLights !== 'boolean') {
      if (!isObject(win.trafficLights)) {
        pushIssue('SCHEMA_INVALID', 'timeline.window.trafficLights', 'timeline.window.trafficLights must be a boolean or { x, y } object');
      } else {
        if (win.trafficLights.x !== undefined && !isNonNegativeNumber(win.trafficLights.x)) {
          pushIssue('SCHEMA_INVALID', 'timeline.window.trafficLights.x', 'timeline.window.trafficLights.x must be a non-negative number');
        }
        if (win.trafficLights.y !== undefined && !isNonNegativeNumber(win.trafficLights.y)) {
          pushIssue('SCHEMA_INVALID', 'timeline.window.trafficLights.y', 'timeline.window.trafficLights.y must be a non-negative number');
        }
      }
    }
  }

  // camera
  if (!isObject(timeline.camera)) {
    pushIssue('CAMERA_SCHEMA_INVALID', 'timeline.camera', 'timeline.camera must be an object');
  } else {
    const { camera } = timeline;
    const outWOk = isPositiveNumber(camera.outputWidth);
    const outHOk = isPositiveNumber(camera.outputHeight);
    if (!outWOk) pushIssue('CAMERA_SCHEMA_INVALID', 'timeline.camera.outputWidth', 'timeline.camera.outputWidth must be a positive number');
    if (!outHOk) pushIssue('CAMERA_SCHEMA_INVALID', 'timeline.camera.outputHeight', 'timeline.camera.outputHeight must be a positive number');
    if (stageValidDimensions && outWOk && outHOk) {
      if (timeline.stage.width + EPS < camera.outputWidth || timeline.stage.height + EPS < camera.outputHeight) {
        pushIssue(
          'STAGE_SMALLER_THAN_CAMERA_OUTPUT',
          'timeline.camera',
          `timeline.stage (${timeline.stage.width}x${timeline.stage.height}) must be larger than or equal to camera output (${camera.outputWidth}x${camera.outputHeight})`
        );
      }
    }

    if (!Array.isArray(camera.keyframes) || camera.keyframes.length === 0) {
      pushIssue('CAMERA_SCHEMA_INVALID', 'timeline.camera.keyframes', 'timeline.camera.keyframes must be a non-empty array');
    } else {
      let keyframesStructurallyValid = true;
      let prevT = 0;
      camera.keyframes.forEach((kf, index) => {
        const prefix = `timeline.camera.keyframes[${index}]`;
        if (!isObject(kf)) {
          pushIssue('CAMERA_SCHEMA_INVALID', prefix, `${prefix} must be an object`);
          keyframesStructurallyValid = false;
          return;
        }
        const tOk = isNonNegativeNumber(kf.t);
        const xOk = isFiniteNumber(kf.x);
        const yOk = isFiniteNumber(kf.y);
        const zoomOk = isPositiveNumber(kf.zoom);
        const easingOk = CAMERA_EASINGS.includes(kf.easing);

        if (!tOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t must be a non-negative finite number`);
        else {
          if (index > 0 && kf.t < prevT) {
            pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t (${kf.t}) must be monotonically non-decreasing (previous ${prevT})`);
            keyframesStructurallyValid = false;
          }
          prevT = kf.t;
        }
        if (!xOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.x`, `${prefix}.x must be a finite number`);
        if (!yOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.y`, `${prefix}.y must be a finite number`);
        if (!zoomOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.zoom`, `${prefix}.zoom must be a positive finite number`);
        if (!easingOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.easing`, `${prefix}.easing must be one of ${CAMERA_EASINGS.join(', ')}`);

        const shotOk = checkKeyframeShotFields(pushIssue, prefix, camera.keyframes, index);

        if (!(tOk && xOk && yOk && zoomOk && easingOk && shotOk)) {
          keyframesStructurallyValid = false;
          return;
        }

        if (stageValidDimensions && outWOk && outHOk) {
          checkCameraBounds(pushIssue, prefix, `${prefix} (t=${kf.t})`, camera, timeline.stage, kf);
        }
      });

      if (keyframesStructurallyValid && stageValidDimensions && outWOk && outHOk) {
        for (let i = 0; i + 1 < camera.keyframes.length; i += 1) {
          const from = camera.keyframes[i];
          const to = camera.keyframes[i + 1];
          if (to.t <= from.t) continue;
          for (let step = 1; step < BOUND_SAMPLE_SUBDIVISIONS; step += 1) {
            const t = from.t + ((to.t - from.t) * step) / BOUND_SAMPLE_SUBDIVISIONS;
            const sample = sampleCamera(camera, t);
            checkCameraBounds(
              pushIssue,
              `timeline.camera.keyframes[${i}]`,
              `timeline.camera segment ${i}->${i + 1} (t=${t.toFixed(4)})`,
              camera,
              timeline.stage,
              sample
            );
          }
        }
      }
    }

    if (camera.verticalKeyframes !== undefined) {
      if (!Array.isArray(camera.verticalKeyframes) || camera.verticalKeyframes.length === 0) {
        pushIssue('CAMERA_SCHEMA_INVALID', 'timeline.camera.verticalKeyframes', 'timeline.camera.verticalKeyframes must be a non-empty array when provided');
      } else {
        const portraitOut = Array.isArray(timeline.outputs)
          ? timeline.outputs.find(
              (o) => isObject(o) && isPositiveNumber(o.width) && isPositiveNumber(o.height) && o.height > o.width
            )
          : null;
        const portraitAspect = portraitOut
          ? portraitOut.width / portraitOut.height
          : DEFAULT_PORTRAIT_ASPECT_RATIO;
        const verticalCamera = stageValidDimensions
          ? (() => {
              const base = portraitBaseDimensions(timeline.stage, portraitAspect);
              return {
                outputWidth: base.width,
                outputHeight: base.height,
                keyframes: camera.verticalKeyframes,
              };
            })()
          : null;

        let verticalStructurallyValid = true;
        let prevVT = 0;
        camera.verticalKeyframes.forEach((kf, index) => {
          const prefix = `timeline.camera.verticalKeyframes[${index}]`;
          if (!isObject(kf)) {
            pushIssue('CAMERA_SCHEMA_INVALID', prefix, `${prefix} must be an object`);
            verticalStructurallyValid = false;
            return;
          }
          const tOk = isNonNegativeNumber(kf.t);
          const xOk = isFiniteNumber(kf.x);
          const yOk = isFiniteNumber(kf.y);
          const zoomOk = isPositiveNumber(kf.zoom);
          const easingOk = CAMERA_EASINGS.includes(kf.easing);

          if (!tOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t must be a non-negative finite number`);
          else {
            if (index > 0 && kf.t < prevVT) {
              pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t (${kf.t}) must be monotonically non-decreasing (previous ${prevVT})`);
              verticalStructurallyValid = false;
            }
            prevVT = kf.t;
          }
          if (!xOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.x`, `${prefix}.x must be a finite number`);
          if (!yOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.y`, `${prefix}.y must be a finite number`);
          if (!zoomOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.zoom`, `${prefix}.zoom must be a positive finite number`);
          if (!easingOk) pushIssue('CAMERA_SCHEMA_INVALID', `${prefix}.easing`, `${prefix}.easing must be one of ${CAMERA_EASINGS.join(', ')}`);

          const shotOk = checkKeyframeShotFields(pushIssue, prefix, camera.verticalKeyframes, index);

          if (!(tOk && xOk && yOk && zoomOk && easingOk && shotOk)) {
            verticalStructurallyValid = false;
            return;
          }

          if (verticalCamera) {
            checkCameraBounds(pushIssue, prefix, `${prefix} (t=${kf.t})`, verticalCamera, timeline.stage, kf);
          }
        });

        if (verticalStructurallyValid && verticalCamera) {
          for (let i = 0; i + 1 < camera.verticalKeyframes.length; i += 1) {
            const from = camera.verticalKeyframes[i];
            const to = camera.verticalKeyframes[i + 1];
            if (to.t <= from.t) continue;
            for (let step = 1; step < BOUND_SAMPLE_SUBDIVISIONS; step += 1) {
              const t = from.t + ((to.t - from.t) * step) / BOUND_SAMPLE_SUBDIVISIONS;
              const sample = sampleCamera(verticalCamera, t);
              checkCameraBounds(
                pushIssue,
                `timeline.camera.verticalKeyframes[${i}]`,
                `timeline.camera.verticalKeyframes segment ${i}->${i + 1} (t=${t.toFixed(4)})`,
                verticalCamera,
                timeline.stage,
                sample
              );
            }
          }
        }
      }
    }
  }

  checkTiltRestrictions(pushIssue, timeline);
  if (isObject(timeline.camera) && timeline.camera.lens !== undefined) {
    checkCameraLens(pushIssue, timeline.camera.lens, timeline.stage);
  }

  // overlays
  if (!isObject(timeline.overlays)) {
    pushIssue('SCHEMA_INVALID', 'timeline.overlays', 'timeline.overlays must be an object');
  } else {
    const { overlays } = timeline;

    // cursor
    if (!isObject(overlays.cursor)) {
      pushIssue('SCHEMA_INVALID', 'timeline.overlays.cursor', 'timeline.overlays.cursor must be an object');
    } else {
      const { cursor } = overlays;
      if (typeof cursor.enabled !== 'boolean') pushIssue('SCHEMA_INVALID', 'timeline.overlays.cursor.enabled', 'timeline.overlays.cursor.enabled must be a boolean');
      if (!CURSOR_STYLES.includes(cursor.style)) {
        pushIssue('SCHEMA_INVALID', 'timeline.overlays.cursor.style', `timeline.overlays.cursor.style must be one of ${CURSOR_STYLES.join(', ')}`);
      }
      if (cursor.color !== undefined && !isNonEmptyString(cursor.color)) {
        pushIssue('SCHEMA_INVALID', 'timeline.overlays.cursor.color', 'timeline.overlays.cursor.color must be a non-empty string');
      }
      if (cursor.shadow !== undefined && typeof cursor.shadow !== 'boolean') {
        pushIssue('SCHEMA_INVALID', 'timeline.overlays.cursor.shadow', 'timeline.overlays.cursor.shadow must be a boolean');
      }
      if (cursor.hidden !== undefined && typeof cursor.hidden !== 'boolean') {
        pushIssue('SCHEMA_INVALID', 'timeline.overlays.cursor.hidden', 'timeline.overlays.cursor.hidden must be a boolean');
      }
      if (cursor.scale !== undefined && !isPositiveNumber(cursor.scale)) {
        pushIssue('SCHEMA_INVALID', 'timeline.overlays.cursor.scale', 'timeline.overlays.cursor.scale must be a positive finite number');
      }
      if (!Array.isArray(cursor.samples)) {
        pushIssue('SCHEMA_INVALID', 'timeline.overlays.cursor.samples', 'timeline.overlays.cursor.samples must be an array');
      } else {
        let prevT = 0;
        cursor.samples.forEach((sample, i) => {
          const prefix = `timeline.overlays.cursor.samples[${i}]`;
          if (!isObject(sample)) {
            pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
            return;
          }
          if (!isNonNegativeNumber(sample.t)) pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t must be a non-negative finite number`);
          else {
            if (i > 0 && sample.t < prevT) {
              pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t (${sample.t}) must be monotonically non-decreasing (previous ${prevT})`);
            }
            prevT = sample.t;
          }
          if (!isFiniteNumber(sample.x) || !isFiniteNumber(sample.y)) {
            pushIssue('SCHEMA_INVALID', prefix, `${prefix} requires finite x and y`);
          }
          if (typeof sample.pressed !== 'boolean') pushIssue('SCHEMA_INVALID', `${prefix}.pressed`, `${prefix}.pressed must be a boolean`);
          if (typeof sample.visible !== 'boolean') pushIssue('SCHEMA_INVALID', `${prefix}.visible`, `${prefix}.visible must be a boolean`);
        });
      }
    }

    // ripples
    if (!Array.isArray(overlays.ripples)) {
      pushIssue('SCHEMA_INVALID', 'timeline.overlays.ripples', 'timeline.overlays.ripples must be an array');
    } else {
      let prevT = 0;
      overlays.ripples.forEach((ripple, i) => {
        const prefix = `timeline.overlays.ripples[${i}]`;
        if (!isObject(ripple)) {
          pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
          return;
        }
        if (!isNonNegativeNumber(ripple.t)) pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t must be a non-negative finite number`);
        else {
          if (i > 0 && ripple.t < prevT) {
            pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t (${ripple.t}) must be monotonically non-decreasing (previous ${prevT})`);
          }
          prevT = ripple.t;
        }
        if (!isFiniteNumber(ripple.x) || !isFiniteNumber(ripple.y)) {
          pushIssue('SCHEMA_INVALID', prefix, `${prefix} requires finite x and y`);
        }
        if (!MOUSE_BUTTONS.includes(ripple.button)) {
          pushIssue('SCHEMA_INVALID', `${prefix}.button`, `${prefix}.button must be one of ${MOUSE_BUTTONS.join(', ')}`);
        }
        if (!isPositiveNumber(ripple.duration)) pushIssue('SCHEMA_INVALID', `${prefix}.duration`, `${prefix}.duration must be a positive number`);
      });
    }

    // gestures
    if (!Array.isArray(overlays.gestures)) {
      pushIssue('SCHEMA_INVALID', 'timeline.overlays.gestures', 'timeline.overlays.gestures must be an array');
    } else {
      let prevT = 0;
      overlays.gestures.forEach((gesture, i) => {
        const prefix = `timeline.overlays.gestures[${i}]`;
        if (!isObject(gesture)) {
          pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
          return;
        }
        if (!isNonNegativeNumber(gesture.t)) pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t must be a non-negative finite number`);
        else {
          if (i > 0 && gesture.t < prevT) {
            pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t (${gesture.t}) must be monotonically non-decreasing (previous ${prevT})`);
          }
          prevT = gesture.t;
        }
        if (!GESTURE_KINDS.includes(gesture.kind)) {
          pushIssue('SCHEMA_INVALID', `${prefix}.kind`, `${prefix}.kind must be one of ${GESTURE_KINDS.join(', ')}`);
        }
        if (!isFiniteNumber(gesture.x) || !isFiniteNumber(gesture.y)) {
          pushIssue('SCHEMA_INVALID', prefix, `${prefix} requires finite x and y`);
        }
        if (!isFiniteNumber(gesture.deltaX) || !isFiniteNumber(gesture.deltaY)) {
          pushIssue('SCHEMA_INVALID', prefix, `${prefix} requires finite deltaX and deltaY`);
        }
        if (!isPositiveNumber(gesture.duration)) pushIssue('SCHEMA_INVALID', `${prefix}.duration`, `${prefix}.duration must be a positive number`);
      });
    }

    // keystrokes
    if (!Array.isArray(overlays.keystrokes)) {
      pushIssue('SCHEMA_INVALID', 'timeline.overlays.keystrokes', 'timeline.overlays.keystrokes must be an array');
    } else {
      let prevT = 0;
      overlays.keystrokes.forEach((ks, i) => {
        const prefix = `timeline.overlays.keystrokes[${i}]`;
        if (!isObject(ks)) {
          pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
          return;
        }
        if (!isNonNegativeNumber(ks.t)) pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t must be a non-negative finite number`);
        else {
          if (i > 0 && ks.t < prevT) {
            pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t (${ks.t}) must be monotonically non-decreasing (previous ${prevT})`);
          }
          prevT = ks.t;
        }
        if (!isNonEmptyString(ks.label)) pushIssue('SCHEMA_INVALID', `${prefix}.label`, `${prefix}.label must be a non-empty string`);
        if (!Array.isArray(ks.keys) || ks.keys.length === 0 || !ks.keys.every(isNonEmptyString)) {
          pushIssue('SCHEMA_INVALID', `${prefix}.keys`, `${prefix}.keys must be a non-empty array of non-empty strings`);
        }
        if (!isPositiveNumber(ks.duration)) pushIssue('SCHEMA_INVALID', `${prefix}.duration`, `${prefix}.duration must be a positive number`);
      });
    }

    // captions
    if (!isObject(overlays.captions)) {
      pushIssue('SCHEMA_INVALID', 'timeline.overlays.captions', 'timeline.overlays.captions must be an object');
    } else {
      if (typeof overlays.captions.enabled !== 'boolean') {
        pushIssue('SCHEMA_INVALID', 'timeline.overlays.captions.enabled', 'timeline.overlays.captions.enabled must be a boolean');
      }
      if (!Array.isArray(overlays.captions.tracks)) {
        pushIssue('SCHEMA_INVALID', 'timeline.overlays.captions.tracks', 'timeline.overlays.captions.tracks must be an array');
      } else {
        overlays.captions.tracks.forEach((track, i) => {
          const prefix = `timeline.overlays.captions.tracks[${i}]`;
          if (!isObject(track)) {
            pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
            return;
          }
          if (!isNonEmptyString(track.language)) pushIssue('SCHEMA_INVALID', `${prefix}.language`, `${prefix}.language must be a non-empty string`);
          if (!Array.isArray(track.cues)) {
            pushIssue('SCHEMA_INVALID', `${prefix}.cues`, `${prefix}.cues must be an array`);
          } else {
            let prevStart = 0;
            track.cues.forEach((cue, j) => {
              const cuePrefix = `${prefix}.cues[${j}]`;
              if (!isObject(cue)) {
                pushIssue('SCHEMA_INVALID', cuePrefix, `${cuePrefix} must be an object`);
                return;
              }
              if (!isNonNegativeNumber(cue.start)) pushIssue('SCHEMA_INVALID', `${cuePrefix}.start`, `${cuePrefix}.start must be a non-negative number`);
              else {
                if (j > 0 && cue.start < prevStart) {
                  pushIssue('SCHEMA_INVALID', `${cuePrefix}.start`, `${cuePrefix}.start must be monotonically non-decreasing`);
                }
                prevStart = cue.start;
              }
              if (!isNonNegativeNumber(cue.end) || (isNonNegativeNumber(cue.start) && cue.end < cue.start)) {
                pushIssue('SCHEMA_INVALID', `${cuePrefix}.end`, `${cuePrefix}.end must be >= start`);
              }
              if (typeof cue.text !== 'string') pushIssue('SCHEMA_INVALID', `${cuePrefix}.text`, `${cuePrefix}.text must be a string`);
            });
          }
        });
      }
    }
  }

  // audio
  if (!isObject(timeline.audio)) {
    pushIssue('SCHEMA_INVALID', 'timeline.audio', 'timeline.audio must be an object');
  } else if (!Array.isArray(timeline.audio.tracks)) {
    pushIssue('SCHEMA_INVALID', 'timeline.audio.tracks', 'timeline.audio.tracks must be an array');
  } else {
    const seenAudioIds = new Set();
    timeline.audio.tracks.forEach((track, i) => {
      const prefix = `timeline.audio.tracks[${i}]`;
      if (!isObject(track)) {
        pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
        return;
      }
      if (!isNonEmptyString(track.id)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.id`, `${prefix}.id must be a non-empty string`);
      } else if (seenAudioIds.has(track.id)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.id`, `${prefix}.id (${track.id}) must be unique`);
      } else {
        seenAudioIds.add(track.id);
      }
      if (!AUDIO_TRACK_KINDS.includes(track.kind)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.kind`, `${prefix}.kind must be one of ${AUDIO_TRACK_KINDS.join(', ')}`);
      }
      if (!isNonEmptyString(track.src)) pushIssue('SCHEMA_INVALID', `${prefix}.src`, `${prefix}.src must be a non-empty string`);
      if (!isNonNegativeNumber(track.start)) pushIssue('SCHEMA_INVALID', `${prefix}.start`, `${prefix}.start must be a non-negative number`);
      if (track.volume !== undefined && (!isNonNegativeNumber(track.volume) || track.volume > 2)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.volume`, `${prefix}.volume must be between 0 and 2`);
      }
      if (track.narrationSegments !== undefined) {
        if (!Array.isArray(track.narrationSegments)) {
          pushIssue(
            'SCHEMA_INVALID',
            `${prefix}.narrationSegments`,
            `${prefix}.narrationSegments must be an array`
          );
        } else {
          track.narrationSegments.forEach((seg, si) => {
            const segPrefix = `${prefix}.narrationSegments[${si}]`;
            if (!isObject(seg)) {
              pushIssue('SCHEMA_INVALID', segPrefix, `${segPrefix} must be an object`);
              return;
            }
            if (!isNonNegativeNumber(seg.start)) {
              pushIssue('SCHEMA_INVALID', `${segPrefix}.start`, `${segPrefix}.start must be a non-negative number`);
            }
            if (
              seg.end !== undefined &&
              (!isNonNegativeNumber(seg.end) || (isNonNegativeNumber(seg.start) && seg.end < seg.start))
            ) {
              pushIssue('SCHEMA_INVALID', `${segPrefix}.end`, `${segPrefix}.end must be >= start`);
            }
            if (seg.duration !== undefined && !isNonNegativeNumber(seg.duration)) {
              pushIssue(
                'SCHEMA_INVALID',
                `${segPrefix}.duration`,
                `${segPrefix}.duration must be a non-negative number`
              );
            }
            if (seg.end === undefined && seg.duration === undefined) {
              pushIssue('SCHEMA_INVALID', segPrefix, `${segPrefix} must include end or duration`);
            }
            if (seg.stepIndex !== undefined && (!Number.isInteger(seg.stepIndex) || seg.stepIndex < 0)) {
              pushIssue(
                'SCHEMA_INVALID',
                `${segPrefix}.stepIndex`,
                `${segPrefix}.stepIndex must be a non-negative integer`
              );
            }
            if (seg.id !== undefined && !isNonEmptyString(seg.id)) {
              pushIssue('SCHEMA_INVALID', `${segPrefix}.id`, `${segPrefix}.id must be a non-empty string`);
            }
            if (seg.language !== undefined && !isNonEmptyString(seg.language)) {
              pushIssue('SCHEMA_INVALID', `${segPrefix}.language`, `${segPrefix}.language must be a non-empty string`);
            }
          });
        }
      }
    });
  }

  if (isObject(timeline.audio)) checkAudioCues(pushIssue, timeline.audio);

  // outputs
  if (!Array.isArray(timeline.outputs) || timeline.outputs.length === 0) {
    pushIssue('SCHEMA_INVALID', 'timeline.outputs', 'timeline.outputs must be a non-empty array');
  } else {
    const seenIds = new Set();
    timeline.outputs.forEach((output, i) => {
      const prefix = `timeline.outputs[${i}]`;
      if (!isObject(output)) {
        pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
        return;
      }
      if (!isNonEmptyString(output.id)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.id`, `${prefix}.id must be a non-empty string`);
      } else if (!SAFE_OUTPUT_ID_RE.test(output.id) || output.id.includes('..') || /[/\\\0]/.test(output.id)) {
        pushIssue(
          'SCHEMA_INVALID',
          `${prefix}.id`,
          `${prefix}.id (${output.id}) must match /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/ and must not contain ".."`
        );
      } else if (seenIds.has(output.id)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.id`, `${prefix}.id (${output.id}) must be unique`);
      } else {
        seenIds.add(output.id);
      }
      if (!OUTPUT_FORMATS.includes(output.format)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.format`, `${prefix}.format must be one of ${OUTPUT_FORMATS.join(', ')}`);
      }
      if (!isPositiveInteger(output.width)) pushIssue('SCHEMA_INVALID', `${prefix}.width`, `${prefix}.width must be a positive integer`);
      if (!isPositiveInteger(output.height)) pushIssue('SCHEMA_INVALID', `${prefix}.height`, `${prefix}.height must be a positive integer`);
      if (!isPositiveNumber(output.fps)) pushIssue('SCHEMA_INVALID', `${prefix}.fps`, `${prefix}.fps must be a positive number`);
      if (output.codec !== undefined && !isNonEmptyString(output.codec)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.codec`, `${prefix}.codec must be a non-empty string`);
      }
      if (output.loop !== undefined && typeof output.loop !== 'boolean') {
        pushIssue('SCHEMA_INVALID', `${prefix}.loop`, `${prefix}.loop must be a boolean`);
      }
      if (output.poster !== undefined && typeof output.poster !== 'boolean') {
        pushIssue('SCHEMA_INVALID', `${prefix}.poster`, `${prefix}.poster must be a boolean`);
      }
      if (output.colorSpace !== undefined && !COLOR_SPACES.includes(output.colorSpace)) {
        pushIssue('SCHEMA_INVALID', `${prefix}.colorSpace`, `${prefix}.colorSpace must be one of ${COLOR_SPACES.join(', ')}`);
      }
    });
  }

  // optional steps
  if (timeline.steps !== undefined) {
    if (!Array.isArray(timeline.steps)) {
      pushIssue('SCHEMA_INVALID', 'timeline.steps', 'timeline.steps must be an array');
    } else {
      let prevT = 0;
      timeline.steps.forEach((step, i) => {
        const prefix = `timeline.steps[${i}]`;
        if (!isObject(step)) {
          pushIssue('SCHEMA_INVALID', prefix, `${prefix} must be an object`);
          return;
        }
        if (!isNonNegativeNumber(step.t)) pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t must be a non-negative finite number`);
        else {
          if (i > 0 && step.t < prevT) {
            pushIssue('SCHEMA_INVALID', `${prefix}.t`, `${prefix}.t (${step.t}) must be monotonically non-decreasing (previous ${prevT})`);
          }
          prevT = step.t;
        }
        if (!isNonNegativeInteger(step.index)) pushIssue('SCHEMA_INVALID', `${prefix}.index`, `${prefix}.index must be a non-negative integer`);
        if (!isNonEmptyString(step.label)) pushIssue('SCHEMA_INVALID', `${prefix}.label`, `${prefix}.label must be a non-empty string`);
        if (step.duration !== undefined && !isNonNegativeNumber(step.duration)) {
          pushIssue('SCHEMA_INVALID', `${prefix}.duration`, `${prefix}.duration must be a non-negative finite number`);
        }
        if (step.end !== undefined && (!isNonNegativeNumber(step.end) || (isNonNegativeNumber(step.t) && step.end < step.t))) {
          pushIssue('SCHEMA_INVALID', `${prefix}.end`, `${prefix}.end must be a finite number >= t`);
        }
        if (step.narration !== undefined) {
          const narrCheck = validateStepNarration(step.narration, `${prefix}.narration`);
          for (const err of narrCheck.errors) pushIssue('SCHEMA_INVALID', `${prefix}.narration`, err);
        }
      });
    }
  }

  return attachNonEnumerableIssues({ ok: errors.length === 0, errors }, issues);
}

/** Return `{ ok, errors, issues }` with enumerable structured validation issues. */
export function validateTimelineDetailed(timeline) {
  const result = validateTimeline(timeline);
  return {
    ok: result.ok,
    errors: result.errors,
    issues: result.issues,
  };
}

/** Assert that `timeline` passes `validateTimeline`; throws a clear Error listing all violations. */
export function assertValidTimeline(timeline) {
  const result = validateTimeline(timeline);
  if (!result.ok) {
    throw Error(`Invalid timeline:\n- ${result.errors.join('\n- ')}`);
  }
  return timeline;
}

function formatKeystrokeLabel(modifiers, key) {
  const formattedKey =
    KEY_LABELS[key] ?? (key.length === 1 && /[a-z]/.test(key) ? key.toUpperCase() : key);
  if (modifiers.length === 0) return formattedKey;
  const parts = modifiers.map((mod) => MODIFIER_SYMBOLS[mod] ?? mod);
  const allSymbols = parts.every((part) => Object.values(MODIFIER_SYMBOLS).includes(part));
  return allSymbols ? `${parts.join('')}${formattedKey}` : `${parts.join('+')}+${formattedKey}`;
}

function formatModifiedClickLabel(modifiers) {
  const parts = modifiers.map((mod) => MODIFIER_SYMBOLS[mod] ?? mod);
  const allSymbols = parts.every((part) => Object.values(MODIFIER_SYMBOLS).includes(part));
  return allSymbols ? `${parts.join('')} Click` : `${parts.join('+')}+Click`;
}

function isSuppressedTypingKey(event) {
  if (event.typing === true) return true;
  const modifiers = event.modifiers ?? [];
  if (modifiers.length > 0) return false;
  const key = event.key;
  if (typeof key !== 'string' || Object.hasOwn(KEY_LABELS, key)) return false;
  const codePoints = [...key];
  return codePoints.length === 1 && !/^\p{Cc}$/u.test(key);
}

function normalizeBackground(background) {
  if (!background) {
    return { type: 'solid', color: '#0f172a' };
  }
  if (!isObject(background)) {
    throw Error('recipe.stage.background must be an object');
  }
  if (background.type === 'solid') {
    return { type: 'solid', color: background.color };
  }
  if (background.type === 'gradient') {
    return {
      type: 'gradient',
      angle: background.angle ?? 135,
      stops: Array.isArray(background.stops)
        ? background.stops.map((stop) => ({ color: stop?.color, offset: stop?.offset }))
        : background.stops,
    };
  }
  if (background.type === 'image') {
    return {
      type: 'image',
      src: background.src,
      fit: background.fit ?? 'cover',
    };
  }
  return { ...background };
}

function normalizeEasing(easing, fallback) {
  if (easing === undefined) return fallback;
  return EASING_ALIASES[easing] ?? easing;
}

function buildOutputProfiles(recipeOutputs, camera, take) {
  const presets = {
    'web-loop': {
      id: 'web-loop',
      format: 'webm',
      codec: 'vp9',
      width: Math.round(camera.outputWidth),
      height: Math.round(camera.outputHeight),
      fps: take.fps,
      loop: true,
      poster: true,
    },
    'youtube-master': {
      id: 'youtube-master',
      format: 'mp4',
      codec: 'h264',
      width: 2560,
      height: 1440,
      fps: Math.max(take.fps, 60),
      loop: false,
      poster: false,
    },
    shorts: {
      id: 'shorts',
      format: 'mp4',
      codec: 'h264',
      width: 1080,
      height: 1920,
      fps: Math.max(take.fps, 60),
      loop: false,
      poster: false,
    },
  };

  const requested = recipeOutputs ?? ['web-loop', 'youtube-master'];
  if (!Array.isArray(requested)) {
    throw Error('recipe.outputs must be an array of profile names or output specs');
  }
  return requested.map((entry) => {
    if (typeof entry === 'string') {
      const preset = presets[entry];
      if (!preset) throw Error(`Unknown output profile preset: ${entry}`);
      return { ...preset };
    }
    if (!isObject(entry)) {
      throw Error('Each entry in recipe.outputs must be a preset name or object');
    }
    const base = entry.preset && presets[entry.preset] ? presets[entry.preset] : {};
    const profile = {
      ...base,
      id: entry.id ?? base.id,
      format: entry.format ?? base.format,
      ...(entry.codec !== undefined || base.codec !== undefined ? { codec: entry.codec ?? base.codec } : {}),
      width: entry.width ?? base.width ?? Math.round(camera.outputWidth),
      height: entry.height ?? base.height ?? Math.round(camera.outputHeight),
      fps: entry.fps ?? base.fps ?? take.fps,
      ...(entry.loop !== undefined || base.loop !== undefined ? { loop: entry.loop ?? base.loop } : {}),
      ...(entry.poster !== undefined || base.poster !== undefined ? { poster: entry.poster ?? base.poster } : {}),
      ...(entry.colorSpace !== undefined || base.colorSpace !== undefined
        ? { colorSpace: entry.colorSpace ?? base.colorSpace }
        : {}),
    };
    return profile;
  });
}

function hasTrackedDragRelease(events, dragIndex, dragStartT, dragEndT, pointerAlreadyDown) {
  let sawDragDown = pointerAlreadyDown;
  for (let j = dragIndex + 1; j < events.length; j += 1) {
    const other = events[j];
    if (!isObject(other) || !isFiniteNumber(other.t)) continue;
    if (other.type === 'drag') return false;
    if (other.type === 'pointerdown') {
      if (!sawDragDown && other.t <= dragStartT + 0.05) {
        sawDragDown = true;
        continue;
      }
      return false;
    }
    if (other.type === 'pointerup') {
      return sawDragDown || other.t <= dragEndT + 0.1;
    }
  }
  return false;
}

/**
 * Compile viewport-space cursor samples from Event Track v1 events with consistent
 * drag `pressed` state tracking and drag end-sample parity across compiler and reviewer.
 * Touch pointer events (`pointerType: 'touch'`) draw a finger that is visible only while it
 * touches the screen, plus `TOUCH_LIFT_DURATION` seconds after it lifts.
 */
export function compileCursorSamples(events, duration = 0) {
  if (!Array.isArray(events)) return [];
  const cursorSamples = [];
  let pointerDown = false;
  let activeDragEndT = null;
  let pendingDragRelease = null;
  let pendingTouchHide = null;

  const pushCursorSample = (t, x, y, nextPressed, visible = true) => {
    const sample = {
      t: roundTime(t),
      x: normalizeZero(x),
      y: normalizeZero(y),
      pressed: nextPressed,
      visible,
    };
    const prev = cursorSamples[cursorSamples.length - 1];
    if (
      prev &&
      prev.t === sample.t &&
      prev.x === sample.x &&
      prev.y === sample.y &&
      prev.pressed === sample.pressed &&
      prev.visible === sample.visible
    ) {
      return;
    }
    cursorSamples.push(sample);
  };

  const flushPendingDragBefore = (nextT) => {
    if (!pendingDragRelease) return;
    if (nextT > pendingDragRelease.t) {
      pushCursorSample(pendingDragRelease.t, pendingDragRelease.x, pendingDragRelease.y, false, true);
      pendingDragRelease = null;
      if (!pointerDown) activeDragEndT = null;
    }
  };

  const flushPendingTouchHideBefore = (nextT) => {
    if (pendingTouchHide && nextT >= pendingTouchHide.t) {
      pushCursorSample(pendingTouchHide.t, pendingTouchHide.x, pendingTouchHide.y, false, false);
      pendingTouchHide = null;
    }
  };

  const currentPressed = (t) => pointerDown || (activeDragEndT !== null && t < activeDragEndT);

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (!isObject(event) || !isFiniteNumber(event.t)) continue;
    flushPendingDragBefore(event.t);
    flushPendingTouchHideBefore(event.t);
    if (event.pointerType === 'touch') {
      if (!isFiniteNumber(event.x) || !isFiniteNumber(event.y)) continue;
      // Before its first touch the finger is off screen.
      if (cursorSamples.length === 0 && event.t > 0) pushCursorSample(0, event.x, event.y, false, false);
      if (event.type === 'pointerdown') {
        pendingTouchHide = null;
        pointerDown = true;
        pushCursorSample(event.t, event.x, event.y, true, true);
      } else if (event.type === 'pointermove') {
        pushCursorSample(event.t, event.x, event.y, pointerDown, pointerDown);
      } else if (event.type === 'pointerup') {
        pointerDown = false;
        pushCursorSample(event.t, event.x, event.y, false, true);
        pendingTouchHide = { t: roundTime(event.t + TOUCH_LIFT_DURATION), x: event.x, y: event.y };
      }
      // A touch gesture event describes the motion the touch events already carry.
      continue;
    }
    if (activeDragEndT !== null && event.t >= activeDragEndT && !pointerDown) {
      activeDragEndT = null;
    }

    switch (event.type) {
      case 'pointermove': {
        if (!isFiniteNumber(event.x) || !isFiniteNumber(event.y)) break;
        if (pendingDragRelease && roundTime(event.t) === pendingDragRelease.t) {
          pushCursorSample(event.t, event.x, event.y, false, true);
          pendingDragRelease = null;
          activeDragEndT = null;
        } else {
          pushCursorSample(event.t, event.x, event.y, currentPressed(event.t), true);
        }
        break;
      }
      case 'pointerdown': {
        pointerDown = true;
        if (isFiniteNumber(event.x) && isFiniteNumber(event.y)) {
          pushCursorSample(event.t, event.x, event.y, true, true);
        }
        break;
      }
      case 'pointerup': {
        pointerDown = false;
        activeDragEndT = null;
        pendingDragRelease = null;
        if (isFiniteNumber(event.x) && isFiniteNumber(event.y)) {
          pushCursorSample(event.t, event.x, event.y, false, true);
        }
        break;
      }
      case 'wheel':
      case 'gesture': {
        if (isFiniteNumber(event.x) && isFiniteNumber(event.y)) {
          pushCursorSample(event.t, event.x, event.y, currentPressed(event.t), true);
        }
        break;
      }
      case 'drag': {
        if (
          !Array.isArray(event.from) ||
          event.from.length !== 2 ||
          !Array.isArray(event.to) ||
          event.to.length !== 2
        ) {
          break;
        }
        const [fromX, fromY] = event.from;
        const [toX, toY] = event.to;
        const dragDur = isNonNegativeNumber(event.duration) ? event.duration : 0;
        const rawEndT = event.t + dragDur;
        const endT = roundTime(
          duration > 0 ? Math.min(rawEndT, Math.max(duration, event.t)) : rawEndT
        );
        const trackedByPointerUp = hasTrackedDragRelease(
          events,
          i,
          event.t,
          endT,
          pointerDown
        );
        pushCursorSample(event.t, fromX, fromY, true, true);
        activeDragEndT = endT;
        if (!trackedByPointerUp) {
          pendingDragRelease = { t: endT, x: toX, y: toY };
        }
        break;
      }
    }
  }

  if (pendingDragRelease) {
    pushCursorSample(pendingDragRelease.t, pendingDragRelease.x, pendingDragRelease.y, false, true);
  }
  if (pendingTouchHide) {
    pushCursorSample(pendingTouchHide.t, pendingTouchHide.x, pendingTouchHide.y, false, false);
  }

  cursorSamples.sort((a, b) => a.t - b.t);
  return cursorSamples;
}

function compileOverlays(events, recipeOverlays, duration, input = 'mouse') {
  const cursorCfg = recipeOverlays?.cursor ?? {};
  if (cursorCfg.style === 'finger' && input !== 'touch') {
    throw Error('overlays.cursor.style "finger" needs a touch take (input: "touch")');
  }
  const rippleCfg = recipeOverlays?.ripples ?? {};
  const gestureCfg = recipeOverlays?.gestures ?? {};
  const keystrokeCfg = recipeOverlays?.keystrokes ?? {};
  const captionCfg = recipeOverlays?.captions ?? {};

  const rippleEnabled = rippleCfg.enabled !== false;
  const rippleDuration = rippleCfg.duration ?? 0.45;
  const gestureEnabled = gestureCfg.enabled !== false;
  const includeDragGesture = gestureCfg.includeDrag === true;
  const wheelDuration = gestureCfg.wheelDuration ?? 0.25;
  const gestureDefaultDuration = gestureCfg.duration ?? 0.35;
  const keystrokeEnabled = keystrokeCfg.enabled !== false;
  const keystrokeDuration = keystrokeCfg.duration ?? 1.2;
  const includeTyping = keystrokeCfg.includeTyping === true;

  const cursorSamples = compileCursorSamples(events, duration);
  const ripples = [];
  const gestures = [];
  const keystrokes = [];
  const steps = [];

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    switch (event.type) {
      case 'pointerdown': {
        if (rippleEnabled) {
          ripples.push({
            t: roundTime(event.t),
            x: normalizeZero(event.x),
            y: normalizeZero(event.y),
            button: event.button ?? 'left',
            duration: rippleDuration,
          });
        }
        const clickModifiers = Array.isArray(event.modifiers) ? event.modifiers : [];
        if (keystrokeEnabled && clickModifiers.length > 0) {
          keystrokes.push({
            t: roundTime(event.t),
            label: formatModifiedClickLabel(clickModifiers),
            keys: [...clickModifiers, 'Click'],
            duration: keystrokeDuration,
          });
        }
        break;
      }
      case 'wheel':
        if (gestureEnabled) {
          gestures.push({
            t: roundTime(event.t),
            kind: 'wheel',
            x: normalizeZero(event.x),
            y: normalizeZero(event.y),
            deltaX: normalizeZero(event.deltaX),
            deltaY: normalizeZero(event.deltaY),
            duration: isPositiveNumber(event.duration) ? event.duration : wheelDuration,
          });
        }
        break;
      case 'gesture':
        if (gestureEnabled && (event.kind !== 'drag' || event.pointerType !== 'touch' || includeDragGesture)) {
          gestures.push({
            t: roundTime(event.t),
            kind: event.kind,
            x: normalizeZero(event.x),
            y: normalizeZero(event.y),
            deltaX: normalizeZero(event.deltaX ?? 0),
            deltaY: normalizeZero(event.deltaY ?? 0),
            duration: isPositiveNumber(event.duration) ? event.duration : gestureDefaultDuration,
          });
        }
        break;
      case 'drag': {
        const [fromX, fromY] = event.from;
        const [toX, toY] = event.to;
        if (rippleEnabled) {
          const duplicateRipple = ripples.some(
            (r) => r.t === roundTime(event.t) && r.x === normalizeZero(fromX) && r.y === normalizeZero(fromY)
          );
          if (!duplicateRipple) {
            ripples.push({
              t: roundTime(event.t),
              x: normalizeZero(fromX),
              y: normalizeZero(fromY),
              button: event.button ?? 'left',
              duration: rippleDuration,
            });
          }
        }
        if (gestureEnabled && includeDragGesture) {
          gestures.push({
            t: roundTime(event.t),
            kind: 'drag',
            x: normalizeZero(fromX),
            y: normalizeZero(fromY),
            deltaX: normalizeZero(toX - fromX),
            deltaY: normalizeZero(toY - fromY),
            duration: isPositiveNumber(event.duration) ? event.duration : gestureDefaultDuration,
          });
        }
        break;
      }
      case 'key': {
        const action = event.action ?? 'press';
        if (keystrokeEnabled && action !== 'up' && (includeTyping || !isSuppressedTypingKey(event))) {
          const modifiers = event.modifiers ?? [];
          const normalizedKeyToken = event.key === ' ' ? 'Space' : event.key;
          keystrokes.push({
            t: roundTime(event.t),
            label: formatKeystrokeLabel(modifiers, event.key),
            keys: [...modifiers, normalizedKeyToken],
            duration: isPositiveNumber(event.duration) ? event.duration : keystrokeDuration,
          });
        }
        break;
      }
      case 'step': {
        const label = isNonEmptyString(event.label) ? event.label.trim() : `step-${event.index}`;
        steps.push({
          t: roundTime(event.t),
          index: event.index,
          label,
          ...(event.narration !== undefined ? { narration: structuredClone(event.narration) } : {}),
        });
        break;
      }
    }
  }

  return {
    overlays: {
      cursor: {
        enabled: cursorCfg.enabled !== false,
        style: cursorCfg.style ?? (input === 'touch' ? 'finger' : 'macos'),
        ...(cursorCfg.color !== undefined ? { color: cursorCfg.color } : {}),
        ...(cursorCfg.shadow !== undefined ? { shadow: cursorCfg.shadow } : {}),
        ...(cursorCfg.hidden !== undefined ? { hidden: cursorCfg.hidden } : {}),
        ...(cursorCfg.scale !== undefined ? { scale: cursorCfg.scale } : {}),
        samples: cursorSamples,
      },
      ripples,
      gestures,
      keystrokes,
      captions: {
        enabled: Boolean(captionCfg.enabled),
        tracks: Array.isArray(captionCfg.tracks) ? structuredClone(captionCfg.tracks) : [],
      },
    },
    steps,
  };
}

function clampCameraAxisToBox(center, halfSpan, minBound, maxBound) {
  const low = minBound + halfSpan;
  const high = maxBound - halfSpan;
  if (low <= high) {
    return Math.min(high, Math.max(low, center));
  }
  const coverLow = maxBound - halfSpan;
  const coverHigh = minBound + halfSpan;
  return Math.min(coverHigh, Math.max(coverLow, center));
}

function clampCameraAxisToStage(center, halfSpan, stageSpan) {
  const low = halfSpan;
  const high = stageSpan - halfSpan;
  return low <= high ? Math.min(high, Math.max(low, center)) : stageSpan / 2;
}

function inferStepTargetViewportPoint(events, stepEventIndex, cursor, viewportWidth, viewportHeight) {
  const stepEvent = events[stepEventIndex];
  if (
    Array.isArray(stepEvent?.target) &&
    stepEvent.target.length === 2 &&
    stepEvent.target.every(isFiniteNumber)
  ) {
    return [stepEvent.target[0], stepEvent.target[1]];
  }
  for (let j = stepEventIndex + 1; j < events.length; j += 1) {
    const next = events[j];
    if (!isObject(next)) continue;
    if (next.type === 'step') break;
    if (
      (next.type === 'pointerdown' || next.type === 'wheel' || next.type === 'gesture') &&
      isFiniteNumber(next.x) &&
      isFiniteNumber(next.y)
    ) {
      return [next.x, next.y];
    }
    if (
      next.type === 'drag' &&
      Array.isArray(next.from) &&
      next.from.length === 2 &&
      Array.isArray(next.to) &&
      next.to.length === 2
    ) {
      return [(next.from[0] + next.to[0]) / 2, (next.from[1] + next.to[1]) / 2];
    }
  }
  if (isFiniteNumber(stepEvent?.t) && cursor?.samples?.length > 0) {
    const sampled = sampleCursor(cursor, stepEvent.t);
    if (sampled) return [sampled.x, sampled.y];
  }
  return [viewportWidth / 2, viewportHeight / 2];
}

/**
 * Compile smooth, stage- and window-clamped camera keyframes locked to real captured `step`
 * timestamps when `eventTrack.events` contains per-step `camera` hints.
 */
export function compileStepCameraKeyframes({
  events,
  viewportWidth,
  viewportHeight,
  stage,
  window: win,
  outputWidth,
  outputHeight,
  cursor,
} = {}) {
  if (!Array.isArray(events)) return null;
  const stepHints = [];
  events.forEach((event, eventIndex) => {
    if (isObject(event) && event.type === 'step' && event.camera !== undefined && isFiniteNumber(event.t)) {
      stepHints.push({ event, eventIndex });
    }
  });
  if (stepHints.length === 0) return null;

  const clampPose = (vx, vy, zoom, clampToWindowFlag) => {
    let x = win.x + (vx / viewportWidth) * win.width;
    let y = win.y + (vy / viewportHeight) * win.height;
    const shouldClampToWindow = clampToWindowFlag ?? (isPositiveNumber(zoom) && zoom > 1);
    if (
      isFiniteNumber(x) &&
      isFiniteNumber(y) &&
      isPositiveNumber(zoom) &&
      isPositiveNumber(outputWidth) &&
      isPositiveNumber(outputHeight) &&
      isPositiveNumber(stage.width) &&
      isPositiveNumber(stage.height)
    ) {
      const halfW = outputWidth / (2 * zoom);
      const halfH = outputHeight / (2 * zoom);
      if (shouldClampToWindow && isPositiveNumber(win.width) && isPositiveNumber(win.height)) {
        x = clampCameraAxisToBox(x, halfW, win.x, win.x + win.width);
        y = clampCameraAxisToBox(y, halfH, win.y, win.y + win.height);
      }
      x = clampCameraAxisToStage(x, halfW, stage.width);
      y = clampCameraAxisToStage(y, halfH, stage.height);
    }
    return {
      x: normalizeZero(x),
      y: normalizeZero(y),
      zoom,
    };
  };

  const resolvedSteps = stepHints.map(({ event, eventIndex }) => {
    const check = validateStepCameraHint(event.camera, `eventTrack.events[${eventIndex}].camera`);
    if (!check.ok) {
      throw Error(`Invalid step camera hint:\n- ${check.errors.join('\n- ')}`);
    }
    if (event.camera === 'wide') {
      const pose = clampPose(viewportWidth / 2, viewportHeight / 2, 1, false);
      return {
        t: roundTime(event.t),
        ...pose,
        easing: DEFAULT_STEP_CAMERA_EASING,
        lead: DEFAULT_STEP_CAMERA_LEAD,
        hold: DEFAULT_STEP_CAMERA_HOLD,
      };
    }

    const hint = event.camera;
    const zoom = hint.zoom ?? 1;
    const targetSpec =
      hint.target ??
      (zoom <= 1
        ? 'window'
        : Array.isArray(event.target)
          ? 'target'
          : cursor?.samples?.length > 0
            ? 'pointer'
            : 'window');

    let vx;
    let vy;
    if (targetSpec === 'window') {
      [vx, vy] = [viewportWidth / 2, viewportHeight / 2];
    } else if (targetSpec === 'target') {
      [vx, vy] = inferStepTargetViewportPoint(events, eventIndex, cursor, viewportWidth, viewportHeight);
    } else if (targetSpec === 'pointer') {
      if (cursor?.samples?.length > 0) {
        const sampled = sampleCursor(cursor, event.t);
        [vx, vy] = sampled ? [sampled.x, sampled.y] : [viewportWidth / 2, viewportHeight / 2];
      } else {
        [vx, vy] = [viewportWidth / 2, viewportHeight / 2];
      }
    } else if (Array.isArray(targetSpec)) {
      [vx, vy] = targetSpec;
    } else {
      [vx, vy] = [targetSpec.x, targetSpec.y];
    }

    const pose = clampPose(vx, vy, zoom, hint.clampToWindow);
    return {
      t: roundTime(event.t),
      ...pose,
      easing: normalizeEasing(hint.easing, DEFAULT_STEP_CAMERA_EASING),
      lead: hint.lead ?? DEFAULT_STEP_CAMERA_LEAD,
      hold: hint.hold ?? DEFAULT_STEP_CAMERA_HOLD,
    };
  });

  const samePose = (a, b) =>
    Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS && Math.abs(a.zoom - b.zoom) < EPS;

  const widePose = clampPose(viewportWidth / 2, viewportHeight / 2, 1, false);
  const keyframes = [];
  const first = resolvedSteps[0];

  if (first.t <= EPS) {
    keyframes.push({
      t: 0,
      x: first.x,
      y: first.y,
      zoom: first.zoom,
      easing: 'linear',
    });
  } else {
    keyframes.push({
      t: 0,
      x: widePose.x,
      y: widePose.y,
      zoom: widePose.zoom,
      easing: 'linear',
    });
    if (!samePose(widePose, first)) {
      const leadStart = roundTime(Math.max(0, first.t - first.lead));
      if (leadStart > EPS) {
        keyframes.push({
          t: leadStart,
          x: widePose.x,
          y: widePose.y,
          zoom: widePose.zoom,
          easing: 'linear',
        });
      }
      keyframes.push({
        t: first.t,
        x: first.x,
        y: first.y,
        zoom: first.zoom,
        easing: first.easing,
      });
    }
  }

  for (let k = 1; k < resolvedSteps.length; k += 1) {
    const prev = resolvedSteps[k - 1];
    const curr = resolvedSteps[k];
    const lastKf = keyframes[keyframes.length - 1];
    if (samePose(lastKf, curr)) continue;

    const anchorT = Math.max(lastKf.t, prev.t);
    const currT = Math.max(anchorT, curr.t);
    const gap = currT - anchorT;

    if (gap <= EPS) {
      if (curr.lead === 0) {
        if (lastKf.t < currT) {
          keyframes.push({
            t: currT,
            x: lastKf.x,
            y: lastKf.y,
            zoom: lastKf.zoom,
            easing: 'linear',
          });
        }
        keyframes.push({
          t: currT,
          x: curr.x,
          y: curr.y,
          zoom: curr.zoom,
          easing: curr.easing,
        });
      } else {
        keyframes[keyframes.length - 1] = {
          t: currT,
          x: curr.x,
          y: curr.y,
          zoom: curr.zoom,
          easing: keyframes.length === 1 ? 'linear' : curr.easing,
        };
      }
      continue;
    }

    const requestedSpan = prev.hold + curr.lead;
    let departT;
    if (requestedSpan <= 0) {
      departT = currT;
    } else if (gap >= requestedSpan) {
      departT = roundTime(currT - curr.lead);
    } else {
      departT = roundTime(anchorT + prev.hold * (gap / requestedSpan));
    }
    departT = Math.min(currT, Math.max(anchorT, departT));

    if (departT > lastKf.t + EPS) {
      keyframes.push({
        t: departT,
        x: lastKf.x,
        y: lastKf.y,
        zoom: lastKf.zoom,
        easing: 'linear',
      });
    } else if (curr.lead === 0 && departT === currT && lastKf.t < currT) {
      keyframes.push({
        t: currT,
        x: lastKf.x,
        y: lastKf.y,
        zoom: lastKf.zoom,
        easing: 'linear',
      });
    }

    keyframes.push({
      t: currT,
      x: curr.x,
      y: curr.y,
      zoom: curr.zoom,
      easing: curr.easing,
    });
  }

  return keyframes;
}

/** Fill in lens defaults and normalize its focus track; `validateTimeline` reports what is malformed. */
function compileLens(lens) {
  if (!isObject(lens)) return lens;
  return {
    ...(lens.enabled !== undefined ? { enabled: lens.enabled } : {}),
    blur: lens.blur ?? DEFAULT_LENS_BLUR,
    band: lens.band ?? DEFAULT_LENS_BAND,
    near: lens.near ?? DEFAULT_LENS_NEAR,
    angle: lens.angle ?? DEFAULT_LENS_ANGLE,
    focus: Array.isArray(lens.focus)
      ? lens.focus.map((kf, index) =>
          isObject(kf)
            ? {
                t: isFiniteNumber(kf.t) ? roundTime(kf.t) : kf.t,
                target: structuredClone(kf.target),
                easing: normalizeEasing(kf.easing, index === 0 ? 'linear' : 'ease-in-out'),
              }
            : kf
        )
      : lens.focus,
  };
}

/** Whether an event is an input a step's `sound` can land on: a press of a button, finger or key. */
export function isStepActionEvent(event) {
  return event.type === 'pointerdown' || (event.type === 'key' && event.action !== 'up');
}

function defaultCueForEvent(event, typedCount) {
  if (event.type === 'pointerdown') return { cue: 'tap', emphasis: 'subtle' };
  if (!isStepActionEvent(event)) return null;
  if (event.typing === true) {
    return {
      cue: 'type',
      emphasis: 'subtle',
      pitch: TYPE_CUE_PITCHES[typedCount % TYPE_CUE_PITCHES.length],
      pan: TYPE_CUE_PANS[typedCount % TYPE_CUE_PANS.length],
    };
  }
  return SELECT_CUE_KEYS.has(event.key) ? { cue: 'select', emphasis: 'subtle' } : null;
}

/**
 * Compile semantic UI sound cues `[{ t, cue, emphasis?, pitch?, pan?, volume? }]` from an Event
 * Track v1 payload. Typed characters, which the keystroke overlay leaves out, are included.
 *
 * A step's `sound` lands on the step's first press (button, finger or key), in place of any default
 * cue there, and not on the step marker. A step marked `interactive: false` made no press, so its
 * sound plays at `step.t` and leaves the presses of later, unmarked steps alone. Without that field
 * the step owns every press up to the next step marker.
 * `options.duration` (default: the recorded video's) drops cues at or after the end of the take.
 */
export function compileAudioCues(eventTrack, { duration = eventTrack?.video?.duration } = {}) {
  const events = Array.isArray(eventTrack?.events) ? eventTrack.events : [];
  const cues = [];
  let typedCount = 0;
  let pendingSound = null;

  const flushPendingSound = () => {
    if (pendingSound) cues.push(pendingSound);
    pendingSound = null;
  };

  for (const event of events) {
    if (!isObject(event) || !isFiniteNumber(event.t)) continue;
    if (event.type === 'step') {
      flushPendingSound();
      if (event.sound !== undefined) {
        const check = validateStepSound(event.sound, 'step.sound');
        if (!check.ok) throw Error(`Invalid step sound:\n- ${check.errors.join('\n- ')}`);
        const { cue, emphasis, volume } = typeof event.sound === 'string' ? { cue: event.sound } : event.sound;
        pendingSound = {
          t: roundTime(event.t),
          cue,
          emphasis: emphasis ?? 'subtle',
          ...(volume !== undefined ? { volume } : {}),
        };
        if (event.interactive === false) flushPendingSound();
      }
      continue;
    }
    if (pendingSound && isStepActionEvent(event)) {
      cues.push({ ...pendingSound, t: roundTime(event.t) });
      pendingSound = null;
      continue;
    }
    const defaultCue = defaultCueForEvent(event, typedCount);
    if (!defaultCue) continue;
    if (defaultCue.cue === 'type') typedCount += 1;
    cues.push({ t: roundTime(event.t), ...defaultCue });
  }
  flushPendingSound();

  return cues
    .filter((cue) => !isPositiveNumber(duration) || cue.t < duration)
    .sort((a, b) => a.t - b.t);
}

/** An explicit `audio.cues` array is the whole score; `timbre`, `sfx: 'ruido'` or `cues: true` compile one. */
function resolveRecipeCues(audio, eventTrack, duration) {
  if (!isObject(audio) || audio.cues === false) return undefined;
  if (audio.cues !== undefined && audio.cues !== true) {
    if (!Array.isArray(audio.cues)) return audio.cues;
    const cues = audio.cues.map((cue) =>
      isObject(cue) && isFiniteNumber(cue.t) ? { ...cue, t: roundTime(cue.t) } : cue
    );
    return cues.every((cue) => isFiniteNumber(cue?.t)) ? cues.sort((a, b) => a.t - b.t) : cues;
  }
  if (audio.cues === true || audio.timbre !== undefined || audio.sfx === 'ruido') {
    return compileAudioCues(eventTrack, { duration });
  }
  return undefined;
}

/**
 * Compile a take reference, Event Track v1 payload, and recipe presentation options into a
 * deterministic, schema-validated `timeline.json` v1 object.
 */
export function compileTimeline({ take, eventTrack, recipe = {} } = {}) {
  const trackCheck = validateEventTrack(eventTrack);
  if (!trackCheck.ok) {
    throw Error(`Invalid event track:\n- ${trackCheck.errors.join('\n- ')}`);
  }
  if (!isObject(recipe)) {
    throw Error('recipe must be an object');
  }
  const effectiveRecipe = isObject(recipe.presentation)
    ? { ...recipe, ...recipe.presentation }
    : recipe;

  const takeColorSpace =
    take?.colorSpace ?? effectiveRecipe.colorSpace ?? eventTrack.video?.colorSpace;
  const resolvedTake = {
    video: take?.video ?? eventTrack.video?.file,
    eventTrack: take?.eventTrack ?? (typeof eventTrack.file === 'string' ? eventTrack.file : 'event-track.json'),
    width: take?.width ?? eventTrack.video?.width,
    height: take?.height ?? eventTrack.video?.height,
    fps: take?.fps ?? eventTrack.video?.fps,
    duration: take?.duration ?? eventTrack.video?.duration,
    frames: take?.frames ?? eventTrack.video?.frames,
    captureMode: take?.captureMode ?? eventTrack.captureMode,
    ...(takeColorSpace !== undefined ? { colorSpace: takeColorSpace } : {}),
    viewport: {
      width: take?.viewport?.width ?? eventTrack.viewport?.width,
      height: take?.viewport?.height ?? eventTrack.viewport?.height,
      deviceScaleFactor: take?.viewport?.deviceScaleFactor ?? eventTrack.viewport?.deviceScaleFactor,
    },
  };

  const viewportWidth = resolvedTake.viewport.width;
  const viewportHeight = resolvedTake.viewport.height;
  if (!isPositiveNumber(viewportWidth) || !isPositiveNumber(viewportHeight)) {
    throw Error('take/eventTrack must specify positive viewport width and height');
  }

  const recipeStage = effectiveRecipe.stage ?? {};
  const recipeWindow = effectiveRecipe.window ?? {};
  const recipeCamera = effectiveRecipe.camera ?? {};
  if (recipeCamera.fromSteps !== undefined && typeof recipeCamera.fromSteps !== 'boolean') {
    throw Error('recipe.camera.fromSteps must be a boolean');
  }

  const padding = recipeStage.padding ?? 120;
  const frame = recipeWindow.frame ?? 'none';
  const windowWidth = recipeWindow.width ?? viewportWidth;
  const windowHeight = recipeWindow.height ?? viewportHeight;
  const outputWidth = recipeCamera.outputWidth ?? viewportWidth;
  const outputHeight = recipeCamera.outputHeight ?? viewportHeight;

  const stageWidth = recipeStage.width ?? Math.max(outputWidth, windowWidth + padding * 2);
  const stageHeight = recipeStage.height ?? Math.max(outputHeight, windowHeight + padding * 2);

  const stage = {
    width: normalizeZero(stageWidth),
    height: normalizeZero(stageHeight),
    background: normalizeBackground(recipeStage.background),
    padding: normalizeZero(padding),
    ...(recipeStage.color !== undefined ? { color: recipeStage.color } : {}),
  };

  const windowX = recipeWindow.x ?? (stage.width - windowWidth) / 2;
  const windowY = recipeWindow.y ?? (stage.height - windowHeight) / 2;
  const win = {
    frame,
    ...(recipeWindow.title !== undefined ? { title: recipeWindow.title } : {}),
    x: normalizeZero(windowX),
    y: normalizeZero(windowY),
    width: normalizeZero(windowWidth),
    height: normalizeZero(windowHeight),
    borderRadius: normalizeZero(recipeWindow.borderRadius ?? (frame === 'none' ? 0 : frame === 'macos-inset' ? 20 : 12)),
    shadow: recipeWindow.shadow ?? frame !== 'none',
    ...(recipeWindow.trafficLights !== undefined ? { trafficLights: recipeWindow.trafficLights } : {}),
  };

  const { overlays, steps } = compileOverlays(
    eventTrack.events,
    effectiveRecipe.overlays,
    resolvedTake.duration ?? 0,
    eventTrack.input ?? 'mouse'
  );
  const cursorTrackForCamera = {
    enabled: true,
    style: 'macos',
    samples: overlays.cursor.samples,
  };

  const resolveTargetViewportPoint = (target, kfTime, index) => {
    if (target === 'window') {
      return [viewportWidth / 2, viewportHeight / 2];
    }
    if (target === 'pointer') {
      if (isFiniteNumber(kfTime) && cursorTrackForCamera.samples.length > 0) {
        const sampled = sampleCursor(cursorTrackForCamera, kfTime);
        if (sampled) return [sampled.x, sampled.y];
      }
      return [viewportWidth / 2, viewportHeight / 2];
    }
    if (Array.isArray(target) && target.length === 2 && target.every(isFiniteNumber)) {
      return [target[0], target[1]];
    }
    if (isObject(target) && isFiniteNumber(target.x) && isFiniteNumber(target.y)) {
      return [target.x, target.y];
    }
    throw Error(
      `Invalid camera keyframe target at timeline.camera.keyframes[${index}]: expected "pointer", "window", or [vx, vy]`
    );
  };

  const compileRawKeyframes = (list, refWidth, refHeight, labelPrefix) =>
    list.map((kf, index) => {
      if (!isObject(kf)) return kf;
      if (kf.clampToWindow !== undefined && typeof kf.clampToWindow !== 'boolean') {
        throw Error(`${labelPrefix}[${index}].clampToWindow must be a boolean`);
      }
      if (kf.focus !== undefined) {
        throw Error(`${labelPrefix}[${index}].focus is not supported; use target`);
      }
      const zoom = kf.zoom ?? 1;
      const rawTarget = kf.target;
      const hasDeclarativeTarget = rawTarget !== undefined;
      const usesViewportTarget = kf.viewportX !== undefined || kf.viewportY !== undefined;

      let targetX;
      let targetY;
      if (hasDeclarativeTarget) {
        const [vx, vy] = resolveTargetViewportPoint(rawTarget, kf.t, index);
        targetX = win.x + (vx / viewportWidth) * win.width;
        targetY = win.y + (vy / viewportHeight) * win.height;
      } else if (usesViewportTarget) {
        targetX = win.x + ((kf.viewportX ?? viewportWidth / 2) / viewportWidth) * win.width;
        targetY = win.y + ((kf.viewportY ?? viewportHeight / 2) / viewportHeight) * win.height;
      } else {
        targetX = kf.x ?? stage.width / 2;
        targetY = kf.y ?? stage.height / 2;
      }

      const shouldClampToWindow = kf.clampToWindow ?? (hasDeclarativeTarget && isPositiveNumber(zoom) && zoom > 1);
      const shouldClampToStage = shouldClampToWindow || hasDeclarativeTarget;

      if (
        (shouldClampToWindow || shouldClampToStage) &&
        isFiniteNumber(targetX) &&
        isFiniteNumber(targetY) &&
        isPositiveNumber(zoom) &&
        isPositiveNumber(refWidth) &&
        isPositiveNumber(refHeight) &&
        isPositiveNumber(stage.width) &&
        isPositiveNumber(stage.height)
      ) {
        const { halfW, halfH } = cameraVisibleHalfExtents({ ...kf, zoom }, refWidth, refHeight);
        if (shouldClampToWindow && isPositiveNumber(win.width) && isPositiveNumber(win.height)) {
          targetX = clampCameraAxisToBox(targetX, halfW, win.x, win.x + win.width);
          targetY = clampCameraAxisToBox(targetY, halfH, win.y, win.y + win.height);
        }
        targetX = clampCameraAxisToStage(targetX, halfW, stage.width);
        targetY = clampCameraAxisToStage(targetY, halfH, stage.height);
      }

      return {
        t: isFiniteNumber(kf.t) ? roundTime(kf.t) : kf.t,
        x: isFiniteNumber(targetX) ? normalizeZero(targetX) : targetX,
        y: isFiniteNumber(targetY) ? normalizeZero(targetY) : targetY,
        zoom,
        easing: normalizeEasing(kf.easing, index === 0 ? 'linear' : 'ease-in-out'),
        ...(kf.pitch !== undefined ? { pitch: kf.pitch } : {}),
        ...(kf.yaw !== undefined ? { yaw: kf.yaw } : {}),
        ...(kf.fadeIn !== undefined ? { fadeIn: kf.fadeIn } : {}),
        ...(kf.fadeOut !== undefined ? { fadeOut: kf.fadeOut } : {}),
      };
    });

  const rawKeyframes = recipeCamera.keyframes;
  let keyframes = null;

  if (Array.isArray(rawKeyframes) && rawKeyframes.length > 0) {
    keyframes = compileRawKeyframes(rawKeyframes, outputWidth, outputHeight, 'timeline.camera.keyframes');
  } else if (recipeCamera.fromSteps !== false) {
    keyframes = compileStepCameraKeyframes({
      events: eventTrack.events,
      viewportWidth,
      viewportHeight,
      stage,
      window: win,
      outputWidth,
      outputHeight,
      cursor: cursorTrackForCamera,
    });
  }

  if (!keyframes) {
    keyframes = [
      {
        t: 0,
        x: normalizeZero(stage.width / 2),
        y: normalizeZero(stage.height / 2),
        zoom: 1,
        easing: 'linear',
      },
    ];
  }

  const camera = {
    outputWidth: normalizeZero(outputWidth),
    outputHeight: normalizeZero(outputHeight),
    keyframes,
    ...(recipeCamera.lens !== undefined ? { lens: compileLens(recipeCamera.lens) } : {}),
  };

  const outputs = buildOutputProfiles(effectiveRecipe.outputs, camera, resolvedTake);

  if (recipeCamera.verticalKeyframes !== undefined) {
    if (Array.isArray(recipeCamera.verticalKeyframes) && recipeCamera.verticalKeyframes.length > 0) {
      const portraitOut = outputs.find(
        (o) => isObject(o) && isPositiveNumber(o.width) && isPositiveNumber(o.height) && o.height > o.width
      );
      const portraitAspect = portraitOut
        ? portraitOut.width / portraitOut.height
        : DEFAULT_PORTRAIT_ASPECT_RATIO;
      const verticalBase =
        isPositiveNumber(stage.width) && isPositiveNumber(stage.height)
          ? portraitBaseDimensions(stage, portraitAspect)
          : { width: outputWidth, height: outputHeight };
      camera.verticalKeyframes = compileRawKeyframes(
        recipeCamera.verticalKeyframes,
        verticalBase.width,
        verticalBase.height,
        'timeline.camera.verticalKeyframes'
      );
    } else {
      camera.verticalKeyframes = recipeCamera.verticalKeyframes;
    }
  }

  const audio = {
    tracks: Array.isArray(effectiveRecipe.audio?.tracks) ? structuredClone(effectiveRecipe.audio.tracks) : [],
    ...(effectiveRecipe.audio?.timbre !== undefined ? { timbre: effectiveRecipe.audio.timbre } : {}),
  };
  const cues = resolveRecipeCues(effectiveRecipe.audio, eventTrack, resolvedTake.duration);
  if (cues !== undefined) audio.cues = cues;

  const timeline = {
    version: TIMELINE_VERSION,
    take: resolvedTake,
    stage,
    window: win,
    camera,
    overlays,
    audio,
    outputs,
    steps,
  };

  return assertValidTimeline(timeline);
}
