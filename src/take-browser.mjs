import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { helpers, storyUrl } from './browser.mjs';
import { resolveChromiumExecutable } from './internal/chromium.mjs';
import { assertPathInsideDir, moveFileAtomic, sha256, writeFileAtomic } from './internal/fs-paths.mjs';
import { buildColorEncodeArgs, probeVideo } from './internal/media.mjs';
import {
  GESTURE_KINDS as TIMELINE_GESTURE_KINDS,
  TAKE_INPUTS,
  applyEasing,
  validateEventTrack as checkEventTrackSchema,
  validateStepCameraHint,
  validateStepNarration,
  validateStepSound,
  isStepActionEvent,
} from './timeline.mjs';

export { resolveChromiumExecutable };

const exec = promisify(execFile);

function toAbortError(sig) {
  if (sig?.reason instanceof Error) return sig.reason;
  const message =
    typeof sig?.reason === 'string' && sig.reason.length > 0
      ? sig.reason
      : 'Browser take capture aborted';
  return new DOMException(message, 'AbortError');
}

function throwIfAborted(sig) {
  if (sig?.aborted) {
    throw toAbortError(sig);
  }
}

function sleep(ms, sig) {
  throwIfAborted(sig);
  const waitMs = Math.max(0, ms);
  if (waitMs === 0) return Promise.resolve();
  if (!sig) {
    return new Promise((done) => setTimeout(done, waitMs));
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(toAbortError(sig));
    };
    const timer = setTimeout(() => {
      sig.removeEventListener('abort', onAbort);
      resolvePromise();
    }, waitMs);
    sig.addEventListener('abort', onAbort, { once: true });
  });
}

const roundTime = (seconds) => Math.max(0, Number(seconds.toFixed(4)));
const roundCoord = (px) => Number(px.toFixed(2));

export const CAPTURE_MODES = Object.freeze(['quality', 'headless']);
export const CAPTURE_BACKENDS = Object.freeze(['auto', 'tab-capture', 'screencast']);
export const BROWSER_CAPTURE_PHASES = Object.freeze([
  'idle',
  'launching',
  'preparing',
  'recording',
  'draining',
  'encoding',
  'closed',
]);
const BUTTONS = new Set(['left', 'middle', 'right']);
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
const GESTURE_KINDS = new Set(TIMELINE_GESTURE_KINDS);
const KEY_ACTIONS = new Set(['press', 'down', 'up']);
const MODIFIER_MAP = new Map([
  ['meta', 'Meta'], ['cmd', 'Meta'], ['command', 'Meta'], ['super', 'Meta'],
  ['control', 'Control'], ['ctrl', 'Control'],
  ['alt', 'Alt'], ['option', 'Alt'], ['opt', 'Alt'],
  ['shift', 'Shift'],
]);
const VALID_MODIFIERS = new Set(['Meta', 'Control', 'Alt', 'Shift']);
export const TOUCH_STEP_TYPES = Object.freeze(['tap', 'swipe', 'longPress', 'touchdown', 'touchmove', 'touchup']);
const TOUCH_STEPS = new Set(TOUCH_STEP_TYPES);
const MOUSE_STEPS = new Set([
  'move', 'hover', 'click', 'dblclick', 'pointerdown', 'pointerup', 'drag', 'wheel', 'gesture', 'scrollGesture',
]);
export const PATH_EASINGS = Object.freeze([
  'minimum-jerk', 'linear', 'ease-in', 'ease-out', 'ease-in-out', 'sine-in-out', 'quint-in-out', 'expo-out', 'smoothstep',
]);
/** Widest window border (left plus right, CSS px) Playwright adds around a viewport, on Windows. */
const WINDOW_FRAME_ALLOWANCE = 16;
/** Contact radius of a fingertip in CSS px, sent with every touch point. */
const TOUCH_RADIUS = 11.5;

export function validateTakeInput(input) {
  if (typeof input !== 'string' || !TAKE_INPUTS.includes(input)) {
    throw Error(`Invalid browser take input: ${JSON.stringify(input)}; expected "mouse" or "touch"`);
  }
  return input;
}

/** Progress along a path at `u` in [0, 1] for a named easing (`minimum-jerk` by default). */
export function pathEasing(easing = 'minimum-jerk', u) {
  if (!PATH_EASINGS.includes(easing)) {
    throw Error(`Unsupported path easing: ${JSON.stringify(easing)}; expected one of ${PATH_EASINGS.join(', ')}`);
  }
  return easing === 'minimum-jerk' ? minimumJerk(u) : applyEasing(easing, u);
}

/** Default seconds for a finger to travel `distance` CSS px while touching (slower than a mouse glide). */
export function defaultTouchMoveDuration(distance) {
  if (!(distance >= 0.5)) return 0;
  return Math.min(1.2, Math.max(0.25, 0.25 + distance * 0.0012));
}

export function validateCaptureMode(mode) {
  if (typeof mode !== 'string' || !CAPTURE_MODES.includes(mode)) {
    throw Error(`Invalid capture mode: ${JSON.stringify(mode)}; expected "quality" or "headless"`);
  }
  return mode;
}

export function validateCaptureBackend(backend) {
  if (typeof backend !== 'string' || !CAPTURE_BACKENDS.includes(backend)) {
    throw Error(
      `Invalid capture backend: ${JSON.stringify(backend)}; expected "auto", "tab-capture", or "screencast"`
    );
  }
  return backend;
}

function validateWindowless(windowless) {
  if (typeof windowless !== 'boolean') {
    throw Error(`Invalid windowless: ${JSON.stringify(windowless)}; expected true or false`);
  }
  return windowless;
}

export function resolveCaptureBackend({ captureBackend = 'auto', captureMode = 'headless' } = {}) {
  const mode = validateCaptureMode(captureMode);
  const requested = validateCaptureBackend(captureBackend);
  if (requested === 'auto') {
    return mode === 'quality' ? 'tab-capture' : 'screencast';
  }
  if (requested === 'tab-capture' && mode === 'headless') {
    throw Error('Capture backend "tab-capture" requires captureMode "quality"');
  }
  return requested;
}

function extractInsecureHttpOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function buildBrowserLaunchArgs({
  mode = 'headless',
  backend = 'screencast',
  colorSpace = 'srgb',
  url,
  titleToken,
  input = 'mouse',
  windowless = false,
  deviceScaleFactor = 1,
  browserArgs = [],
} = {}) {
  const args = [];
  if (windowless) {
    // Chrome's own windowless mode, unlike the headless shell, still captures tabs at 60 fps. It has no Retina display,
    // and a capture enlarges a 1x tab at most twice, so the scale is set for the whole browser.
    args.push('--headless=new', '--hide-scrollbars', `--force-device-scale-factor=${deviceScaleFactor}`);
  }
  if (input === 'touch') {
    // Expose the Touch Events API ('ontouchstart' in window) as a phone browser does.
    args.push('--touch-events=enabled');
  }
  if (mode === 'quality') {
    args.push(
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
    );
  }
  if (backend === 'tab-capture') {
    if (!titleToken || typeof titleToken !== 'string') {
      throw Error('tab-capture backend requires a non-empty titleToken');
    }
    args.push(
      `--auto-select-tab-capture-source-by-title=${titleToken}`,
      '--enable-usermedia-screen-capturing',
    );
    const insecureOrigin = extractInsecureHttpOrigin(url);
    if (insecureOrigin) {
      args.push(`--unsafely-treat-insecure-origin-as-secure=${insecureOrigin}`);
    }
  }
  if (colorSpace === 'p3') {
    args.push('--force-color-profile=display-p3-d65');
  }
  if (Array.isArray(browserArgs) && browserArgs.length > 0) {
    args.push(...browserArgs);
  }
  return args;
}

/** Flash & Hogan (1985) minimum-jerk progress profile: s(u) = 10u^3 - 15u^4 + 6u^5. */
export function minimumJerk(u) {
  if (!Number.isFinite(u)) throw Error(`Invalid minimum-jerk parameter: ${u}`);
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  return u * u * u * (10 - 15 * u + 6 * u * u);
}

const normalizeZero = (value) => (Object.is(value, -0) ? 0 : value);

/**
 * Distribute `deltaX`, `deltaY`, and optional `scaleFactor` across smooth 60 Hz sub-steps
 * (`Math.max(12, Math.round(duration * sampleRate))` by default) weighted by a symmetric
 * sine bell velocity curve `sin(pi * u)` so cumulative totals match `deltaX`, `deltaY`,
 * and `scaleFactor` with zero drift.
 */
export function computeSmoothSubSteps({
  deltaX = 0,
  deltaY = 0,
  scaleFactor,
  duration = 0.28,
  steps,
  sampleRate = 60,
} = {}) {
  if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
    throw Error('computeSmoothSubSteps requires finite deltaX and deltaY');
  }
  if (!Number.isFinite(duration) || duration < 0) {
    throw Error(`Invalid smooth step duration: ${duration}`);
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate > 240) {
    throw Error(`Invalid smooth step sampleRate: ${sampleRate}`);
  }
  const hasScale = scaleFactor !== undefined;
  if (hasScale && (!Number.isFinite(scaleFactor) || scaleFactor <= 0)) {
    throw Error(`Invalid pinch scaleFactor: ${scaleFactor}`);
  }

  let count;
  if (steps !== undefined) {
    if (!Number.isFinite(steps) || steps < 1) {
      throw Error(`Invalid smooth steps count: ${steps}`);
    }
    count = Math.max(1, Math.round(steps));
  } else {
    count = Math.max(12, Math.round(duration * sampleRate));
  }

  const rawWeights = Array.from({ length: count }, (_, i) =>
    count === 1 ? 1 : Math.sin(Math.PI * ((i + 0.5) / count))
  );
  const weightSum = rawWeights.reduce((acc, w) => acc + w, 0) || 1;
  const weights = rawWeights.map((w) => w / weightSum);
  const totalLogScale = hasScale ? Math.log(scaleFactor) : 0;

  const subSteps = [];
  let accWeight = 0;
  let sumX = 0;
  let sumY = 0;
  let prodScale = 1;

  for (let i = 0; i < count; i += 1) {
    const isLast = i === count - 1;
    const u = count === 1 ? 0.5 : (i + 0.5) / count;
    const w = weights[i];
    accWeight += w;

    const stepDx = isLast
      ? normalizeZero(Number((deltaX - sumX).toFixed(6)))
      : normalizeZero(Number((deltaX * accWeight - sumX).toFixed(4)));
    const stepDy = isLast
      ? normalizeZero(Number((deltaY - sumY).toFixed(6)))
      : normalizeZero(Number((deltaY * accWeight - sumY).toFixed(4)));
    sumX = Number((sumX + stepDx).toFixed(6));
    sumY = Number((sumY + stepDy).toFixed(6));

    let stepScale;
    if (hasScale) {
      stepScale = isLast ? scaleFactor / prodScale : Math.exp(totalLogScale * w);
      prodScale *= stepScale;
    }

    subSteps.push({
      index: i,
      u: Number(u.toFixed(6)),
      weight: Number(w.toFixed(6)),
      deltaX: stepDx,
      deltaY: stepDy,
      ...(hasScale ? { scaleFactor: stepScale } : {}),
    });
  }

  return subSteps;
}

function toPointTuple(point, label = 'point') {
  if (Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)) {
    return [point[0], point[1]];
  }
  if (point && typeof point === 'object' && Number.isFinite(point.x) && Number.isFinite(point.y)) {
    return [point.x, point.y];
  }
  throw Error(`Invalid ${label}: expected [x, y] or { x, y } with finite CSS coordinates`);
}

function defaultMoveDuration(distance) {
  if (distance < 0.5) return 0;
  return Math.min(0.75, Math.max(0.18, 0.18 + distance * 0.00045));
}

/**
 * Sample a pointer trajectory in CSS pixels with optional slight quadratic arc. Progress follows the
 * minimum-jerk profile unless `easing` names another of `PATH_EASINGS`.
 */
export function minimumJerkTrajectory({
  from,
  to,
  duration,
  sampleRate = 60,
  startTime = 0,
  arc = 0.08,
  includeStart = true,
  easing = 'minimum-jerk',
} = {}) {
  const [x0, y0] = toPointTuple(from, 'from');
  const [x1, y1] = toPointTuple(to, 'to');
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || sampleRate > 240) {
    throw Error(`Invalid trajectory sampleRate: ${sampleRate}`);
  }
  if (!Number.isFinite(startTime) || startTime < 0) {
    throw Error(`Invalid trajectory startTime: ${startTime}`);
  }
  if (!Number.isFinite(arc)) throw Error(`Invalid trajectory arc: ${arc}`);
  pathEasing(easing, 0);

  const dx = x1 - x0;
  const dy = y1 - y0;
  const distance = Math.hypot(dx, dy);
  const resolvedDuration = duration ?? defaultMoveDuration(distance);
  if (!Number.isFinite(resolvedDuration) || resolvedDuration < 0) {
    throw Error(`Invalid trajectory duration: ${resolvedDuration}`);
  }

  if (resolvedDuration === 0) {
    return [{ t: roundTime(startTime), x: roundCoord(x1), y: roundCoord(y1) }];
  }

  const steps = Math.max(1, Math.round(resolvedDuration * sampleRate));
  const cx = x0 + dx / 2 - dy * arc;
  const cy = y0 + dy / 2 + dx * arc;
  const samples = [];
  let prevT = roundTime(startTime);

  for (let i = includeStart ? 0 : 1; i <= steps; i++) {
    const u = i / steps;
    const s = pathEasing(easing, u);
    const q = 1 - s;
    const rawX = i === 0 ? x0 : i === steps ? x1 : q * q * x0 + 2 * q * s * cx + s * s * x1;
    const rawY = i === 0 ? y0 : i === steps ? y1 : q * q * y0 + 2 * q * s * cy + s * s * y1;
    const t = Math.max(prevT, roundTime(startTime + u * resolvedDuration));
    prevT = t;
    samples.push({ t, x: roundCoord(rawX), y: roundCoord(rawY) });
  }
  return samples;
}

/** Validate an Event Track v1 object against the unified schema and monotonicity invariants. */
export function validateEventTrack(track) {
  if (!track || typeof track !== 'object' || Array.isArray(track)) {
    throw Error('Event track must be an object');
  }
  if (track.version !== 1) {
    throw Error(`Unsupported event track version: ${track.version}; expected 1`);
  }
  validateCaptureMode(track.captureMode);

  const vp = track.viewport;
  if (
    !vp || typeof vp !== 'object' ||
    !Number.isInteger(vp.width) || vp.width <= 0 ||
    !Number.isInteger(vp.height) || vp.height <= 0 ||
    !Number.isFinite(vp.deviceScaleFactor) || vp.deviceScaleFactor <= 0
  ) {
    throw Error('Event track viewport requires positive integer width/height and positive deviceScaleFactor');
  }

  const vid = track.video;
  if (
    !vid || typeof vid !== 'object' ||
    typeof vid.file !== 'string' || !vid.file.trim() ||
    !Number.isInteger(vid.width) || vid.width <= 0 ||
    !Number.isInteger(vid.height) || vid.height <= 0 ||
    !Number.isFinite(vid.fps) || vid.fps <= 0 ||
    !Number.isFinite(vid.duration) || vid.duration <= 0 ||
    !Number.isInteger(vid.frames) || vid.frames <= 0
  ) {
    throw Error('Event track video requires file, positive integer width/height/frames, and positive fps/duration');
  }

  if (typeof track.startedAt !== 'string' || Number.isNaN(Date.parse(track.startedAt))) {
    throw Error('Event track startedAt must be a valid ISO timestamp');
  }

  const unified = checkEventTrackSchema(track);
  if (!unified.ok) {
    throw Error(unified.errors.join('; '));
  }

  for (let i = 0; i < track.events.length; i++) {
    const event = track.events[i];
    if ((event.type === 'pointerdown' || event.type === 'pointerup') && !BUTTONS.has(event.button)) {
      throw Error(`Event[${i}] ${event.type} requires finite x, y and valid button`);
    }
    if (event.type === 'key' && (!Array.isArray(event.modifiers) || event.modifiers.some((m) => !VALID_MODIFIERS.has(m)) || !KEY_ACTIONS.has(event.action))) {
      throw Error(`Event[${i}] key requires non-empty key, canonical modifiers array and valid action`);
    }
  }

  return track;
}

export function serializeEventTrack(track) {
  validateEventTrack(track);
  return JSON.stringify(track, null, 2) + '\n';
}

/**
 * Start a CDP `Page.startScreencast` capture session, writing an initial screenshot and
 * incoming screencast frames into `framesDir`. Shared by `take-browser.mjs` and `browser.mjs`.
 */
export async function startCdpScreencastCapture({
  cdp,
  framesDir,
  maxWidth,
  maxHeight,
  format = 'jpeg',
  quality = 94,
  writeFrame = writeFile,
  onRecordingStart,
  signal,
} = {}) {
  if (!['jpeg', 'png'].includes(format)) {
    throw Error(`Unsupported screencastFormat: ${format}`);
  }
  const ext = format === 'png' ? 'png' : 'jpg';
  throwIfAborted(signal);

  const initialShot = await cdp.send('Page.captureScreenshot', {
    format,
    ...(format === 'jpeg' ? { quality } : {}),
  });
  const initialFrameFile = join(framesDir, `init.${ext}`);
  await writeFrame(initialFrameFile, Buffer.from(initialShot.data, 'base64'));

  onRecordingStart?.();
  throwIfAborted(signal);

  const rawFrames = [];
  const pendingWrites = [];
  let nextFrameIndex = 1;
  let active = true;
  let startMs = performance.now();

  const onFrame = ({ data, metadata, sessionId }) => {
    const elapsed = (performance.now() - startMs) / 1000;
    cdp?.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    if (!active) return;
    const index = nextFrameIndex++;
    const file = join(framesDir, `f${String(index).padStart(6, '0')}.${ext}`);
    rawFrames.push({
      index,
      file,
      cdpTimestamp: metadata?.timestamp,
      elapsed,
    });
    const writeOp = Promise.resolve().then(() =>
      writeFrame(file, Buffer.from(data, 'base64'))
    );
    // Prevent unhandledRejection if `framesDir` is removed or disk write fails mid-flight.
    writeOp.catch(() => {});
    pendingWrites.push(writeOp);
  };

  let listenerDetached = false;
  const detachListener = () => {
    if (listenerDetached) return;
    listenerDetached = true;
    try {
      if (typeof cdp?.off === 'function') {
        cdp.off('Page.screencastFrame', onFrame);
      } else if (typeof cdp?.removeListener === 'function') {
        cdp.removeListener('Page.screencastFrame', onFrame);
      }
    } catch {
      // Ignore listener detachment errors during teardown.
    }
  };

  cdp.on('Page.screencastFrame', onFrame);
  try {
    await cdp.send('Page.startScreencast', {
      format,
      ...(format === 'jpeg' ? { quality } : {}),
      maxWidth,
      maxHeight,
      everyNthFrame: 1,
      maxFramesInFlight: 3,
    });
    if (signal?.aborted) {
      active = false;
      detachListener();
      await cdp?.send('Page.stopScreencast').catch(() => {});
      await Promise.allSettled(pendingWrites);
      throwIfAborted(signal);
    }
  } catch (error) {
    active = false;
    detachListener();
    await Promise.allSettled(pendingWrites);
    throw error;
  }

  startMs = performance.now();

  return {
    initialFrameFile,
    rawFrames,
    startMs,
    deactivate() {
      active = false;
    },
    detachListener,
    async stop({ stopCdp = true } = {}) {
      active = false;
      detachListener();
      if (stopCdp) {
        await cdp?.send('Page.stopScreencast').catch(() => {});
      }
      return Promise.allSettled(pendingWrites);
    },
  };
}

const CAPTURE_BROWSER_BUNDLE_ID = 'com.google.Chrome.for.testing';

/** macOS JXA focus handback per docs/research/retina-spike.md so headful Retina capture stays behind the owner's windows. */
export function createMacFocusController({ platform = process.platform, runExec = exec } = {}) {
  if (platform !== 'darwin') {
    return {
      async captureFrontmost() { return null; },
      async restoreFrontmost() { return false; },
    };
  }
  return {
    async captureFrontmost() {
      try {
        const { stdout } = await runExec('osascript', [
          '-l', 'JavaScript',
          '-e', 'ObjC.import("AppKit"); const a = $.NSWorkspace.sharedWorkspace.frontmostApplication; a && a.bundleIdentifier ? a.bundleIdentifier.js : "";',
        ], { timeout: 5000 });
        const bundleId = stdout.trim();
        return bundleId || null;
      } catch {
        return null;
      }
    },
    async restoreFrontmost(bundleId) {
      if (!bundleId || bundleId === CAPTURE_BROWSER_BUNDLE_ID) return false;
      try {
        const { stdout } = await runExec('osascript', [
          '-l', 'JavaScript',
          '-e', 'function run(argv) { ObjC.import("AppKit"); const a = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(argv[0]); return a.count ? Boolean(a.objectAtIndex(0).activateWithOptions(0)) : false; }',
          bundleId,
        ], { timeout: 5000 });
        // osascript exits cleanly even when macOS refuses; the script prints whether the app was activated.
        return String(stdout).trim() === 'true';
      } catch {
        return false;
      }
    },
  };
}

function normalizeViewport(viewport = [1440, 810], deviceScaleFactor = 1) {
  let width, height, dsf = deviceScaleFactor;
  if (Array.isArray(viewport)) {
    [width, height] = viewport;
  } else if (viewport && typeof viewport === 'object') {
    width = viewport.width;
    height = viewport.height;
    if (viewport.deviceScaleFactor !== undefined) dsf = viewport.deviceScaleFactor;
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2 || width > 7680 || height > 4320) {
    throw Error(`Invalid browser viewport: ${JSON.stringify(viewport)}`);
  }
  if (!Number.isFinite(dsf) || dsf <= 0 || dsf > 4) {
    throw Error(`Invalid deviceScaleFactor: ${dsf}`);
  }
  return { width, height, deviceScaleFactor: dsf };
}

function parseKeySpec(rawKey, rawModifiers = []) {
  if (typeof rawKey !== 'string' || !rawKey.length) throw Error('Keyboard step requires a non-empty key string');
  const modifiers = [];
  const addMod = (token) => {
    const canonical = MODIFIER_MAP.get(String(token).toLowerCase());
    if (!canonical) throw Error(`Unsupported key modifier: ${token}`);
    if (!modifiers.includes(canonical)) modifiers.push(canonical);
  };
  for (const mod of rawModifiers) addMod(mod);

  if (rawKey.includes('+') && rawKey.length > 1) {
    const parts = rawKey.split('+');
    const mainKey = parts.pop();
    for (const part of parts) addMod(part);
    return { key: mainKey, modifiers };
  }
  return { key: rawKey, modifiers };
}

async function waitForPageReady(page, recipe) {
  const selector = recipe.ready ?? (recipe.story ? '#storybook-root' : 'body');
  const timeout = recipe.readyTimeout ?? 20000;
  const checkStoryChildren = Boolean(recipe.story && !recipe.ready);
  await page.evaluate(async ({ sel, limit, storyChildren }) => {
    const until = async (test, label) => {
      const deadline = Date.now() + limit;
      while (!test()) {
        if (Date.now() > deadline) throw Error(`Capture readiness timed out: ${label}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await until(() => {
      const el = document.querySelector(sel);
      return storyChildren ? Boolean(el?.childElementCount) : Boolean(el);
    }, 'mounted content');
    await Promise.race([
      document.fonts.ready,
      new Promise((_, reject) => setTimeout(() => reject(Error('Fonts did not load')), limit)),
    ]);
    for (const image of document.images) image.loading = 'eager';
    await until(() => [...document.images].every((img) => img.complete), 'images');
    if ([...document.images].some((img) => !img.naturalWidth)) throw Error('An image failed to load');
    await Promise.all([...document.images].map((img) => img.decode()));
    await new Promise((r) => setTimeout(r, 100));
  }, { sel: selector, limit: timeout, storyChildren: checkStoryChildren });
}

function describeTarget(target) {
  if (typeof target === 'string') return target;
  try {
    return JSON.stringify(target);
  } catch {
    return String(target);
  }
}

function parseSemanticLocatorObject(target) {
  const locatorKeys = ['selector', 'role', 'text', 'label'].filter((key) => target[key] !== undefined);
  if (locatorKeys.length !== 1) return null;
  const kind = locatorKeys[0];

  if (kind === 'selector') {
    if (typeof target.selector !== 'string' || !target.selector.trim()) {
      throw Error(`Invalid target.selector: expected non-empty CSS selector string`);
    }
  } else if (kind === 'role') {
    if (typeof target.role !== 'string' || !target.role.trim()) {
      throw Error(`Invalid target.role: expected non-empty ARIA role string`);
    }
    if (target.name !== undefined && typeof target.name !== 'string' && !(target.name instanceof RegExp)) {
      throw Error(`Invalid target.name: expected string or RegExp`);
    }
  } else if (kind === 'text') {
    if ((typeof target.text !== 'string' || !target.text.length) && !(target.text instanceof RegExp)) {
      throw Error(`Invalid target.text: expected non-empty string or RegExp`);
    }
  } else if (kind === 'label') {
    if ((typeof target.label !== 'string' || !target.label.length) && !(target.label instanceof RegExp)) {
      throw Error(`Invalid target.label: expected non-empty string or RegExp`);
    }
  }

  if (target.exact !== undefined && typeof target.exact !== 'boolean') {
    throw Error(`Invalid target.exact: expected boolean`);
  }
  const nth = target.nth ?? 0;
  if (!Number.isInteger(nth) || nth < 0) {
    throw Error(`Invalid target.nth: ${JSON.stringify(target.nth)}; expected non-negative integer`);
  }
  const offset = target.offset !== undefined ? toPointTuple(target.offset, 'target.offset') : [0, 0];
  if (target.timeout !== undefined && (!Number.isFinite(target.timeout) || target.timeout <= 0)) {
    throw Error(`Invalid target.timeout: ${target.timeout}; expected positive milliseconds`);
  }

  return { kind, nth, offset, timeout: target.timeout };
}

/**
 * Resolve a target specification (`[x, y]`, `{ x, y }`, CSS string, or semantic DOM locator
 * `{ selector | role | text | label, name?, exact?, offset?, nth?, timeout? }`) to live
 * viewport CSS pixel coordinates `[vx, vy]`, waiting up to `timeout` and scrolling into view if off-screen.
 */
export async function resolveTargetPoint(page, target, fallbackPoint, options = {}) {
  throwIfAborted(options.signal);
  if (target === undefined || target === null) {
    if (fallbackPoint) {
      const [fx, fy] = toPointTuple(fallbackPoint, 'fallbackPoint');
      return [roundCoord(fx), roundCoord(fy)];
    }
    throw Error('Step requires a target selector, locator, or coordinates');
  }
  if (Array.isArray(target)) {
    const [px, py] = toPointTuple(target, 'target');
    return [roundCoord(px), roundCoord(py)];
  }
  if (typeof target === 'object') {
    const hasLocatorKey =
      target.selector !== undefined ||
      target.role !== undefined ||
      target.text !== undefined ||
      target.label !== undefined;
    if (!hasLocatorKey && Number.isFinite(target.x) && Number.isFinite(target.y)) {
      const [ox, oy] = target.offset !== undefined ? toPointTuple(target.offset, 'target.offset') : [0, 0];
      return [roundCoord(target.x + ox), roundCoord(target.y + oy)];
    }
  }

  const normalizedSpec = typeof target === 'string' ? { selector: target } : target;
  if (!normalizedSpec || typeof normalizedSpec !== 'object') {
    throw Error(`Unsupported target specification: ${describeTarget(target)}`);
  }

  const parsed = parseSemanticLocatorObject(normalizedSpec);
  if (!parsed) {
    throw Error(`Unsupported target specification: ${describeTarget(target)}`);
  }

  const timeout = parsed.timeout ?? options.timeout ?? 2500;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw Error(`Invalid target timeout: ${timeout}`);
  }
  const [dx, dy] = parsed.offset;
  const pageViewport = options.viewport ?? (typeof page?.viewportSize === 'function' ? page.viewportSize() : null);

  let baseLocator = null;
  if (parsed.kind === 'selector' && typeof page?.locator === 'function') {
    baseLocator = page.locator(normalizedSpec.selector);
  } else if (parsed.kind === 'role') {
    if (typeof page?.getByRole !== 'function') {
      throw Error('Page driver does not support getByRole locators');
    }
    const roleOpts = {
      ...(normalizedSpec.name !== undefined ? { name: normalizedSpec.name } : {}),
      ...(normalizedSpec.exact !== undefined ? { exact: normalizedSpec.exact } : {}),
    };
    baseLocator = Object.keys(roleOpts).length > 0
      ? page.getByRole(normalizedSpec.role, roleOpts)
      : page.getByRole(normalizedSpec.role);
  } else if (parsed.kind === 'text') {
    if (typeof page?.getByText !== 'function') {
      throw Error('Page driver does not support getByText locators');
    }
    baseLocator = normalizedSpec.exact !== undefined
      ? page.getByText(normalizedSpec.text, { exact: normalizedSpec.exact })
      : page.getByText(normalizedSpec.text);
  } else if (parsed.kind === 'label') {
    if (typeof page?.getByLabel !== 'function') {
      throw Error('Page driver does not support getByLabel locators');
    }
    baseLocator = normalizedSpec.exact !== undefined
      ? page.getByLabel(normalizedSpec.label, { exact: normalizedSpec.exact })
      : page.getByLabel(normalizedSpec.label);
  }

  if (baseLocator) {
    const locator = parsed.nth === 0
      ? (typeof baseLocator.first === 'function'
          ? baseLocator.first()
          : typeof baseLocator.nth === 'function'
            ? baseLocator.nth(0)
            : baseLocator)
      : (() => {
          if (typeof baseLocator.nth !== 'function') {
            throw Error(`Locator does not support nth(${parsed.nth})`);
          }
          return baseLocator.nth(parsed.nth);
        })();

    try {
      if (typeof locator.waitFor === 'function') {
        await locator.waitFor({ state: 'visible', timeout });
      }
    } catch (error) {
      throw Error(`Target matched no visible element: ${describeTarget(target)} (${error.message})`);
    }

    let box = await locator.boundingBox({ timeout });
    if (!box || (box.width <= 0 && box.height <= 0)) {
      throw Error(`Target matched no visible element: ${describeTarget(target)}`);
    }

    const vpW = pageViewport?.width;
    const vpH = pageViewport?.height;
    const isOffScreen =
      box.x < 0 ||
      box.y < 0 ||
      (Number.isFinite(vpW) && box.x + box.width > vpW) ||
      (Number.isFinite(vpH) && box.y + box.height > vpH);

    if (isOffScreen) {
      if (typeof locator.scrollIntoViewIfNeeded === 'function') {
        await locator.scrollIntoViewIfNeeded({ timeout });
      } else if (typeof locator.evaluate === 'function') {
        await locator.evaluate((el) => {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        });
      }
      box = await locator.boundingBox({ timeout });
      if (!box || (box.width <= 0 && box.height <= 0)) {
        throw Error(`Target matched no visible element after scrolling into view: ${describeTarget(target)}`);
      }
    }

    return [
      roundCoord(box.x + box.width / 2 + dx),
      roundCoord(box.y + box.height / 2 + dy),
    ];
  }

  // Fallback for minimal mock pages that only implement page.evaluate(fn, arg)
  if (parsed.kind === 'selector' && typeof page?.evaluate === 'function') {
    const deadline = Date.now() + timeout;
    let point = null;
    while (Date.now() <= deadline) {
      point = await page.evaluate(
        (arg) => {
          const sel = typeof arg === 'string' ? arg : arg.selector;
          const nthIndex = typeof arg === 'object' && arg ? (arg.nth ?? 0) : 0;
          const matches = document.querySelectorAll(sel);
          const el = matches[nthIndex];
          if (!el) return null;
          let rect = el.getBoundingClientRect();
          if (!rect.width && !rect.height) return null;
          if (
            rect.left < 0 ||
            rect.top < 0 ||
            rect.right > window.innerWidth ||
            rect.bottom > window.innerHeight
          ) {
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            rect = el.getBoundingClientRect();
          }
          return [rect.left + rect.width / 2, rect.top + rect.height / 2];
        },
        typeof target === 'string' && parsed.nth === 0 ? target : { selector: normalizedSpec.selector, nth: parsed.nth },
      );
      if (Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)) break;
      await sleep(50, options.signal);
    }
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) {
      throw Error(`Target selector matched no visible element: ${describeTarget(target)}`);
    }
    return [roundCoord(point[0] + dx), roundCoord(point[1] + dy)];
  }

  throw Error(`Unsupported target specification: ${describeTarget(target)}`);
}

async function runPrepAction(page, action, sig) {
  throwIfAborted(sig);
  if (typeof action === 'string') {
    await page.evaluate(`(async () => { ${helpers}\n${action}\n })()`);
    return;
  }
  if (Array.isArray(action)) {
    const [cmd, ...rest] = action;
    if (cmd === 'click' && rest[0]) {
      const [x, y] = await resolveTargetPoint(page, rest[0], undefined, { signal: sig });
      throwIfAborted(sig);
      await page.mouse.click(x, y);
      return;
    }
    if (cmd === 'press' && rest[0]) {
      await page.keyboard.press(String(rest[0]));
      return;
    }
    throw Error(`Unsupported preparation command array: ${JSON.stringify(action)}`);
  }
  if (action && typeof action === 'object') {
    if (action.eval) {
      await page.evaluate(`(async () => { ${helpers}\n${action.eval}\n })()`);
      return;
    }
    if (action.click) {
      const [x, y] = await resolveTargetPoint(page, action.click, undefined, { signal: sig });
      throwIfAborted(sig);
      await page.mouse.click(x, y);
      return;
    }
    if (action.key) {
      const { key, modifiers } = parseKeySpec(action.key, action.modifiers);
      await page.keyboard.press([...modifiers, key].join('+'));
      return;
    }
    if (action.wait !== undefined) {
      await sleep(action.wait, sig);
      return;
    }
    if (action.pause !== undefined) {
      await sleep(action.pause * 1000, sig);
      return;
    }
  }
  throw Error(`Invalid preparation action: ${JSON.stringify(action)}`);
}

function orderRawScreencastFrames(rawFrames = []) {
  const withValidTs = rawFrames.filter((f) => Number.isFinite(f.cdpTimestamp));
  if (withValidTs.length === rawFrames.length && rawFrames.length > 0) {
    const sorted = [...rawFrames].sort((a, b) => a.cdpTimestamp - b.cdpTimestamp || a.index - b.index);
    const offset = Math.min(...sorted.map((f) => f.elapsed - f.cdpTimestamp));
    return sorted.map((f) => ({ ...f, t: Math.max(0, f.cdpTimestamp + offset) }));
  }
  return [...rawFrames]
    .sort((a, b) => a.elapsed - b.elapsed || a.index - b.index)
    .map((f) => ({ ...f, t: Math.max(0, f.elapsed) }));
}

function deriveActiveMotionWindows({ events, motionWindows, maxTime = Infinity } = {}) {
  const raw = [];
  const limit = Number.isFinite(maxTime) && maxTime > 0 ? maxTime : Infinity;
  const addWindow = (start, end) => {
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    const s = Math.max(0, Math.min(start, limit));
    const e = Math.max(s, Math.min(end, limit));
    if (e - s > 1e-6) raw.push([s, e]);
  };

  if (Array.isArray(motionWindows)) {
    for (const win of motionWindows) {
      if (Array.isArray(win) && win.length >= 2) {
        addWindow(win[0], win[1]);
      } else if (win && typeof win === 'object') {
        addWindow(win.start, win.end);
      }
    }
  } else if (Array.isArray(events)) {
    const hasExplicitInteractions = events.some(
      (e) => e && typeof e === 'object' && (
        e.type === 'pointerdown' || e.type === 'drag' || e.type === 'gesture' || e.type === 'wheel'
      ),
    );
    let pointerDown = false;
    let prevMove = null;
    let prevWheel = null;

    for (const event of events) {
      if (!event || typeof event !== 'object' || !Number.isFinite(event.t)) continue;
      if (event.type === 'step') continue;

      if (event.type === 'pointerdown') {
        pointerDown = true;
        prevMove = Number.isFinite(event.x) && Number.isFinite(event.y) ? event : null;
        prevWheel = null;
        continue;
      }

      if (event.type === 'pointerup') {
        pointerDown = false;
        prevMove = null;
        prevWheel = null;
        continue;
      }

      if (event.type === 'pointermove') {
        const trackMoveBurst = pointerDown || event.pressed === true || !hasExplicitInteractions;
        if (
          trackMoveBurst &&
          prevMove &&
          event.t >= prevMove.t &&
          event.t - prevMove.t <= 0.12 &&
          Number.isFinite(event.x) &&
          Number.isFinite(event.y) &&
          Math.hypot(event.x - prevMove.x, event.y - prevMove.y) > 0
        ) {
          addWindow(prevMove.t, event.t);
        }
        prevMove = trackMoveBurst && Number.isFinite(event.x) && Number.isFinite(event.y) ? event : null;
        prevWheel = null;
        continue;
      }

      prevMove = null;

      if (event.type === 'gesture' || event.type === 'drag') {
        const dur = Number.isFinite(event.duration) ? event.duration : 0.25;
        if (dur > 0) addWindow(event.t, event.t + dur);
        prevWheel = null;
      } else if (event.type === 'wheel') {
        if (Number.isFinite(event.duration) && event.duration > 0) {
          addWindow(event.t, event.t + event.duration);
        } else if (prevWheel && event.t >= prevWheel.t && event.t - prevWheel.t <= 0.15) {
          addWindow(prevWheel.t, event.t);
        }
        prevWheel = event;
      } else {
        prevWheel = null;
      }
    }
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = raw[i];
    if (curr[0] <= prev[1] + 1e-6) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push(curr);
    }
  }
  return merged.map(([start, end]) => ({ start: roundTime(start), end: roundTime(end) }));
}

/**
 * Compute honest raw screencast frame timing and inter-frame gap statistics
 * before temporary frame files are deleted or resampled to CFR.
 */
export function computeRawCaptureStats({
  rawFrames = [],
  elapsedDuration = 0,
  requestedFps = 60,
  truncated = false,
  durationExceeded = false,
  events,
  motionWindows,
} = {}) {
  const ordered = orderRawScreencastFrames(rawFrames);
  const safeElapsed = Math.max(0, Number.isFinite(elapsedDuration) ? elapsedDuration : 0);
  const count = ordered.length;
  const firstFrameAt = count > 0 ? roundTime(ordered[0].t) : null;
  const lastFrameAt = count > 0 ? roundTime(ordered.at(-1).t) : null;
  const rawFps = safeElapsed > 0 ? Number((count / safeElapsed).toFixed(2)) : 0;

  const twoFrameThresholdSec = requestedFps > 0 ? 2 / requestedFps : Infinity;
  let maxGapSec = count === 0 ? safeElapsed : 0;
  let gapsOver2Frames = count === 0 && safeElapsed > twoFrameThresholdSec + 1e-6 ? 1 : 0;

  for (let i = 1; i < count; i++) {
    const dt = Math.max(0, ordered[i].t - ordered[i - 1].t);
    if (dt > maxGapSec) maxGapSec = dt;
    if (dt > twoFrameThresholdSec + 1e-6) {
      gapsOver2Frames += 1;
    }
  }

  const hasMotionSchedule = Array.isArray(events) || Array.isArray(motionWindows);
  let activeMotionFields = {};
  if (hasMotionSchedule) {
    const activeMotionWindows = deriveActiveMotionWindows({
      events,
      motionWindows,
      maxTime: safeElapsed > 0 ? safeElapsed : Infinity,
    });
    let activeMotionMaxGapSec = 0;
    let activeMotionGapsOver2Frames = 0;

    if (activeMotionWindows.length > 0) {
      if (count === 0) {
        for (const win of activeMotionWindows) {
          const span = Math.max(0, win.end - win.start);
          if (span > activeMotionMaxGapSec) activeMotionMaxGapSec = span;
          if (span > twoFrameThresholdSec + 1e-6) activeMotionGapsOver2Frames += 1;
        }
      } else {
        for (let i = 1; i < count; i++) {
          const segStart = ordered[i - 1].t;
          const segEnd = ordered[i].t;
          if (segEnd <= segStart) continue;
          for (const win of activeMotionWindows) {
            if (win.end <= segStart) continue;
            if (win.start >= segEnd) break;
            const overlap = Math.min(segEnd, win.end) - Math.max(segStart, win.start);
            if (overlap > activeMotionMaxGapSec) activeMotionMaxGapSec = overlap;
            if (overlap > twoFrameThresholdSec + 1e-6) {
              activeMotionGapsOver2Frames += 1;
            }
          }
        }
      }
    }

    activeMotionFields = {
      activeMotionWindows,
      activeMotionMaxGapMs: Number((activeMotionMaxGapSec * 1000).toFixed(3)),
      activeMotionGapsOver2Frames,
    };
  }

  return {
    rawFrames: count,
    firstFrameAt,
    lastFrameAt,
    elapsedDuration: roundTime(safeElapsed),
    rawFps,
    maxGapMs: Number((maxGapSec * 1000).toFixed(3)),
    gapsOver2Frames,
    ...activeMotionFields,
    truncated: Boolean(truncated),
    ...(durationExceeded ? { durationExceeded: true } : {}),
  };
}

/**
 * Painted frames a tab capture lost, from Chrome's counters for the captured track (`MediaStreamTrack.stats`) and the
 * recorder's packet count: frames the capture discarded, plus delivered frames the encoder never wrote. A damage-driven
 * capture produces no frame while the page paints nothing, so this count, not the gaps between frames, is the drop
 * evidence. Returns `{}` when the browser exposes no counters.
 */
export function tabCaptureDropStats(frameStats, encodedFrames) {
  if (!frameStats || !Number.isInteger(encodedFrames) || encodedFrames < 0) return {};
  const { sourceFrames, discardedFrames, deliveredFrames } = frameStats;
  if (![sourceFrames, discardedFrames, deliveredFrames].every((n) => Number.isInteger(n) && n >= 0)) return {};
  const encoderDropped = Math.max(0, deliveredFrames - encodedFrames);
  return {
    sourceFrames,
    discardedFrames,
    deliveredFrames,
    encodedFrames,
    droppedFrames: discardedFrames + encoderDropped,
  };
}

/**
 * The picture a take must have: the viewport times its scale. Chrome captures and FFmpeg encodes in even dimensions, so
 * an odd side, and only an odd one, may be one pixel off.
 */
function expectedTakeSize(viewport) {
  const width = Math.round(viewport.width * viewport.deviceScaleFactor);
  const height = Math.round(viewport.height * viewport.deviceScaleFactor);
  return { width, height, widthSlack: width % 2, heightSlack: height % 2 };
}

/** Refuse a take of any other size: the export would stretch it to the expected one and hide the fault. */
function assertTakeSize(size, viewport) {
  const { width, height, widthSlack, heightSlack } = expectedTakeSize(viewport);
  if (Math.abs(size.width - width) <= widthSlack && Math.abs(size.height - height) <= heightSlack) return;
  throw Error(
    `Take recorded ${size.width}x${size.height}, expected ${width}x${height} ` +
      `(viewport ${viewport.width}x${viewport.height} at scale ${viewport.deviceScaleFactor})`,
  );
}

/** Refuse a screencast with a frame of the wrong size: FFmpeg would stretch it to the first frame's size. */
async function assertScreencastFrameSizes(files, viewport) {
  for (const file of files) {
    const { width, height } = await sharp(file).metadata();
    assertTakeSize({ width, height }, viewport);
  }
}

/** Chrome keeps a window with tabs at least about 500 px wide, wider than a phone viewport; a popup has no such limit. */
async function isWindowTooWide(context, page, viewportWidth) {
  const cdp = await context.newCDPSession(page);
  try {
    const { bounds } = await cdp.send('Browser.getWindowForTarget');
    return bounds?.width - viewportWidth > WINDOW_FRAME_ALLOWANCE;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

async function reopenAsPopup(context, page) {
  // Awaited together, so a failed call cannot leave the other one to reject unhandled.
  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(() => { window.open('about:blank', '_blank', 'popup,noopener'); }),
  ]);
  await page.close();
  return popup;
}

/** Make the browser window taller (or shorter) by `extraHeight` CSS px, keeping its width. */
async function growCaptureWindow(cdp, extraHeight) {
  const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget');
  const width = bounds?.width;
  const height = bounds?.height + extraHeight;
  if (!(width > 0 && height > 0)) throw Error(`Cannot resize the capture window to ${width}x${height}`);
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width, height } });
}

function escapeConcatPath(filePath) {
  return filePath.replaceAll("'", "'\\''");
}

export async function encodeScreencastFrames({
  initialFrameFile,
  rawFrames,
  framesDir,
  outputFile,
  format,
  fps,
  targetDuration,
  colorSpace = 'srgb',
  signal,
}) {
  const { vf: colorPadVf, colorFlags } = buildColorEncodeArgs(colorSpace, format);

  const ordered = orderRawScreencastFrames(rawFrames);
  const rawStats = computeRawCaptureStats({
    rawFrames,
    elapsedDuration: targetDuration,
    requestedFps: fps,
  });

  const timeline = [];
  if (initialFrameFile && (!ordered.length || ordered[0].t > 0.02)) {
    timeline.push({ file: initialFrameFile, t: 0 });
  } else if (ordered.length) {
    ordered[0] = { ...ordered[0], t: 0 };
  }

  let truncated = false;
  for (const frame of ordered) {
    if (frame.t >= targetDuration && timeline.length > 0) {
      if (frame.t > targetDuration + 0.5 / fps) truncated = true;
      break;
    }
    if (timeline.length > 0 && frame.t - timeline.at(-1).t < 0.0005) {
      timeline[timeline.length - 1] = { file: frame.file, t: timeline.at(-1).t };
    } else {
      timeline.push(frame);
    }
  }

  if (!timeline.length) {
    throw Error('No screencast frames were captured');
  }

  const concatFile = join(framesDir, 'frames.concat.txt');
  const lines = ['ffconcat version 1.0'];
  for (let i = 0; i < timeline.length; i++) {
    const current = timeline[i];
    const nextT = i + 1 < timeline.length ? timeline[i + 1].t : targetDuration;
    // Preserve sub-frame 120Hz ProMotion intervals rather than clamping up to 1/fps (which stretches time into slow-motion).
    const dur = Math.max(0.0005, nextT - current.t);
    lines.push(`file '${escapeConcatPath(current.file)}'`);
    lines.push(`duration ${dur.toFixed(6)}`);
  }
  lines.push(`file '${escapeConcatPath(timeline.at(-1).file)}'`);
  await writeFile(concatFile, lines.join('\n') + '\n');

  const temporary = join(framesDir, `encoded-${randomUUID()}.${format}`);
  const codec = format === 'mp4'
    ? [
        '-c:v', 'libx264', '-crf', '14', '-preset', 'medium', '-profile:v', 'high',
        '-g', '1', '-bf', '0', '-tune', 'fastdecode',
        '-movflags', '+faststart',
      ]
    : [
        '-c:v', 'libvpx-vp9', '-crf', '24', '-b:v', '0', '-deadline', 'good',
        '-cpu-used', '2', '-row-mt', '1',
      ];

  await exec('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', concatFile,
    '-t', targetDuration.toFixed(6),
    '-an',
    '-vf', `fps=${fps},${colorPadVf}`,
    '-pix_fmt', 'yuv420p',
    ...codec,
    ...colorFlags,
    '-threads', '2',
    temporary,
  ], { signal, timeout: 300000, maxBuffer: 5e6 });

  const info = await probeVideo(temporary);
  if (!info.frames || !(info.duration > 0)) {
    throw Error('Video encoder produced an empty take');
  }
  await moveFileAtomic(temporary, outputFile);
  return { ...info, measuredFps: rawStats.rawFps, capturedFrames: rawFrames.length, truncated };
}

export async function probeStreamPacketTimes(inputFile, { runExec = exec, signal } = {}) {
  const { stdout } = await runExec(
    'ffprobe',
    [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'packet=pts_time',
      '-of', 'csv=p=0',
      resolve(inputFile),
    ],
    { signal, maxBuffer: 10e6, timeout: 30000 },
  );
  const times = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === 'N/A') continue;
    const t = Number(trimmed);
    if (Number.isFinite(t)) times.push(t);
  }
  return times;
}

export async function transcodeCapturedStream({
  inputFile,
  framesDir,
  outputFile,
  format,
  fps,
  targetDuration,
  colorSpace = 'srgb',
  signal,
  runExec = exec,
  probe = probeVideo,
}) {
  const { vf: colorPadVf, colorFlags } = buildColorEncodeArgs(colorSpace, format);
  const temporary = join(framesDir, `encoded-${randomUUID()}.${format}`);
  const stopPadSec = Math.max(1, Math.ceil(targetDuration));
  const codec = format === 'mp4'
    ? [
        '-c:v', 'libx264', '-crf', '14', '-preset', 'medium', '-profile:v', 'high',
        '-g', '1', '-bf', '0', '-tune', 'fastdecode',
        '-movflags', '+faststart',
      ]
    : [
        '-c:v', 'libvpx-vp9', '-crf', '24', '-b:v', '0', '-deadline', 'good',
        '-cpu-used', '2', '-row-mt', '1',
      ];

  await runExec('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', resolve(inputFile),
    '-t', targetDuration.toFixed(6),
    '-an',
    // The page's stream gives its last frame no duration, and `fps` drops such a frame unless told to pass it on: a
    // page that paints once would leave nothing for `tpad` to hold.
    '-vf', `fps=${fps}:eof_action=pass,tpad=stop_mode=clone:stop_duration=${stopPadSec},${colorPadVf}`,
    '-pix_fmt', 'yuv420p',
    ...codec,
    ...colorFlags,
    '-threads', '2',
    temporary,
  ], { signal, timeout: 300000, maxBuffer: 5e6 });

  const info = await probe(temporary);
  if (!info.frames || !(info.duration > 0)) {
    throw Error('Video encoder produced an empty take');
  }
  await moveFileAtomic(temporary, outputFile);
  return { ...info, truncated: false };
}

/** The captured tab counts as settled once its frame size has held still this long; give up waiting at the limit. */
const TAB_SIZE_SETTLE_MS = 600;
const TAB_SIZE_SETTLE_LIMIT_MS = 5000;

/**
 * Self-contained page-side tab-capture starter passed to `page.evaluate`.
 * Uses WebCodecs `VideoEncoder` (`latencyMode: 'quality'`) + `MediaStreamTrackProcessor` + a RAM spill queue
 * and streaming Matroska muxer whenever available to avoid `MediaRecorder` real-time encoder drops (#30),
 * falling back to `MediaRecorder` when WebCodecs is unavailable.
 */
async function startTabCaptureInPage({
  token, expected, viewport, settleMs, settleLimitMs, fps, bps, colorSpace,
}) {
  const { width, height } = expected;
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    throw Error('navigator.mediaDevices.getDisplayMedia is unavailable in this browsing context');
  }
  const prevTitle = document.title;
  document.title = token;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: width },
        height: { ideal: height },
        frameRate: { ideal: fps, max: fps },
      },
      audio: false,
      preferCurrentTab: true,
    });
  } finally {
    document.title = prevTitle;
  }

  // Chrome's toolbar and its "sharing this tab" bar take height from the captured tab, and the sharing bar slides in
  // after getDisplayMedia resolves. Wait until the frame size holds still, then grow the window by exactly what is
  // missing. A frame keeps the tab's proportions, so its sides give the tab's real height at any capture scale.
  const videoTrack = stream.getVideoTracks()[0];
  const readFrameSize = () => {
    const settings = videoTrack?.getSettings?.();
    return settings?.width > 0 && settings?.height > 0 ? { width: settings.width, height: settings.height } : null;
  };
  const isExpectedSize = (size) =>
    Math.abs(size.width - width) <= expected.widthSlack && Math.abs(size.height - height) <= expected.heightSlack;
  const settledFrameSize = async () => {
    // A track that cannot tell its size at all has nothing to wait for.
    if (typeof videoTrack?.getSettings !== 'function') return null;
    const deadline = Date.now() + settleLimitMs;
    let size = readFrameSize();
    let since = Date.now();
    while ((!size || Date.now() - since < settleMs) && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 50));
      const next = readFrameSize();
      // Until the first frame arrives the track reports the size it was asked for, not the tab's.
      const noFrameYet = videoTrack.stats?.totalFrames === 0;
      if (next && (noFrameYet || next.width !== size?.width || next.height !== size?.height)) {
        size = next;
        since = Date.now();
      }
    }
    return size;
  };
  let settled = await settledFrameSize();
  for (let attempt = 0; settled && !isExpectedSize(settled) && attempt < 3; attempt += 1) {
    const missing = Math.round(viewport.height - (viewport.width * settled.height) / settled.width);
    if (missing === 0) break;
    try {
      await window.__screenKitTabCaptureGrow(missing);
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      throw error;
    }
    settled = await settledFrameSize();
  }
  if (settled && !isExpectedSize(settled)) {
    // Nothing is recorded yet: hand the size to the caller, which refuses the take.
    for (const track of stream.getTracks()) track.stop();
    return { wrongFrameSize: settled };
  }

  const readStats = () => {
    const stats = stream.getVideoTracks()[0]?.stats;
    if (!stats || !Number.isFinite(stats.totalFrames)) return null;
    return {
      total: stats.totalFrames,
      discarded: stats.discardedFrames,
      delivered: stats.deliveredFrames,
    };
  };

  const g = globalThis;
  const useWebCodecs =
    typeof g.VideoEncoder === 'function' &&
    typeof g.VideoFrame === 'function' &&
    typeof g.MediaStreamTrackProcessor === 'function';

  if (useWebCodecs) {
    const track = stream.getVideoTracks()[0];
    if (!track) {
      for (const t of stream.getTracks()) {
        try { t.stop(); } catch {}
      }
      throw Error('Tab capture stream has no video track');
    }

    // Read stats before creating MediaStreamTrackProcessor so every delivered frame is counted.
    const statsAtStart = readStats();

    // Cap encoder in-flight queue at 3 so in-flight encoder frames + 1 active copyTo frame stay <= 4 Viz buffers.
    const MAX_IN_FLIGHT_ENCODE = 3;
    const MAX_SPILL_BYTES = 512 * 1024 * 1024;
    const KEYFRAME_INTERVAL = 60;
    const HIGH_WATER_BYTES = 64 * 1024 * 1024;
    const SLICE_BYTES = 256 * 1024;

    const concatBytes = (...parts) => {
      let total = 0;
      for (const p of parts) total += p.length;
      const out = new Uint8Array(total);
      let offset = 0;
      for (const p of parts) {
        out.set(p, offset);
        offset += p.length;
      }
      return out;
    };
    const asciiBytes = (str) => {
      const out = new Uint8Array(str.length);
      for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i) & 0x7f;
      return out;
    };
    const encodeUint = (n) => {
      let v = BigInt(Math.max(0, Math.round(n)));
      const bytes = [];
      do {
        bytes.unshift(Number(v & 0xffn));
        v >>= 8n;
      } while (v > 0n);
      return new Uint8Array(bytes);
    };
    const encodeSize = (len) => {
      if (len < 0x7f) return new Uint8Array([0x80 | len]);
      if (len < 0x3fff) return new Uint8Array([0x40 | (len >> 8), len & 0xff]);
      if (len < 0x1fffff) return new Uint8Array([0x20 | (len >> 16), (len >> 8) & 0xff, len & 0xff]);
      if (len < 0x0fffffff) {
        return new Uint8Array([0x10 | ((len >>> 24) & 0x0f), (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff]);
      }
      let v = BigInt(len);
      const out = new Uint8Array(8);
      out[0] = 0x01;
      for (let i = 7; i >= 1; i -= 1) {
        out[i] = Number(v & 0xffn);
        v >>= 8n;
      }
      return out;
    };
    const ebmlEl = (id, body) => concatBytes(new Uint8Array(id), encodeSize(body.length), body);
    const uintEl = (id, val) => ebmlEl(id, encodeUint(val));
    const strEl = (id, val) => ebmlEl(id, asciiBytes(val));

    const isRgbFormat = (fmt) =>
      fmt === 'RGBA' || fmt === 'RGBX' || fmt === 'BGRA' || fmt === 'BGRX';

    const MATRIX_CODES = {
      rgb: 0,
      bt709: 1,
      bt470bg: 5,
      smpte170m: 6,
      'bt2020-ncl': 9,
    };
    const TRANSFER_CODES = {
      bt709: 1,
      smpte170m: 6,
      linear: 8,
      'iec61966-2-1': 13,
      pq: 16,
      hlg: 18,
    };
    const PRIMARIES_CODES = {
      bt709: 1,
      bt470bg: 5,
      smpte170m: 6,
      bt2020: 9,
      smpte432: 12,
    };

    const buildColourEl = (cs) => {
      if (!cs) return null;
      const parts = [];
      const matrixCode = cs.matrix && cs.matrix !== 'rgb' ? MATRIX_CODES[cs.matrix] : 1;
      if (matrixCode !== undefined) parts.push(uintEl([0x55, 0xb1], matrixCode));
      if (typeof cs.fullRange === 'boolean') {
        // Matroska v4 Colour.Range: 1 = broadcast/TV (limited), 2 = full (PC).
        parts.push(uintEl([0x55, 0xb9], cs.fullRange ? 2 : 1));
      }
      const transferCode = cs.transfer ? TRANSFER_CODES[cs.transfer] : undefined;
      if (transferCode !== undefined) parts.push(uintEl([0x55, 0xba], transferCode));
      const primariesCode = cs.primaries ? PRIMARIES_CODES[cs.primaries] : undefined;
      if (primariesCode !== undefined) parts.push(uintEl([0x55, 0xbb], primariesCode));
      return parts.length > 0 ? ebmlEl([0x55, 0xb0], concatBytes(...parts)) : null;
    };

    // Convert packed 8-bit RGBA/RGBX/BGRA/BGRX pixels to planar I420 matching the stream's
    // target matrix & range so spilled frames never trigger a mid-stream avcC/Colour mismatch.
    const rgbToI420 = (src, widthPx, heightPx, stride, offset, isBgr, matrix, fullRange) => {
      const cw = (widthPx + 1) >> 1;
      const ch = (heightPx + 1) >> 1;
      const ySize = widthPx * heightPx;
      const uvSize = cw * ch;
      const dst = new Uint8Array(ySize + uvSize * 2);
      const is601 = matrix === 'smpte170m' || matrix === 'bt470bg';
      const kr = is601 ? 0.299 : 0.2126;
      const kb = is601 ? 0.114 : 0.0722;
      const kg = 1 - kr - kb;
      const yScale = fullRange ? 1 : 219 / 255;
      const cScale = fullRange ? 1 : 224 / 255;
      const yOff = fullRange ? 0 : 16;
      const yMax = fullRange ? 255 : 235;
      const cMin = fullRange ? 0 : 16;
      const cMax = fullRange ? 255 : 240;

      const yr = Math.round(kr * yScale * 65536);
      const yg = Math.round(kg * yScale * 65536);
      const yb = Math.round(kb * yScale * 65536);
      // Force exact zero sum on chroma rows so neutral grays (R===G===B) map to exact U=128, V=128.
      const ur = Math.round((-0.5 * kr / (1 - kb)) * cScale * 65536);
      const ub = Math.round(0.5 * cScale * 65536);
      const ug = -(ur + ub);
      const vr = Math.round(0.5 * cScale * 65536);
      const vb = Math.round((-0.5 * kb / (1 - kr)) * cScale * 65536);
      const vg = -(vr + vb);

      const yBaseOff = (yOff << 16) + 32768;
      const uvBaseOff = (128 << 16) + 32768;
      const uBase = ySize;
      const vBase = ySize + uvSize;
      const rOff = isBgr ? 2 : 0;
      const bOff = isBgr ? 0 : 2;
      const evenW = widthPx & ~1;
      const evenH = heightPx & ~1;
      const clamp = (val, lo, hi) => (val < lo ? lo : val > hi ? hi : val);

      for (let y = 0; y < evenH; y += 2) {
        let p0 = offset + y * stride;
        let p1 = p0 + stride;
        let yd0 = y * widthPx;
        let yd1 = yd0 + widthPx;
        let ui = uBase + (y >> 1) * cw;
        let vi = vBase + (y >> 1) * cw;
        for (let x = 0; x < evenW; x += 2) {
          const r00 = src[p0 + rOff];
          const g00 = src[p0 + 1];
          const b00 = src[p0 + bOff];
          const r01 = src[p0 + 4 + rOff];
          const g01 = src[p0 + 5];
          const b01 = src[p0 + 4 + bOff];
          const r10 = src[p1 + rOff];
          const g10 = src[p1 + 1];
          const b10 = src[p1 + bOff];
          const r11 = src[p1 + 4 + rOff];
          const g11 = src[p1 + 5];
          const b11 = src[p1 + 4 + bOff];
          p0 += 8;
          p1 += 8;
          dst[yd0++] = clamp((yr * r00 + yg * g00 + yb * b00 + yBaseOff) >> 16, yOff, yMax);
          dst[yd0++] = clamp((yr * r01 + yg * g01 + yb * b01 + yBaseOff) >> 16, yOff, yMax);
          dst[yd1++] = clamp((yr * r10 + yg * g10 + yb * b10 + yBaseOff) >> 16, yOff, yMax);
          dst[yd1++] = clamp((yr * r11 + yg * g11 + yb * b11 + yBaseOff) >> 16, yOff, yMax);
          const ra = (r00 + r01 + r10 + r11 + 2) >> 2;
          const ga = (g00 + g01 + g10 + g11 + 2) >> 2;
          const ba = (b00 + b01 + b10 + b11 + 2) >> 2;
          dst[ui++] = clamp((ur * ra + ug * ga + ub * ba + uvBaseOff) >> 16, cMin, cMax);
          dst[vi++] = clamp((vr * ra + vg * ga + vb * ba + uvBaseOff) >> 16, cMin, cMax);
        }
        if (widthPx & 1) {
          const r0 = src[p0 + rOff];
          const g0 = src[p0 + 1];
          const b0 = src[p0 + bOff];
          const r1 = src[p1 + rOff];
          const g1 = src[p1 + 1];
          const b1 = src[p1 + bOff];
          dst[yd0] = clamp((yr * r0 + yg * g0 + yb * b0 + yBaseOff) >> 16, yOff, yMax);
          dst[yd1] = clamp((yr * r1 + yg * g1 + yb * b1 + yBaseOff) >> 16, yOff, yMax);
          const ra = (r0 + r1 + 1) >> 1;
          const ga = (g0 + g1 + 1) >> 1;
          const ba = (b0 + b1 + 1) >> 1;
          dst[ui] = clamp((ur * ra + ug * ga + ub * ba + uvBaseOff) >> 16, cMin, cMax);
          dst[vi] = clamp((vr * ra + vg * ga + vb * ba + uvBaseOff) >> 16, cMin, cMax);
        }
      }
      if (heightPx & 1) {
        const y = heightPx - 1;
        let p0 = offset + y * stride;
        let yd0 = y * widthPx;
        let ui = uBase + (y >> 1) * cw;
        let vi = vBase + (y >> 1) * cw;
        for (let x = 0; x < evenW; x += 2) {
          const r0 = src[p0 + rOff];
          const g0 = src[p0 + 1];
          const b0 = src[p0 + bOff];
          const r1 = src[p0 + 4 + rOff];
          const g1 = src[p0 + 5];
          const b1 = src[p0 + 4 + bOff];
          p0 += 8;
          dst[yd0++] = clamp((yr * r0 + yg * g0 + yb * b0 + yBaseOff) >> 16, yOff, yMax);
          dst[yd0++] = clamp((yr * r1 + yg * g1 + yb * b1 + yBaseOff) >> 16, yOff, yMax);
          const ra = (r0 + r1 + 1) >> 1;
          const ga = (g0 + g1 + 1) >> 1;
          const ba = (b0 + b1 + 1) >> 1;
          dst[ui++] = clamp((ur * ra + ug * ga + ub * ba + uvBaseOff) >> 16, cMin, cMax);
          dst[vi++] = clamp((vr * ra + vg * ga + vb * ba + uvBaseOff) >> 16, cMin, cMax);
        }
        if (widthPx & 1) {
          const r0 = src[p0 + rOff];
          const g0 = src[p0 + 1];
          const b0 = src[p0 + bOff];
          dst[yd0] = clamp((yr * r0 + yg * g0 + yb * b0 + yBaseOff) >> 16, yOff, yMax);
          dst[ui] = clamp((ur * r0 + ug * g0 + ub * b0 + uvBaseOff) >> 16, cMin, cMax);
          dst[vi] = clamp((vr * r0 + vg * g0 + vb * b0 + uvBaseOff) >> 16, cMin, cMax);
        }
      }
      return {
        buf: dst,
        layout: [
          { offset: 0, stride: widthPx },
          { offset: uBase, stride: cw },
          { offset: vBase, stride: cw },
        ],
      };
    };

    const buildMkvHeader = ({ codecId, pixelWidth, pixelHeight, codecPrivate, videoColorSpace }) => {
      const ebmlHeader = ebmlEl(
        [0x1a, 0x45, 0xdf, 0xa3],
        concatBytes(
          uintEl([0x42, 0x86], 1),
          uintEl([0x42, 0xf7], 1),
          uintEl([0x42, 0xf2], 4),
          uintEl([0x42, 0xf3], 8),
          strEl([0x42, 0x82], 'matroska'),
          uintEl([0x42, 0x87], 4),
          uintEl([0x42, 0x85], 2),
        ),
      );
      const segmentUnknown = new Uint8Array([
        0x18, 0x53, 0x80, 0x67,
        0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      ]);
      const info = ebmlEl(
        [0x15, 0x49, 0xa9, 0x66],
        concatBytes(
          uintEl([0x2a, 0xd7, 0xb1], 1000),
          strEl([0x4d, 0x80], 'screen-kit'),
          strEl([0x57, 0x41], 'screen-kit'),
        ),
      );
      const videoParts = [uintEl([0xb0], pixelWidth), uintEl([0xba], pixelHeight)];
      const colourEl = buildColourEl(videoColorSpace);
      if (colourEl) videoParts.push(colourEl);
      const videoEl = ebmlEl([0xe0], concatBytes(...videoParts));
      const trackParts = [
        uintEl([0xd7], 1),
        uintEl([0x73, 0xc5], 1),
        uintEl([0x83], 1),
        uintEl([0x9c], 0),
        strEl([0x86], codecId),
      ];
      if (codecPrivate && codecPrivate.byteLength > 0) {
        trackParts.push(ebmlEl([0x63, 0xa2], codecPrivate));
      }
      trackParts.push(videoEl);
      const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], ebmlEl([0xae], concatBytes(...trackParts)));
      return concatBytes(ebmlHeader, segmentUnknown, info, tracks);
    };

    const buildMkvCluster = (ptsUs, payload, isKey) => {
      const blockHeader = new Uint8Array([0x81, 0x00, 0x00, isKey ? 0x80 : 0x00]);
      const simpleBlock = ebmlEl([0xa3], concatBytes(blockHeader, payload));
      return ebmlEl([0x1f, 0x43, 0xb6, 0x75], concatBytes(uintEl([0xe7], ptsUs), simpleBlock));
    };

    const pendingChunks = [];
    let pendingBytes = 0;
    let flushPromise = Promise.resolve();

    const flushPendingChunks = () => {
      if (pendingChunks.length === 0) return flushPromise;
      const batch = pendingChunks.splice(0, pendingChunks.length);
      pendingBytes = 0;
      flushPromise = flushPromise.then(async () => {
        const buf = new Uint8Array(SLICE_BYTES);
        let filled = 0;
        const emitSlice = async (view) => {
          let binary = '';
          for (let i = 0; i < view.length; i += 8192) {
            binary += String.fromCharCode(...view.subarray(i, i + 8192));
          }
          await window.__screenKitTabCaptureChunk(btoa(binary));
        };
        for (const part of batch) {
          let offset = 0;
          while (offset < part.length) {
            const take = Math.min(SLICE_BYTES - filled, part.length - offset);
            buf.set(part.subarray(offset, offset + take), filled);
            filled += take;
            offset += take;
            if (filled === SLICE_BYTES) {
              await emitSlice(buf);
              filled = 0;
            }
          }
        }
        if (filled > 0) {
          await emitSlice(buf.subarray(0, filled));
        }
      });
      return flushPromise;
    };

    const pushMuxBytes = (bytes) => {
      if (!bytes || bytes.byteLength === 0) return;
      pendingChunks.push(bytes);
      pendingBytes += bytes.byteLength;
      if (pendingBytes >= HIGH_WATER_BYTES) {
        flushPendingChunks().catch((err) => {
          if (!pipelineError) pipelineError = err;
        });
      }
    };

    const spill = [];
    let spillBytes = 0;
    let encoder = null;
    let chosenCodecId = null;
    let encodedWidth = width;
    let encodedHeight = height;
    let wrongFrameSize = null;
    let streamColorSpace = null;
    let headerWritten = false;
    let muxedFrames = 0;
    let lastMuxedPtsUs = 0;
    let pipelineError = null;
    let aborted = false;
    let activeCopyPromise = null;
    let pumpState = 'reading';
    let readEpoch = 0;
    const dequeueWaiters = [];
    const pumpIdleWaiters = [];

    const wakeDequeueWaiters = () => {
      while (dequeueWaiters.length > 0) {
        dequeueWaiters.shift()();
      }
    };

    const wakePumpIdleWaiters = () => {
      while (pumpIdleWaiters.length > 0) {
        pumpIdleWaiters.shift()();
      }
    };

    const waitForPumpIdle = () =>
      pumpState !== 'processing'
        ? Promise.resolve()
        : new Promise((done) => {
            pumpIdleWaiters.push(done);
          });

    const waitForDequeue = (timeoutMs) =>
      new Promise((done) => {
        let settled = false;
        let timer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          const idx = dequeueWaiters.indexOf(finish);
          if (idx >= 0) dequeueWaiters.splice(idx, 1);
          done();
        };
        dequeueWaiters.push(finish);
        if (timeoutMs !== undefined) {
          timer = setTimeout(finish, timeoutMs);
        }
      });

    const drainSpill = () => {
      if (!encoder || encoder.state !== 'configured' || pipelineError || aborted) return;
      try {
        while (spill.length > 0 && encoder.encodeQueueSize < MAX_IN_FLIGHT_ENCODE) {
          const item = spill.shift();
          spillBytes -= item.buf.byteLength;
          let vfBuf = item.buf;
          let vfInit = item.init;
          if (isRgbFormat(item.init.format)) {
            const targetCs = streamColorSpace || {
              primaries: colorSpace === 'p3' ? 'smpte432' : 'bt709',
              transfer: 'iec61966-2-1',
              matrix: 'bt709',
              fullRange: false,
            };
            const srcStride = item.init.layout?.[0]?.stride ?? item.init.codedWidth * 4;
            const srcOffset = item.init.layout?.[0]?.offset ?? 0;
            const isBgr = item.init.format === 'BGRA' || item.init.format === 'BGRX';
            const converted = rgbToI420(
              item.buf,
              item.init.codedWidth,
              item.init.codedHeight,
              srcStride,
              srcOffset,
              isBgr,
              targetCs.matrix,
              targetCs.fullRange,
            );
            vfBuf = converted.buf;
            vfInit = {
              format: 'I420',
              codedWidth: item.init.codedWidth,
              codedHeight: item.init.codedHeight,
              displayWidth: item.init.displayWidth,
              displayHeight: item.init.displayHeight,
              timestamp: item.init.timestamp,
              layout: converted.layout,
              colorSpace: { ...targetCs },
            };
          }
          const vf = new g.VideoFrame(vfBuf, vfInit);
          try {
            encoder.encode(vf, { keyFrame: item.index % KEYFRAME_INTERVAL === 0 });
          } finally {
            vf.close();
          }
        }
      } catch (err) {
        if (!pipelineError) pipelineError = err instanceof Error ? err : Error(String(err));
        abortResources();
        rejectFirstFrame(pipelineError);
      }
    };

    const onDequeue = () => {
      drainSpill();
      wakeDequeueWaiters();
    };

    let startNotified = false;
    let resolveFirstFrame;
    let rejectFirstFrame;
    const firstFrameReady = new Promise((res, rej) => {
      resolveFirstFrame = res;
      rejectFirstFrame = rej;
    });
    firstFrameReady.catch(() => {});

    const notifyStart = () => {
      if (startNotified) return;
      startNotified = true;
      window.__screenKitTabCaptureStart('video/x-matroska');
      resolveFirstFrame();
    };

    const processor = new g.MediaStreamTrackProcessor({ track, maxBufferSize: 8 });
    const reader = processor.readable.getReader();

    const abortResources = () => {
      aborted = true;
      spill.length = 0;
      spillBytes = 0;
      wakeDequeueWaiters();
      wakePumpIdleWaiters();
      try { reader.cancel().catch(() => {}); } catch {}
      if (encoder && encoder.state !== 'closed') {
        try { encoder.close(); } catch {}
      }
      for (const t of stream.getTracks()) {
        try { t.stop(); } catch {}
      }
    };

    // The visible part is the picture; the coded size may be padded to whole macroblocks.
    const pictureSize = (frame) => ({
      width: Math.max(1, Math.round(frame.visibleRect?.width || frame.codedWidth || width)),
      height: Math.max(1, Math.round(frame.visibleRect?.height || frame.codedHeight || height)),
    });

    const initEncoder = async (firstFrame) => {
      const { width: w, height: h } = pictureSize(firstFrame);
      encodedWidth = w;
      encodedHeight = h;
      const baseCfg = {
        width: w,
        height: h,
        bitrate: bps,
        framerate: fps,
        latencyMode: 'quality',
        hardwareAcceleration: 'no-preference',
      };
      const candidates = [];
      if (w % 2 === 0 && h % 2 === 0 && w <= 4096 && h <= 4096 && w * h <= 9_437_184) {
        candidates.push({
          codecId: 'V_MPEG4/ISO/AVC',
          config: { ...baseCfg, codec: 'avc1.420034', avc: { format: 'avc' } },
        });
      }
      candidates.push(
        { codecId: 'V_VP9', config: { ...baseCfg, codec: 'vp09.00.10.08' } },
        { codecId: 'V_VP8', config: { ...baseCfg, codec: 'vp8' } },
      );

      let chosen = null;
      for (const cand of candidates) {
        try {
          const support = await g.VideoEncoder.isConfigSupported(cand.config);
          if (support?.supported) {
            chosen = cand;
            break;
          }
        } catch {
          // Try next codec candidate.
        }
      }
      if (!chosen) {
        throw Error(`No supported WebCodecs VideoEncoder configuration for ${w}x${h}`);
      }
      chosenCodecId = chosen.codecId;

      encoder = new g.VideoEncoder({
        output: (chunk, metadata) => {
          if (aborted || pipelineError) return;
          const payload = new Uint8Array(chunk.byteLength);
          chunk.copyTo(payload);
          if (!headerWritten) {
            headerWritten = true;
            const desc = metadata?.decoderConfig?.description;
            let codecPrivate = null;
            if (desc) {
              codecPrivate = desc instanceof ArrayBuffer
                ? new Uint8Array(desc)
                : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
            }
            const metaCs = metadata?.decoderConfig?.colorSpace;
            const resolvedColorSpace = {
              primaries: metaCs?.primaries || streamColorSpace?.primaries || (colorSpace === 'p3' ? 'smpte432' : 'bt709'),
              transfer: metaCs?.transfer || streamColorSpace?.transfer || 'iec61966-2-1',
              matrix:
                (metaCs?.matrix && metaCs.matrix !== 'rgb' ? metaCs.matrix : null) ||
                streamColorSpace?.matrix ||
                'bt709',
              fullRange:
                typeof metaCs?.fullRange === 'boolean'
                  ? metaCs.fullRange
                  : typeof streamColorSpace?.fullRange === 'boolean'
                    ? streamColorSpace.fullRange
                    : false,
            };
            streamColorSpace = resolvedColorSpace;
            pushMuxBytes(
              buildMkvHeader({
                codecId: chosenCodecId,
                pixelWidth: metadata?.decoderConfig?.codedWidth || encodedWidth,
                pixelHeight: metadata?.decoderConfig?.codedHeight || encodedHeight,
                codecPrivate,
                videoColorSpace: resolvedColorSpace,
              }),
            );
          }
          // Chromium's VpxVideoEncoder leaves VP9 profile-0 keyframe color_space = 0 (CS_UNKNOWN),
          // which causes FFmpeg's VP9 decoder to overwrite Matroska Colour MatrixCoefficients with
          // unspecified and fall back to BT.601. Patch the 3 uncompressed color_space bits (never
          // CS_RGB=7, so bit layout is unchanged) when Chromium left them at CS_UNKNOWN.
          if (
            chosenCodecId === 'V_VP9' &&
            chunk.type === 'key' &&
            payload.length >= 5 &&
            (payload[0] & 0xfc) === 0x80 &&
            payload[1] === 0x49 &&
            payload[2] === 0x83 &&
            payload[3] === 0x42 &&
            ((payload[4] >> 5) & 0x07) === 0
          ) {
            const vp9Cs =
              streamColorSpace?.matrix === 'bt2020-ncl'
                ? 5
                : streamColorSpace?.matrix === 'smpte170m'
                  ? 3
                  : streamColorSpace?.matrix === 'bt470bg'
                    ? 1
                    : 2; // CS_BT_709
            payload[4] = (payload[4] & 0x1f) | (vp9Cs << 5);
          }
          const rawChunkTs = Number.isFinite(chunk.timestamp) ? Math.round(chunk.timestamp) : 0;
          const ptsUs = muxedFrames === 0 ? 0 : Math.max(lastMuxedPtsUs + 1, Math.max(0, rawChunkTs));
          lastMuxedPtsUs = ptsUs;
          muxedFrames += 1;
          pushMuxBytes(buildMkvCluster(ptsUs, payload, chunk.type === 'key'));
        },
        error: (err) => {
          if (!pipelineError) pipelineError = err instanceof Error ? err : Error(String(err || 'VideoEncoder error'));
          abortResources();
          rejectFirstFrame(pipelineError);
        },
      });
      encoder.ondequeue = onDequeue;
      encoder.configure(chosen.config);
    };

    let frameIndex = 0;
    let baseUs = 0;
    let prevPtsUs = 0;

    const resolveInitialColorSpace = (frame) => {
      const cs = frame?.colorSpace;
      const rawMatrix = cs?.matrix;
      if (chosenCodecId === 'V_VP8' && (isRgbFormat(frame?.format) || !frame?.format)) {
        // RFC 6386 VP8 bitstreams are always decoded by FFmpeg as TV-range BT.601 (`bt470bg`, `tv`).
        return {
          primaries: cs?.primaries || (colorSpace === 'p3' ? 'smpte432' : 'bt709'),
          transfer: cs?.transfer || 'iec61966-2-1',
          matrix: 'bt470bg',
          fullRange: false,
        };
      }
      return {
        primaries: cs?.primaries || (colorSpace === 'p3' ? 'smpte432' : 'bt709'),
        transfer: cs?.transfer || 'iec61966-2-1',
        matrix: rawMatrix && rawMatrix !== 'rgb' ? rawMatrix : 'bt709',
        fullRange: typeof cs?.fullRange === 'boolean' ? cs.fullRange : isRgbFormat(frame?.format),
      };
    };

    const pump = (async () => {
      try {
        while (!aborted && !pipelineError) {
          pumpState = 'reading';
          readEpoch += 1;
          wakePumpIdleWaiters();
          const { value: frame, done } = await reader.read();
          if (done || !frame) break;
          pumpState = 'processing';
          let frameClosed = false;
          const closeFrame = () => {
            if (!frameClosed) {
              frameClosed = true;
              frame.close();
            }
          };
          try {
            if (aborted || pipelineError) {
              closeFrame();
              break;
            }
            if (!encoder) {
              await initEncoder(frame);
              if (aborted || pipelineError) {
                closeFrame();
                break;
              }
              if (!streamColorSpace) {
                streamColorSpace = resolveInitialColorSpace(frame);
              }
            }
            // The encoder stretches every frame to the first one's size, so a later resize must fail the take too.
            const frameSize = pictureSize(frame);
            if (!wrongFrameSize && !isExpectedSize(frameSize)) wrongFrameSize = frameSize;
            const rawTs = Number.isFinite(frame.timestamp) ? Math.round(frame.timestamp) : 0;
            if (frameIndex === 0) {
              baseUs = rawTs;
            }
            const ptsUs = frameIndex === 0 ? 0 : Math.max(prevPtsUs + 1, rawTs - baseUs);
            prevPtsUs = ptsUs;
            const idx = frameIndex++;
            if (idx === 0) {
              notifyStart();
            }

            const directFormatMismatch =
              isRgbFormat(frame.format) &&
              streamColorSpace &&
              (chosenCodecId === 'V_VP8' ||
                (idx > 0 &&
                  (streamColorSpace.fullRange === false ||
                    (frame.colorSpace &&
                      typeof frame.colorSpace.fullRange === 'boolean' &&
                      frame.colorSpace.fullRange !== streamColorSpace.fullRange) ||
                    (frame.colorSpace?.primaries && frame.colorSpace.primaries !== streamColorSpace.primaries) ||
                    (frame.colorSpace?.transfer && frame.colorSpace.transfer !== streamColorSpace.transfer))));

            if (!directFormatMismatch && spill.length === 0 && encoder.encodeQueueSize < MAX_IN_FLIGHT_ENCODE) {
              const vf = new g.VideoFrame(frame, { timestamp: ptsUs });
              closeFrame();
              try {
                encoder.encode(vf, { keyFrame: idx % KEYFRAME_INTERVAL === 0 });
              } finally {
                vf.close();
              }
            } else {
              const rawFormat = frame.format;
              const copyOpts = rawFormat ? undefined : { format: 'RGBA' };
              const neededBytes = frame.allocationSize(copyOpts);
              if (spillBytes + neededBytes > MAX_SPILL_BYTES) {
                const deadline = Date.now() + 100;
                while (spillBytes + neededBytes > MAX_SPILL_BYTES && !aborted && !pipelineError) {
                  drainSpill();
                  if (spillBytes + neededBytes <= MAX_SPILL_BYTES) break;
                  const remaining = deadline - Date.now();
                  if (remaining <= 0) break;
                  await waitForDequeue(remaining);
                }
                if (spillBytes + neededBytes > MAX_SPILL_BYTES || aborted || pipelineError) {
                  closeFrame();
                  continue;
                }
              }
              const copyW = Math.max(1, Math.round(frame.visibleRect?.width || frame.codedWidth || encodedWidth));
              const copyH = Math.max(1, Math.round(frame.visibleRect?.height || frame.codedHeight || encodedHeight));
              const displayWidth = frame.displayWidth || copyW;
              const displayHeight = frame.displayHeight || copyH;
              const frameCs = frame.colorSpace;
              const copiedColorSpace = rawFormat
                ? frameCs
                  ? {
                      ...(frameCs.primaries ? { primaries: frameCs.primaries } : {}),
                      ...(frameCs.transfer ? { transfer: frameCs.transfer } : {}),
                      ...(frameCs.matrix ? { matrix: frameCs.matrix } : {}),
                      ...(typeof frameCs.fullRange === 'boolean' ? { fullRange: frameCs.fullRange } : {}),
                    }
                  : undefined
                : {
                    primaries: streamColorSpace?.primaries || (colorSpace === 'p3' ? 'smpte432' : 'bt709'),
                    transfer: streamColorSpace?.transfer || 'iec61966-2-1',
                    matrix: 'rgb',
                    fullRange: typeof streamColorSpace?.fullRange === 'boolean' ? streamColorSpace.fullRange : false,
                  };

              const buf = new Uint8Array(neededBytes);
              let layout;
              const copyOp = frame.copyTo(buf, copyOpts);
              activeCopyPromise = copyOp;
              try {
                layout = await copyOp;
              } finally {
                if (activeCopyPromise === copyOp) activeCopyPromise = null;
                closeFrame();
              }
              if (aborted || pipelineError) break;

              const init = {
                format: rawFormat || 'RGBA',
                codedWidth: copyW,
                codedHeight: copyH,
                displayWidth,
                displayHeight,
                timestamp: ptsUs,
                ...(layout ? { layout } : {}),
                ...(copiedColorSpace && Object.keys(copiedColorSpace).length > 0
                  ? { colorSpace: copiedColorSpace }
                  : {}),
              };
              spill.push({ buf, init, index: idx });
              spillBytes += buf.byteLength;
              drainSpill();
            }
          } finally {
            closeFrame();
          }
        }
      } catch (err) {
        if (!aborted) {
          if (!pipelineError) pipelineError = err instanceof Error ? err : Error(String(err));
          abortResources();
          rejectFirstFrame(pipelineError);
        }
      } finally {
        pumpState = 'done';
        wakePumpIdleWaiters();
      }
    })();

    window.__screenKitTabCapture = {
      mode: 'webcodecs',
      stream,
      track,
      reader,
      pump,
      spill,
      statsAtStart,
      readStats,
      drainSpill,
      waitForDequeue,
      waitForPumpIdle,
      flushPendingChunks,
      abortResources,
      getActiveCopy: () => activeCopyPromise,
      getPumpState: () => pumpState,
      getReadEpoch: () => readEpoch,
      getEncoder: () => encoder,
      getError: () => pipelineError,
      getWrongFrameSize: () => wrongFrameSize,
      clearSpill: () => {
        spill.length = 0;
        spillBytes = 0;
      },
    };

    // Wait briefly for frame 0 so takeStartMs aligns with pts = 0; never hang if the page is paused.
    let fallbackTimer = null;
    try {
      await Promise.race([
        firstFrameReady,
        new Promise((done) => {
          fallbackTimer = setTimeout(() => {
            notifyStart();
            done();
          }, 250);
        }),
      ]);
    } finally {
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    }
    return;
  }

  // Fallback when WebCodecs VideoEncoder or MediaStreamTrackProcessor is unavailable.
  const candidates = [
    'video/mp4;codecs=avc1.640034',
    'video/webm;codecs=h264',
    'video/webm;codecs=avc1',
    'video/webm;codecs=vp8',
    'video/webm;codecs=vp9',
    'video/webm',
  ];
  const mimeType = candidates.find((candidate) => g.MediaRecorder.isTypeSupported(candidate)) ?? '';
  const recorder = new g.MediaRecorder(stream, {
    ...(mimeType ? { mimeType } : {}),
    videoBitsPerSecond: bps,
  });
  const chunks = [];
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data);
    }
  };
  // MediaRecorder shows no frames, so watch the track: a resize shorter than the polling interval can still slip by.
  let wrongFrameSize = null;
  let sizeTimer = null;
  const checkFrameSize = () => {
    const size = readFrameSize();
    if (!wrongFrameSize && size && !isExpectedSize(size)) wrongFrameSize = size;
  };
  const watchFrameSize = () => {
    checkFrameSize();
    sizeTimer = setTimeout(watchFrameSize, 50);
  };
  window.__screenKitTabCapture = {
    mode: 'mediarecorder',
    finishFrameSizeWatch: () => {
      clearTimeout(sizeTimer);
      checkFrameSize();
      return wrongFrameSize;
    },
    stream,
    recorder,
    chunks,
    mimeType,
    statsAtStart: null,
    readStats,
  };
  await new Promise((resolveStart, rejectStart) => {
    recorder.addEventListener('start', () => resolveStart(), { once: true });
    recorder.addEventListener(
      'error',
      (err) => rejectStart(err?.error ?? Error('MediaRecorder failed to start')),
      { once: true },
    );
    // Snapshot track.stats synchronously before recorder.start() so Frame 0 delivered before
    // the asynchronous 'start' event is still counted (matching the WebCodecs path).
    window.__screenKitTabCapture.statsAtStart = readStats();
    recorder.start(250);
    watchFrameSize();
    window.__screenKitTabCaptureStart(mimeType);
  });
}

/**
 * Self-contained page-side tab-capture stopper passed to `page.evaluate`.
 * Flushes every queued frame and reads `MediaStreamTrack.stats` AFTER stop/flush (#28)
 * so `deliveredFrames` and `encodedFrames` cover the exact same span.
 */
async function stopTabCaptureInPage() {
  const state = window.__screenKitTabCapture;
  if (!state) return null;
  delete window.__screenKitTabCapture;

  const readStats = state.readStats ?? (() => {
    const stats = state.stream?.getVideoTracks?.()[0]?.stats;
    if (!stats || !Number.isFinite(stats.totalFrames)) return null;
    return {
      total: stats.totalFrames,
      discarded: stats.discardedFrames,
      delivered: stats.deliveredFrames,
    };
  });

  const computeFrameStats = (atStop) =>
    atStop && state.statsAtStart
      ? {
          sourceFrames: Math.max(0, atStop.total - state.statsAtStart.total),
          discardedFrames: Math.max(0, atStop.discarded - state.statsAtStart.discarded),
          deliveredFrames: Math.max(0, atStop.delivered - state.statsAtStart.delivered),
        }
      : null;

  if (state.mode === 'webcodecs') {
    let frameStats = null;
    let readerReleased = false;
    let stopError = null;
    try {
      // (a) Await any in-flight initEncoder / waitForDequeue / copyTo AND drain already-queued
      // frames in processor.readable until pump is parked on an empty reader.read() before
      // track.stop() freezes track.stats and purges Chromium's FrameQueue (#28/#30).
      const drainDeadline = Date.now() + 2000;
      while (Date.now() < drainDeadline && !state.getError()) {
        const pState = state.getPumpState?.();
        if (pState === 'done') break;
        if (pState === 'processing') {
          state.drainSpill();
          const remaining = Math.max(1, drainDeadline - Date.now());
          await Promise.race([
            state.waitForPumpIdle(),
            new Promise((done) => setTimeout(done, remaining)),
          ]);
          continue;
        }
        const epochBefore = state.getReadEpoch?.() ?? 0;
        await new Promise((done) => setTimeout(done, 4));
        if (state.getPumpState?.() === 'done') break;
        if (state.getPumpState?.() === 'reading' && (state.getReadEpoch?.() ?? 0) === epochBefore) {
          break;
        }
      }

      // (b) Stop tracks (freezes track.stats and closes processor.readable), await pump, release reader lock.
      for (const track of state.stream?.getTracks?.() ?? []) {
        try { track.stop(); } catch {}
      }
      let pumpTimer = null;
      await Promise.race([
        state.pump.catch(() => {}),
        new Promise((done) => {
          pumpTimer = setTimeout(() => {
            try { state.reader?.cancel?.().catch(() => {}); } catch {}
            done();
          }, 2000);
        }),
      ]);
      if (pumpTimer !== null) clearTimeout(pumpTimer);
      try {
        state.reader?.releaseLock?.();
        readerReleased = true;
      } catch {}

      // (c) Drain spill queue via ondequeue, then flush and close VideoEncoder.
      while (state.spill.length > 0 && state.getEncoder()?.state === 'configured' && !state.getError()) {
        state.drainSpill();
        if (state.spill.length === 0) break;
        await state.waitForDequeue(50);
      }
      const enc = state.getEncoder();
      if (enc && enc.state === 'configured' && !state.getError()) {
        await enc.flush();
      }
      if (enc && enc.state !== 'closed') {
        try { enc.close(); } catch {}
      }

      // (d) Read track.stats AFTER encoder.flush() so deliveredFrames and encodedFrames cover the same span.
      frameStats = computeFrameStats(readStats());

      // (e) Flush remaining muxed Matroska chunks.
      await state.flushPendingChunks();
    } catch (err) {
      stopError = err;
      if (!frameStats) {
        try { frameStats = computeFrameStats(readStats()); } catch {}
      }
    } finally {
      state.clearSpill();
      const enc = state.getEncoder();
      if (enc && enc.state !== 'closed') {
        try { enc.close(); } catch {}
      }
      if (!readerReleased) {
        try { state.reader?.cancel?.().catch(() => {}); } catch {}
      }
      for (const track of state.stream?.getTracks?.() ?? []) {
        try { track.stop(); } catch {}
      }
    }
    const err = state.getError() || stopError;
    const wrongFrameSize = state.getWrongFrameSize?.() ?? null;
    return err ? { frameStats, wrongFrameSize, error: err.message || String(err) } : { frameStats, wrongFrameSize };
  }

  // MediaRecorder fallback: read track.stats inside the 'stop' handler AFTER final dataavailable flushes (#28).
  let atStop = null;
  // Read the size while the track is live; a stopped one no longer reports it.
  const wrongFrameSize = state.finishFrameSizeWatch?.() ?? null;
  try {
    if (state.recorder && state.recorder.state !== 'inactive') {
      await new Promise((done) => {
        const finish = () => {
          atStop = readStats();
          done();
        };
        state.recorder.addEventListener('stop', finish, { once: true });
        state.recorder.addEventListener('error', finish, { once: true });
        try {
          state.recorder.stop();
        } catch {
          atStop = readStats();
          done();
        }
      });
    } else {
      atStop = readStats();
    }
  } finally {
    for (const blob of state.chunks ?? []) {
      const buf = await blob.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const sliceSize = 256 * 1024;
      for (let offset = 0; offset < bytes.length; offset += sliceSize) {
        const slice = bytes.subarray(offset, Math.min(offset + sliceSize, bytes.length));
        let binary = '';
        for (let i = 0; i < slice.length; i += 8192) {
          binary += String.fromCharCode(...slice.subarray(i, i + 8192));
        }
        await window.__screenKitTabCaptureChunk(btoa(binary));
      }
    }
    if (state.stream) {
      for (const track of state.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors.
        }
      }
    }
  }
  return { frameStats: computeFrameStats(atStop), wrongFrameSize };
}

/** Best-effort in-page abort cleanup: frees spill queue, cancels reader, closes encoder, stops tracks. */
function abortTabCaptureInPage() {
  const state = window.__screenKitTabCapture;
  if (!state) return;
  delete window.__screenKitTabCapture;
  if (typeof state.abortResources === 'function') {
    state.abortResources();
    return;
  }
  state.finishFrameSizeWatch?.();
  if (state.recorder && state.recorder.state !== 'inactive') {
    try { state.recorder.stop(); } catch {}
  }
  for (const track of state.stream?.getTracks?.() ?? []) {
    try { track.stop(); } catch {}
  }
}

export async function createBrowserTakeCapture({
  cwd = process.cwd(),
  out,
  captureMode,
  captureBackend,
  windowless,
  scale,
  executablePath,
  playwright,
  focusController,
  encodeFrames = encodeScreencastFrames,
  transcodeStream = transcodeCapturedStream,
  probePacketTimes = probeStreamPacketTimes,
  writeFrame = writeFile,
  onPhaseChange,
  signal,
  supervisor,
} = {}) {
  if (!out) throw Error('Browser take capture needs an output directory');
  if (captureMode !== undefined) validateCaptureMode(captureMode);
  if (captureBackend !== undefined) validateCaptureBackend(captureBackend);
  if (windowless !== undefined) validateWindowless(windowless);
  cwd = resolve(cwd);
  out = resolve(cwd, out);

  const focus = focusController ?? createMacFocusController();
  let phase = 'idle';
  let runnerClosed = false;
  let activeBrowser = null;
  let activeContext = null;
  let activeCdp = null;

  const setPhase = (nextPhase) => {
    if (phase === nextPhase) return;
    const prevPhase = phase;
    phase = nextPhase;
    if (typeof onPhaseChange === 'function') {
      onPhaseChange(nextPhase, prevPhase);
    }
  };

  async function cleanupActive() {
    const cdp = activeCdp;
    const context = activeContext;
    const browser = activeBrowser;
    activeCdp = null;
    activeContext = null;
    activeBrowser = null;
    if (cdp) {
      await cdp.send('Page.stopScreencast').catch(() => {});
      await cdp.detach().catch(() => {});
    }
    if (context) await context.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }

  async function capture(name, recipe = {}, base, callOptions = {}) {
    if (runnerClosed || phase === 'closed') {
      throw Error('Browser take capture runner is closed');
    }
    if (phase !== 'idle') {
      throw Error(`Browser take capture is already in progress (phase: ${phase})`);
    }

    if (name !== undefined && !/^[\w][\w.-]*$/.test(name)) {
      throw Error(`Invalid recipe name: ${name}`);
    }
    if (recipe?.driver === 'agent-browser') {
      const prefix = name ? `${name}: ` : '';
      throw Error(
        `${prefix}driver "agent-browser" is no longer supported; built-in playwright-core browser capture replaced it (remove driver: "agent-browser")`
      );
    }
    if (recipe.frame || recipe.clip || (recipe.themes?.length ?? 1) > 1) {
      throw Error('Browser video takes require a single uncropped viewport');
    }

    const mode = captureMode !== undefined
      ? validateCaptureMode(captureMode)
      : 'captureMode' in recipe
        ? validateCaptureMode(recipe.captureMode)
        : 'headless';

    const requestedBackend = captureBackend !== undefined
      ? captureBackend
      : 'captureBackend' in recipe
        ? recipe.captureBackend
        : process.env.SCREEN_KIT_CAPTURE_BACKEND || 'auto';
    const backend = resolveCaptureBackend({ captureBackend: requestedBackend, captureMode: mode });
    // A headless take has no window either way, so `windowless` only changes a quality one. A screencast is the one
    // quality backend that needs a window, so it keeps one unless the recipe asks otherwise and is refused below.
    const recipeWindowless = 'windowless' in recipe ? validateWindowless(recipe.windowless) : backend === 'tab-capture';
    const noWindow = (windowless ?? recipeWindowless) && mode === 'quality';
    if (noWindow && backend !== 'tab-capture') {
      throw Error(`A windowless quality take needs captureBackend "tab-capture" (received "${backend}")`);
    }

    const format = recipe.format ?? recipe.output?.format ?? 'mp4';
    if (!['mp4', 'webm'].includes(format)) {
      throw Error(`Unsupported browser take video format: ${format}`);
    }

    const requestedFps = recipe.fps ?? 60;
    if (!Number.isInteger(requestedFps) || requestedFps < 1 || requestedFps > 120) {
      throw Error(`Invalid browser take fps: ${requestedFps}`);
    }
    if (recipe.duration !== undefined && (!Number.isFinite(recipe.duration) || recipe.duration <= 0 || recipe.duration > 600)) {
      throw Error(`Invalid browser take duration: ${recipe.duration}`);
    }

    const colorSpace = recipe.colorSpace ?? 'srgb';
    if (!['srgb', 'p3'].includes(colorSpace)) {
      throw Error(`Unsupported browser take colorSpace: ${colorSpace}`);
    }
    const input = validateTakeInput(recipe.input ?? 'mouse');
    const touch = input === 'touch';

    const defaultDsf = mode === 'quality' ? 2 : 1;
    const dsf = recipe.deviceScaleFactor ?? scale ?? recipe.scale ?? defaultDsf;
    const viewport = normalizeViewport(recipe.viewport ?? [1440, 810], dsf);
    const url = storyUrl(base ?? recipe.base, recipe, recipe.themes?.[0] ?? 'dark');
    const effectiveSignal = callOptions?.signal ?? recipe?.signal ?? signal;
    const effectiveSupervisor = callOptions?.supervisor ?? supervisor;
    throwIfAborted(effectiveSignal);

    // Transition synchronously to `launching` before the first `await` so concurrent `capture()` calls fail fast.
    setPhase('launching');

    let framesDir = null;
    let previousFrontmost = null;
    const warnings = [];
    const handBackFocus = async (bundleId, { browserClosed = false } = {}) => {
      const returned = await focus.restoreFrontmost(bundleId);
      if (returned !== false || bundleId === CAPTURE_BROWSER_BUNDLE_ID || warnings.length > 0) return;
      const warning = browserClosed
        ? `Focus was not returned to ${bundleId} after the take. The capture browser has closed, so the take is not affected.`
        : `Focus was not returned to ${bundleId}: the capture browser may be in front, and clicks can land in the take. ` +
          `Remove ${backend === 'tab-capture' ? 'windowless: false' : 'captureBackend "screencast"'} to keep it off the screen.`;
      warnings.push(warning);
      console.error(`screen-kit: ${name ? `${name}: ` : ''}${warning}`);
    };
    let screencastSession = null;
    let tabCaptureActive = false;
    let tabCapturePage = null;
    let rawStreamFile = null;
    let rawStreamBytes = 0;
    let tabCaptureFrameStats = null;
    let wrongFrameSize = null;
    let chunkWriteChain = Promise.resolve();
    const pendingWrites = [];
    let drained = false;

    let abortTabCapturePromise = null;
    const abortTabCapture = () => {
      if (abortTabCapturePromise) return abortTabCapturePromise;
      const pageRef = tabCapturePage;
      tabCaptureActive = false;
      tabCapturePage = null;
      if (!pageRef || typeof pageRef.evaluate !== 'function') {
        abortTabCapturePromise = Promise.resolve();
        return abortTabCapturePromise;
      }
      abortTabCapturePromise = Promise.race([
        pageRef.evaluate(abortTabCaptureInPage).catch(() => {}),
        new Promise((done) => setTimeout(done, 50)),
      ]);
      return abortTabCapturePromise;
    };

    const onCaptureAbort = () => {
      screencastSession?.deactivate();
      void abortTabCapture().finally(() => cleanupActive());
    };
    if (effectiveSignal) {
      effectiveSignal.addEventListener('abort', onCaptureAbort, { once: true });
    }

    const stopTabCapture = async ({ checkErrors = false } = {}) => {
      if (!tabCaptureActive) return;
      tabCaptureActive = false;
      const pageRef = tabCapturePage;
      tabCapturePage = null;
      if (!pageRef || typeof pageRef.evaluate !== 'function') return;
      let stopResult = null;
      try {
        stopResult = await pageRef.evaluate(stopTabCaptureInPage);
      } catch (err) {
        if (checkErrors) {
          const msg = err instanceof Error ? err.message : String(err);
          throw Error(
            msg.startsWith('Tab capture encoder failed') ? msg : `Tab capture encoder failed: ${msg}`,
            { cause: err },
          );
        }
        // Ignore teardown errors when called from error-path cleanup (checkErrors: false).
        return;
      }
      if (stopResult && typeof stopResult === 'object' && 'frameStats' in stopResult) {
        tabCaptureFrameStats = stopResult.frameStats;
        wrongFrameSize = stopResult.wrongFrameSize ?? null;
        if (checkErrors && stopResult.error) {
          throw Error(`Tab capture encoder failed: ${stopResult.error}`);
        }
      } else {
        tabCaptureFrameStats = stopResult ?? null;
      }
    };

    const drainSession = async ({ checkWriteErrors = false } = {}) => {
      if (drained) return;
      drained = true;
      if (!runnerClosed && phase !== 'closed') {
        setPhase('draining');
      }
      const screencastWriteResults = screencastSession
        ? await screencastSession.stop({ stopCdp: false })
        : [];
      await stopTabCapture({ checkErrors: checkWriteErrors });
      const writeResults = [...screencastWriteResults, ...(await Promise.allSettled(pendingWrites))];
      await cleanupActive();
      if (previousFrontmost) {
        const frontmostToRestore = previousFrontmost;
        previousFrontmost = null;
        await handBackFocus(frontmostToRestore, { browserClosed: true });
      }
      if (checkWriteErrors) {
        const rejectedWrite = writeResults.find((entry) => entry.status === 'rejected');
        if (rejectedWrite) {
          throw rejectedWrite.reason;
        }
      }
    };

    try {
      await mkdir(out, { recursive: true });
      framesDir = assertPathInsideDir(join(out, `.frames-${randomUUID()}`), out, 'frames directory');
      await mkdir(framesDir, { recursive: true });

      throwIfAborted(effectiveSignal);
      const pw = playwright ?? await import('playwright-core');
      const chromium = pw.chromium;
      const resolvedExecutable = playwright
        ? executablePath
        : resolveChromiumExecutable({ playwrightChromium: chromium, executablePath });

      const titleToken = backend === 'tab-capture' ? `screen-kit-tab-${randomUUID()}` : undefined;
      const launchArgs = buildBrowserLaunchArgs({
        mode,
        backend,
        colorSpace,
        url,
        titleToken,
        input,
        windowless: noWindow,
        deviceScaleFactor: viewport.deviceScaleFactor,
        browserArgs: recipe.browserArgs,
      });

      throwIfAborted(effectiveSignal);
      previousFrontmost = mode === 'quality' && !noWindow ? await focus.captureFrontmost() : null;
      throwIfAborted(effectiveSignal);
      activeBrowser = await chromium.launch({
        headless: mode === 'headless',
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        ...(resolvedExecutable ? { executablePath: resolvedExecutable } : {}),
        args: launchArgs,
      });

      if (effectiveSignal?.aborted) {
        await cleanupActive();
        throw toAbortError(effectiveSignal);
      }
      await effectiveSupervisor?.trackNewChildren({ adoptLabel: 'screen-kit browser' });

      throwIfAborted(effectiveSignal);
      activeContext = await activeBrowser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: viewport.deviceScaleFactor,
        // Touch emulation: (pointer: coarse), (hover: none), navigator.maxTouchPoints, mobile viewport.
        ...(touch ? { hasTouch: true, isMobile: true } : {}),
      });
      let page = await activeContext.newPage();
      if (backend === 'tab-capture' && await isWindowTooWide(activeContext, page, viewport.width)) {
        page = await reopenAsPopup(activeContext, page);
      }

      if (mode === 'quality' && previousFrontmost) {
        await handBackFocus(previousFrontmost);
      }

      setPhase('preparing');
      throwIfAborted(effectiveSignal);
      await page.goto(url, { waitUntil: 'load', timeout: recipe.readyTimeout ?? 30000 });
      if (mode === 'quality' && previousFrontmost) {
        await handBackFocus(previousFrontmost);
        await sleep(150, effectiveSignal);
      }

      throwIfAborted(effectiveSignal);
      await waitForPageReady(page, recipe);
      if (touch) {
        const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
        if (coarse !== true) {
          throw Error('Touch input: the page does not match (pointer: coarse); touch emulation failed');
        }
      }
      for (const prep of recipe.prepare ?? []) await runPrepAction(page, prep, effectiveSignal);
      for (const setupAction of recipe.setup ?? []) await runPrepAction(page, setupAction, effectiveSignal);
      if ((recipe.prepare?.length ?? 0) + (recipe.setup?.length ?? 0) > 0) {
        throwIfAborted(effectiveSignal);
        await waitForPageReady(page, recipe);
      }

      const [initX, initY] = recipe.initialPointer
        ? toPointTuple(recipe.initialPointer, 'initialPointer')
        : [roundCoord(viewport.width / 2), roundCoord(viewport.height / 2)];
      let pointerX = initX;
      let pointerY = initY;
      throwIfAborted(effectiveSignal);
      // A phone has no hovering pointer: touch takes never move the mouse.
      if (!touch) await page.mouse.move(pointerX, pointerY);

      activeCdp = await activeContext.newCDPSession(page);
      let rawFrames = [];
      let initialFrameFile = null;
      let startedAt = null;
      let takeStartMs = performance.now();

      if (backend === 'tab-capture') {
        rawStreamFile = join(framesDir, 'raw-capture.webm');
        const videoBitsPerSecond = recipe.captureBitrate ?? 35_000_000;

        await page.exposeFunction('__screenKitTabCaptureStart', (chosenMimeType) => {
          takeStartMs = performance.now();
          startedAt = new Date().toISOString();
          if (typeof chosenMimeType === 'string') {
            if (chosenMimeType.includes('matroska')) {
              rawStreamFile = join(framesDir, 'raw-capture.mkv');
            } else if (chosenMimeType.includes('mp4')) {
              rawStreamFile = join(framesDir, 'raw-capture.mp4');
            }
          }
        });
        await page.exposeFunction('__screenKitTabCaptureChunk', (base64Chunk) => {
          if (typeof base64Chunk !== 'string' || !base64Chunk.length) return;
          const bytes = Buffer.from(base64Chunk, 'base64');
          const targetFile = rawStreamFile;
          rawStreamBytes += bytes.length;
          const writeOp = (chunkWriteChain = chunkWriteChain.then(() =>
            appendFile(targetFile, bytes)
          ));
          writeOp.catch(() => {});
          pendingWrites.push(writeOp);
        });

        await page.exposeFunction('__screenKitTabCaptureGrow', (extraHeight) =>
          growCaptureWindow(activeCdp, extraHeight)
        );

        setPhase('recording');
        throwIfAborted(effectiveSignal);

        tabCapturePage = page;
        tabCaptureActive = true;
        const refused = await page.evaluate(startTabCaptureInPage, {
          token: titleToken,
          expected: expectedTakeSize(viewport),
          viewport: { width: viewport.width, height: viewport.height },
          settleMs: TAB_SIZE_SETTLE_MS,
          settleLimitMs: TAB_SIZE_SETTLE_LIMIT_MS,
          fps: requestedFps,
          bps: videoBitsPerSecond,
          colorSpace,
        });
        if (refused?.wrongFrameSize) assertTakeSize(refused.wrongFrameSize, viewport);
        if (!startedAt) {
          startedAt = new Date().toISOString();
          takeStartMs = performance.now();
        }
      } else {
        screencastSession = await startCdpScreencastCapture({
          cdp: activeCdp,
          framesDir,
          maxWidth: Math.round(viewport.width * viewport.deviceScaleFactor),
          maxHeight: Math.round(viewport.height * viewport.deviceScaleFactor),
          format: recipe.screencastFormat ?? 'jpeg',
          quality: recipe.screencastQuality ?? 94,
          writeFrame,
          onRecordingStart: () => setPhase('recording'),
          signal: effectiveSignal,
        });
        initialFrameFile = screencastSession.initialFrameFile;
        rawFrames = screencastSession.rawFrames;
        startedAt = new Date().toISOString();
        takeStartMs = screencastSession.startMs;
      }

      const events = [];
      let lastT = 0;
      const nowT = () => {
        const raw = roundTime((performance.now() - takeStartMs) / 1000);
        lastT = Math.max(lastT, raw);
        return lastT;
      };
      const emit = (event) => {
        const t = event.t !== undefined ? Math.max(lastT, roundTime(event.t)) : nowT();
        lastT = t;
        events.push({ t, ...event, ...(event.t !== undefined ? { t } : {}) });
      };

      if (!touch) emit({ t: 0, type: 'pointermove', x: pointerX, y: pointerY });

      const sampleRate = Math.min(requestedFps, 60);
      // Play timed path samples in real time: dispatch each as it falls due, skip late ones (never
      // the last), and record a pointermove per dispatched sample.
      const playPath = async (samples, dispatchMove, eventFields = {}) => {
        const startMs = performance.now();
        for (let i = 0; i < samples.length; i++) {
          throwIfAborted(effectiveSignal);
          const sample = samples[i];
          const remainingMs = startMs + sample.t * 1000 - performance.now();
          if (remainingMs > 1) {
            await sleep(remainingMs, effectiveSignal);
          } else if (remainingMs < -20 && i < samples.length - 1) {
            continue;
          }
          throwIfAborted(effectiveSignal);
          pointerX = sample.x;
          pointerY = sample.y;
          const moveT = nowT();
          await dispatchMove(pointerX, pointerY);
          emit({ t: moveT, type: 'pointermove', x: pointerX, y: pointerY, ...eventFields });
        }
      };
      const glideTo = async (toX, toY, duration, arc = 0.08) => {
        throwIfAborted(effectiveSignal);
        const distance = Math.hypot(toX - pointerX, toY - pointerY);
        const moveDur = duration ?? defaultMoveDuration(distance);
        if (moveDur <= 0 || distance < 0.5) {
          if (distance > 0) {
            pointerX = roundCoord(toX);
            pointerY = roundCoord(toY);
            const moveT = nowT();
            await page.mouse.move(pointerX, pointerY);
            emit({ t: moveT, type: 'pointermove', x: pointerX, y: pointerY });
          }
          return;
        }
        const samples = minimumJerkTrajectory({
          from: [pointerX, pointerY],
          to: [toX, toY],
          duration: moveDur,
          sampleRate,
          startTime: 0,
          arc,
          includeStart: false,
        });
        await playPath(samples, (x, y) => page.mouse.move(x, y));
      };

      // Touch input: one finger driven through CDP Input.dispatchTouchEvent.
      let fingerDown = false;
      const dispatchTouch = (type, x, y) =>
        activeCdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: type === 'touchEnd'
            ? []
            : [{ x, y, radiusX: TOUCH_RADIUS, radiusY: TOUCH_RADIUS, force: 1, id: 0 }],
        });
      const touchStart = async (x, y) => {
        if (fingerDown) throw Error('Touch input: touchdown while the finger is already down (add a touchup first)');
        throwIfAborted(effectiveSignal);
        pointerX = roundCoord(x);
        pointerY = roundCoord(y);
        const downT = nowT();
        await dispatchTouch('touchStart', pointerX, pointerY);
        fingerDown = true;
        emit({ t: downT, type: 'pointerdown', x: pointerX, y: pointerY, button: 'left', pointerType: 'touch' });
      };
      const touchEnd = async () => {
        if (!fingerDown) throw Error('Touch input: touchup while no finger is down');
        throwIfAborted(effectiveSignal);
        const upT = nowT();
        await dispatchTouch('touchEnd', pointerX, pointerY);
        fingerDown = false;
        emit({ t: upT, type: 'pointerup', x: pointerX, y: pointerY, button: 'left', pointerType: 'touch' });
      };
      const touchGlide = async (toX, toY, duration, easing) => {
        if (!fingerDown) throw Error('Touch input: touchmove needs a finger down (touchdown first)');
        const distance = Math.hypot(toX - pointerX, toY - pointerY);
        const samples = minimumJerkTrajectory({
          from: [pointerX, pointerY],
          to: [toX, toY],
          duration: duration ?? defaultTouchMoveDuration(distance),
          sampleRate,
          arc: 0,
          includeStart: false,
          easing,
        });
        await playPath(samples, (x, y) => dispatchTouch('touchMove', x, y), { pointerType: 'touch' });
      };
      const tapAt = async (x, y, rawHold, defaultHold, count = 1) => {
        const hold = seconds(rawHold, defaultHold, 'tap hold');
        if (!Number.isInteger(count) || count < 1 || count > 3) throw Error(`Invalid tap count: ${count}`);
        for (let c = 1; c <= count; c++) {
          await touchStart(x, y);
          await sleep(hold * 1000, effectiveSignal);
          await touchEnd();
          if (c < count) await sleep(80, effectiveSignal);
        }
      };
      // Place an event at its own time among those already emitted (for a gesture summary written
      // after its motion, whose targets resolve only as the finger reaches them).
      const insertEvent = (event) => {
        let index = events.length;
        while (index > 0 && events[index - 1].t > event.t) index -= 1;
        events.splice(index, 0, event);
      };
      const seconds = (value, fallback, label) => {
        const resolved = value ?? fallback;
        if (!Number.isFinite(resolved) || resolved < 0) throw Error(`Invalid touch ${label}: ${resolved}`);
        return resolved;
      };

      const steps = recipe.steps ?? [];
      let previousPlannedAt = 0;

      for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
        throwIfAborted(effectiveSignal);
        const rawStep = steps[stepIndex];
        if (rawStep && typeof rawStep === 'object' && !Array.isArray(rawStep) && rawStep.at !== undefined) {
          if (!Number.isFinite(rawStep.at) || rawStep.at < previousPlannedAt || (recipe.duration !== undefined && rawStep.at > recipe.duration)) {
            throw Error('Browser take step `at` times must be ordered and within duration');
          }
          previousPlannedAt = rawStep.at;
          await sleep(rawStep.at * 1000 - (performance.now() - takeStartMs), effectiveSignal);
        }

        if (typeof rawStep === 'string') {
          throwIfAborted(effectiveSignal);
          await page.evaluate(`(async () => { ${helpers}\n${rawStep}\n })()`);
          continue;
        }
        if (Array.isArray(rawStep)) {
          const [cmd, arg] = rawStep;
          if (cmd === 'click' && touch) {
            throw Error('Touch input: use { type: "tap" } instead of the ["click", ...] command');
          }
          if (cmd === 'click') {
            const [tx, ty] = await resolveTargetPoint(page, arg, undefined, { viewport, signal: effectiveSignal });
            await glideTo(tx, ty);
            throwIfAborted(effectiveSignal);
            await page.mouse.down({ button: 'left' });
            emit({ type: 'pointerdown', x: pointerX, y: pointerY, button: 'left' });
            await sleep(70, effectiveSignal);
            await page.mouse.up({ button: 'left' });
            emit({ type: 'pointerup', x: pointerX, y: pointerY, button: 'left' });
            continue;
          }
          if (cmd === 'press') {
            const { key, modifiers } = parseKeySpec(String(arg));
            throwIfAborted(effectiveSignal);
            await page.keyboard.press([...modifiers, key].join('+'));
            emit({ type: 'key', key, modifiers, action: 'press' });
            continue;
          }
          if (cmd === 'type') {
            if (typeof arg !== 'string') throw Error('Type command requires a text string');
            throwIfAborted(effectiveSignal);
            if (typeof page.keyboard.type === 'function' && !effectiveSignal) {
              await page.keyboard.type(arg, { delay: 65 });
            } else {
              const chars = [...arg];
              for (let c = 0; c < chars.length; c++) {
                throwIfAborted(effectiveSignal);
                if (typeof page.keyboard.type === 'function') {
                  await page.keyboard.type(chars[c]);
                } else {
                  await page.keyboard.press(chars[c]);
                }
                if (c + 1 < chars.length) await sleep(65, effectiveSignal);
              }
            }
            nowT();
            continue;
          }
          throw Error(`Unsupported browser take command array: ${JSON.stringify(rawStep)}`);
        }
        if (!rawStep || typeof rawStep !== 'object') {
          throw Error(`Invalid browser take step at index ${stepIndex}`);
        }

        if (rawStep.camera !== undefined) {
          const camCheck = validateStepCameraHint(rawStep.camera, `steps[${stepIndex}].camera`);
          if (!camCheck.ok) {
            throw Error(`Invalid step camera hint: ${camCheck.errors.join('; ')}`);
          }
        }
        const stepNarration = rawStep.narration !== undefined ? rawStep.narration : rawStep.say;
        if (stepNarration !== undefined) {
          const narrCheck = validateStepNarration(stepNarration, `steps[${stepIndex}].narration`);
          if (!narrCheck.ok) {
            throw Error(`Invalid step narration: ${narrCheck.errors.join('; ')}`);
          }
        }

        const stepSound = rawStep.sound;
        if (stepSound !== undefined) {
          const soundCheck = validateStepSound(stepSound, `steps[${stepIndex}].sound`);
          if (!soundCheck.ok) {
            throw Error(`Invalid step sound: ${soundCheck.errors.join('; ')}`);
          }
        }

        const kind = rawStep.type
          ?? (rawStep.tap !== undefined ? 'tap'
            : rawStep.click !== undefined ? 'click'
            : rawStep.drag !== undefined || (rawStep.from !== undefined && rawStep.to !== undefined) ? 'drag'
            : rawStep.hover !== undefined || (rawStep.move !== undefined && typeof rawStep.move !== 'boolean') ? 'move'
            : rawStep.wheel !== undefined ? 'wheel'
            : rawStep.gesture !== undefined ? 'gesture'
            : rawStep.key !== undefined || rawStep.press !== undefined ? 'key'
            : rawStep.text !== undefined ? 'type'
            : rawStep.pause !== undefined || rawStep.wait !== undefined ? 'pause'
            : rawStep.eval !== undefined ? 'eval'
            : stepNarration !== undefined || stepSound !== undefined ? (rawStep.duration !== undefined ? 'pause' : 'step')
            : null);

        if (touch && MOUSE_STEPS.has(kind)) {
          throw Error(
            `Touch input: step ${stepIndex} "${kind}" drives a mouse; use ${TOUCH_STEP_TYPES.join(', ')} with input: "touch"`
          );
        }
        if (!touch && TOUCH_STEPS.has(kind)) {
          throw Error(`Step ${stepIndex} "${kind}" is a touch step; set input: "touch" on the recipe`);
        }

        const locatorOpts = {
          viewport,
          ...(effectiveSignal ? { signal: effectiveSignal } : {}),
          ...(rawStep.timeout !== undefined
            ? { timeout: rawStep.timeout }
            : recipe.stepTimeout !== undefined
              ? { timeout: recipe.stepTimeout }
              : {}),
        };

        const stepLabel = rawStep.label;
        const stepCamera = rawStep.camera;
        const shouldEmitStep =
          stepLabel !== undefined ||
          stepCamera !== undefined ||
          stepNarration !== undefined ||
          stepSound !== undefined ||
          kind === 'step';
        let stepEmitted = false;
        let stepEventIndex = -1;
        const emitStepMarker = (resolvedTarget = null) => {
          if (stepEmitted || !shouldEmitStep) return;
          stepEmitted = true;
          const resolvedIndex = kind === 'step' ? (rawStep.index ?? stepIndex) : stepIndex;
          const rawLabel = stepLabel !== undefined ? stepLabel : (kind === 'step' ? rawStep.name : undefined);
          const normalizedLabel = rawLabel !== undefined
            ? (String(rawLabel).trim() || `step-${resolvedIndex}`)
            : `step-${resolvedIndex}`;
          stepEventIndex = events.length;
          emit({
            type: 'step',
            index: resolvedIndex,
            label: normalizedLabel,
            ...(resolvedTarget ? { target: [roundCoord(resolvedTarget[0]), roundCoord(resolvedTarget[1])] } : {}),
            ...(stepCamera !== undefined ? { camera: structuredClone(stepCamera) } : {}),
            ...(stepNarration !== undefined ? { narration: structuredClone(stepNarration) } : {}),
            ...(stepSound !== undefined ? { sound: structuredClone(stepSound) } : {}),
          });
        };

        switch (kind) {
          case 'step': {
            const explicitTarget = rawStep.target !== undefined
              ? await resolveTargetPoint(page, rawStep.target, undefined, locatorOpts)
              : null;
            emitStepMarker(explicitTarget);
            break;
          }
          case 'move':
          case 'hover': {
            const targetSpec = rawStep.to ?? rawStep.target ?? rawStep.hover ?? rawStep.move
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            const [tx, ty] = await resolveTargetPoint(page, targetSpec, undefined, locatorOpts);
            emitStepMarker([tx, ty]);
            await glideTo(tx, ty, rawStep.duration, rawStep.arc ?? 0.08);
            break;
          }
          case 'click':
          case 'dblclick': {
            const targetSpec = rawStep.target ?? rawStep.click
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            const [tx, ty] = await resolveTargetPoint(page, targetSpec, [pointerX, pointerY], locatorOpts);
            emitStepMarker([tx, ty]);
            const button = rawStep.button ?? 'left';
            if (!BUTTONS.has(button)) throw Error(`Invalid mouse button: ${button}`);
            const clickModifiers = [];
            for (const mod of rawStep.modifiers ?? []) {
              const canonical = MODIFIER_MAP.get(String(mod).toLowerCase());
              if (!canonical) throw Error(`Unsupported click modifier: ${mod}`);
              if (!clickModifiers.includes(canonical)) clickModifiers.push(canonical);
            }
            const clickCount = rawStep.clickCount ?? (kind === 'dblclick' ? 2 : 1);
            if (rawStep.move !== false) {
              await glideTo(tx, ty, rawStep.moveDuration, rawStep.arc ?? 0.08);
            } else {
              throwIfAborted(effectiveSignal);
              pointerX = roundCoord(tx);
              pointerY = roundCoord(ty);
              await page.mouse.move(pointerX, pointerY);
              emit({ type: 'pointermove', x: pointerX, y: pointerY });
            }
            throwIfAborted(effectiveSignal);
            for (const mod of clickModifiers) await page.keyboard.down(mod);
            try {
              for (let c = 1; c <= clickCount; c++) {
                throwIfAborted(effectiveSignal);
                await page.mouse.down({ button, clickCount: c });
                emit({
                  type: 'pointerdown',
                  x: pointerX,
                  y: pointerY,
                  button,
                  ...(clickModifiers.length > 0 ? { modifiers: [...clickModifiers] } : {}),
                });
                await sleep((rawStep.hold ?? 0.07) * 1000, effectiveSignal);
                await page.mouse.up({ button, clickCount: c });
                emit({ type: 'pointerup', x: pointerX, y: pointerY, button });
                if (c < clickCount) await sleep(50, effectiveSignal);
              }
            } finally {
              if (!effectiveSignal?.aborted) {
                for (const mod of [...clickModifiers].reverse()) {
                  await page.keyboard.up(mod).catch(() => {});
                }
              }
            }
            if (rawStep.settle) await sleep(rawStep.settle * 1000, effectiveSignal);
            break;
          }
          case 'pointerdown':
          case 'pointerup': {
            const targetSpec = rawStep.target
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            if (targetSpec) {
              const [tx, ty] = await resolveTargetPoint(page, targetSpec, undefined, locatorOpts);
              emitStepMarker([tx, ty]);
              await glideTo(tx, ty, rawStep.moveDuration);
            } else {
              emitStepMarker([pointerX, pointerY]);
            }
            const button = rawStep.button ?? 'left';
            if (!BUTTONS.has(button)) throw Error(`Invalid mouse button: ${button}`);
            const pointerModifiers = [];
            for (const mod of rawStep.modifiers ?? []) {
              const canonical = MODIFIER_MAP.get(String(mod).toLowerCase());
              if (!canonical) throw Error(`Unsupported pointer modifier: ${mod}`);
              if (!pointerModifiers.includes(canonical)) pointerModifiers.push(canonical);
            }
            throwIfAborted(effectiveSignal);
            if (kind === 'pointerdown') {
              for (const mod of pointerModifiers) await page.keyboard.down(mod);
              await page.mouse.down({ button });
            } else {
              await page.mouse.up({ button });
              for (const mod of [...pointerModifiers].reverse()) await page.keyboard.up(mod);
            }
            emit({
              type: kind,
              x: pointerX,
              y: pointerY,
              button,
              ...(pointerModifiers.length > 0 ? { modifiers: pointerModifiers } : {}),
            });
            break;
          }
          case 'drag': {
            const dragSpec = rawStep.drag && typeof rawStep.drag === 'object' ? rawStep.drag : rawStep;
            const [fromX, fromY] = await resolveTargetPoint(page, dragSpec.from, undefined, locatorOpts);
            const [toX, toY] = await resolveTargetPoint(page, dragSpec.to, undefined, locatorOpts);
            const explicitDragTarget = rawStep.target !== undefined
              ? await resolveTargetPoint(page, rawStep.target, undefined, locatorOpts)
              : [roundCoord((fromX + toX) / 2), roundCoord((fromY + toY) / 2)];
            emitStepMarker(explicitDragTarget);
            const button = dragSpec.button ?? 'left';
            if (!BUTTONS.has(button)) throw Error(`Invalid drag button: ${button}`);
            const dragDuration = dragSpec.duration ?? 0.6;
            if (!Number.isFinite(dragDuration) || dragDuration <= 0) {
              throw Error(`Invalid drag duration: ${dragDuration}`);
            }

            await glideTo(fromX, fromY, dragSpec.moveDuration, dragSpec.arc ?? 0.08);
            throwIfAborted(effectiveSignal);
            const dragStartT = nowT();
            emit({
              t: dragStartT,
              type: 'drag',
              from: [pointerX, pointerY],
              to: [roundCoord(toX), roundCoord(toY)],
              duration: roundTime(dragDuration),
            });
            await page.mouse.down({ button });
            emit({ type: 'pointerdown', x: pointerX, y: pointerY, button });
            await sleep(25, effectiveSignal);
            await glideTo(toX, toY, dragDuration, dragSpec.dragArc ?? 0.03);
            await sleep((dragSpec.releaseHold ?? 0.03) * 1000, effectiveSignal);
            throwIfAborted(effectiveSignal);
            await page.mouse.up({ button });
            emit({ type: 'pointerup', x: pointerX, y: pointerY, button });
            break;
          }
          case 'wheel': {
            const targetSpec = rawStep.target
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            if (targetSpec) {
              const [tx, ty] = await resolveTargetPoint(page, targetSpec, undefined, locatorOpts);
              emitStepMarker([tx, ty]);
              await glideTo(tx, ty, rawStep.moveDuration);
            } else {
              emitStepMarker(null);
            }
            const totalDx = rawStep.deltaX ?? 0;
            const totalDy = rawStep.deltaY ?? 0;
            if (!Number.isFinite(totalDx) || !Number.isFinite(totalDy)) {
              throw Error('Wheel step requires finite deltaX/deltaY');
            }
            const rawPhase = rawStep.phase ?? 'changed';
            if (!WHEEL_PHASES.has(rawPhase)) throw Error(`Invalid wheel phase: ${rawPhase}`);
            const phaseVal = rawPhase === 'maybegin' ? 'mayBegin' : rawPhase;
            const plannedWheelDur = rawStep.duration ?? 0.25;
            if (!Number.isFinite(plannedWheelDur) || plannedWheelDur < 0) {
              throw Error(`Invalid wheel duration: ${plannedWheelDur}`);
            }
            const wheelSubSteps = computeSmoothSubSteps({
              deltaX: totalDx,
              deltaY: totalDy,
              duration: plannedWheelDur,
              steps: rawStep.steps,
              sampleRate: 60,
            });
            const wheelStartT = nowT();
            const beforeWheelMs = performance.now();
            for (let s = 0; s < wheelSubSteps.length; s++) {
              throwIfAborted(effectiveSignal);
              const sub = wheelSubSteps[s];
              await page.mouse.wheel(sub.deltaX, sub.deltaY);
              if (plannedWheelDur > 0 && s + 1 < wheelSubSteps.length) {
                const targetElapsedMs = ((s + 1) / wheelSubSteps.length) * plannedWheelDur * 1000;
                const waitMs = targetElapsedMs - (performance.now() - beforeWheelMs);
                if (waitMs > 0.5) await sleep(waitMs, effectiveSignal);
              }
            }
            const measuredWheelDur = roundTime((performance.now() - beforeWheelMs) / 1000);
            const wheelDuration = Math.max(
              0.05,
              rawStep.duration !== undefined ? roundTime(rawStep.duration) : Math.max(roundTime(plannedWheelDur), measuredWheelDur),
            );
            emit({
              t: wheelStartT,
              type: 'wheel',
              x: pointerX,
              y: pointerY,
              deltaX: totalDx,
              deltaY: totalDy,
              phase: phaseVal,
              duration: wheelDuration,
            });
            nowT();
            if (rawStep.settle) await sleep(rawStep.settle * 1000, effectiveSignal);
            break;
          }
          case 'gesture':
          case 'scrollGesture': {
            const gestureKind = rawStep.kind ?? 'scroll';
            if (!GESTURE_KINDS.has(gestureKind)) throw Error(`Unsupported gesture kind: ${gestureKind}`);
            const targetSpec = rawStep.target
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            if (targetSpec) {
              const [tx, ty] = await resolveTargetPoint(page, targetSpec, undefined, locatorOpts);
              emitStepMarker([tx, ty]);
              if (rawStep.move === true) await glideTo(tx, ty, rawStep.moveDuration);
              else {
                throwIfAborted(effectiveSignal);
                pointerX = roundCoord(tx);
                pointerY = roundCoord(ty);
                await page.mouse.move(pointerX, pointerY);
                emit({ type: 'pointermove', x: pointerX, y: pointerY });
              }
            } else {
              emitStepMarker(null);
            }
            const gestureStartT = nowT();
            const beforeGestureMs = performance.now();
            let emittedDeltaX = 0;
            let emittedDeltaY = 0;

            if (gestureKind === 'pinch') {
              const scaleFactor = rawStep.scaleFactor ?? 1.25;
              if (!Number.isFinite(scaleFactor) || scaleFactor <= 0) {
                throw Error(`Invalid pinch scaleFactor: ${scaleFactor}`);
              }
              const totalDy = rawStep.deltaY ?? Number((-Math.log(scaleFactor) * 240).toFixed(4));
              const totalDx = rawStep.deltaX ?? 0;
              if (!Number.isFinite(totalDx) || !Number.isFinite(totalDy)) {
                throw Error('Pinch gesture requires finite deltaX/deltaY or positive scaleFactor');
              }
              const plannedDurSec = rawStep.duration ?? 0.28;
              if (!Number.isFinite(plannedDurSec) || plannedDurSec < 0) {
                throw Error(`Invalid pinch duration: ${plannedDurSec}`);
              }
              const pinchSubSteps = computeSmoothSubSteps({
                deltaX: totalDx,
                deltaY: totalDy,
                scaleFactor,
                duration: plannedDurSec,
                steps: rawStep.steps,
                sampleRate: 60,
              });
              const pinchStartMs = performance.now();
              for (let s = 0; s < pinchSubSteps.length; s++) {
                throwIfAborted(effectiveSignal);
                const sub = pinchSubSteps[s];
                await activeCdp.send('Input.dispatchMouseEvent', {
                  type: 'mouseWheel',
                  x: pointerX,
                  y: pointerY,
                  deltaX: sub.deltaX,
                  deltaY: sub.deltaY,
                  modifiers: 2,
                });
                if (plannedDurSec > 0 && s + 1 < pinchSubSteps.length) {
                  const targetElapsedMs = ((s + 1) / pinchSubSteps.length) * plannedDurSec * 1000;
                  const waitMs = targetElapsedMs - (performance.now() - pinchStartMs);
                  if (waitMs > 0.5) await sleep(waitMs, effectiveSignal);
                }
              }
              emittedDeltaX = totalDx;
              emittedDeltaY = roundCoord(totalDy);
            } else {
              const deltaX = rawStep.deltaX ?? rawStep.xDistance ?? 0;
              const deltaY = rawStep.deltaY ?? rawStep.yDistance ?? 0;
              if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
                throw Error('Scroll gesture requires finite deltaX/deltaY');
              }
              if (rawStep.repeatCount !== undefined) {
                throwIfAborted(effectiveSignal);
                const distance = Math.hypot(deltaX, deltaY);
                const speed = rawStep.speed ?? (
                  rawStep.duration && rawStep.duration > 0 && distance > 0
                    ? Math.max(50, Math.round(distance / rawStep.duration))
                    : 900
                );
                await activeCdp.send('Input.synthesizeScrollGesture', {
                  x: pointerX,
                  y: pointerY,
                  xDistance: deltaX,
                  yDistance: deltaY,
                  gestureSourceType: rawStep.gestureSourceType ?? 'mouse',
                  speed,
                  preventFling: rawStep.preventFling ?? false,
                  repeatCount: rawStep.repeatCount,
                  ...(rawStep.repeatDelayMs !== undefined ? { repeatDelayMs: rawStep.repeatDelayMs } : {}),
                });
              } else {
                const plannedScrollDur = rawStep.duration ?? 0.35;
                if (!Number.isFinite(plannedScrollDur) || plannedScrollDur < 0) {
                  throw Error(`Invalid scroll gesture duration: ${plannedScrollDur}`);
                }
                const scrollSubSteps = computeSmoothSubSteps({
                  deltaX,
                  deltaY,
                  duration: plannedScrollDur,
                  steps: rawStep.steps,
                  sampleRate: 60,
                });
                const scrollStartMs = performance.now();
                for (let s = 0; s < scrollSubSteps.length; s++) {
                  throwIfAborted(effectiveSignal);
                  const sub = scrollSubSteps[s];
                  // Trackpad scroll gestures use finger-drag delta convention (opposite wheel sign).
                  await activeCdp.send('Input.dispatchMouseEvent', {
                    type: 'mouseWheel',
                    x: pointerX,
                    y: pointerY,
                    deltaX: normalizeZero(-sub.deltaX),
                    deltaY: normalizeZero(-sub.deltaY),
                    modifiers: 0,
                  });
                  if (plannedScrollDur > 0 && s + 1 < scrollSubSteps.length) {
                    const targetElapsedMs = ((s + 1) / scrollSubSteps.length) * plannedScrollDur * 1000;
                    const waitMs = targetElapsedMs - (performance.now() - scrollStartMs);
                    if (waitMs > 0.5) await sleep(waitMs, effectiveSignal);
                  }
                }
              }
              emittedDeltaX = deltaX;
              emittedDeltaY = deltaY;
            }

            const measuredGestureDur = roundTime((performance.now() - beforeGestureMs) / 1000);
            const gestureDuration = Math.max(
              0.05,
              rawStep.duration !== undefined ? roundTime(rawStep.duration) : measuredGestureDur,
            );
            emit({
              t: gestureStartT,
              type: 'gesture',
              kind: gestureKind,
              x: pointerX,
              y: pointerY,
              deltaX: emittedDeltaX,
              deltaY: emittedDeltaY,
              ...(gestureKind === 'pinch' && rawStep.scaleFactor !== undefined ? { scaleFactor: rawStep.scaleFactor } : {}),
              duration: gestureDuration,
            });
            // Keep timestamp cursor at or after actual completion of the blocking CDP gesture.
            nowT();
            if (rawStep.settle) await sleep(rawStep.settle * 1000, effectiveSignal);
            break;
          }
          case 'tap': {
            const targetSpec = rawStep.target ?? rawStep.tap
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            const [tx, ty] = await resolveTargetPoint(page, targetSpec, [pointerX, pointerY], locatorOpts);
            emitStepMarker([tx, ty]);
            await tapAt(tx, ty, rawStep.hold, 0.06, rawStep.count ?? 1);
            if (rawStep.settle) await sleep(seconds(rawStep.settle, 0, 'settle') * 1000, effectiveSignal);
            break;
          }
          case 'swipe': {
            const fromSpec = rawStep.from ?? rawStep.target
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            if (fromSpec === null) throw Error('Swipe step needs from (or target, or x and y)');
            const [fromX, fromY] = await resolveTargetPoint(page, fromSpec, undefined, locatorOpts);
            let toX;
            let toY;
            if (rawStep.to !== undefined) {
              [toX, toY] = await resolveTargetPoint(page, rawStep.to, undefined, locatorOpts);
            } else if (rawStep.deltaX !== undefined || rawStep.deltaY !== undefined) {
              const dx = rawStep.deltaX ?? 0;
              const dy = rawStep.deltaY ?? 0;
              if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw Error('Swipe deltaX/deltaY must be finite');
              toX = fromX + dx;
              toY = fromY + dy;
            } else {
              throw Error('Swipe step needs to (or deltaX/deltaY)');
            }
            emitStepMarker([fromX, fromY]);
            const duration = seconds(rawStep.duration, 0.35, 'swipe duration');
            if (duration <= 0) throw Error(`Invalid touch swipe duration: ${duration}`);
            const easing = rawStep.easing ?? 'linear';
            pathEasing(easing, 0);
            const hold = seconds(rawStep.hold, 0.03, 'swipe hold');
            const releaseHold = seconds(rawStep.releaseHold, 0, 'swipe releaseHold');
            await touchStart(fromX, fromY);
            emit({
              type: 'gesture',
              kind: 'swipe',
              x: pointerX,
              y: pointerY,
              deltaX: roundCoord(toX - fromX),
              deltaY: roundCoord(toY - fromY),
              duration: roundTime(duration),
              pointerType: 'touch',
            });
            if (hold > 0) await sleep(hold * 1000, effectiveSignal);
            await touchGlide(toX, toY, duration, easing);
            if (releaseHold > 0) await sleep(releaseHold * 1000, effectiveSignal);
            await touchEnd();
            if (rawStep.settle) await sleep(seconds(rawStep.settle, 0, 'settle') * 1000, effectiveSignal);
            break;
          }
          case 'longPress': {
            const startSpec = rawStep.target ?? rawStep.from
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            const [startX, startY] = await resolveTargetPoint(page, startSpec, [pointerX, pointerY], locatorOpts);
            emitStepMarker([startX, startY]);
            const hold = seconds(rawStep.hold, 0.6, 'long-press hold');
            const releaseHold = seconds(rawStep.releaseHold, 0.05, 'long-press releaseHold');
            const waypoints = rawStep.path !== undefined
              ? rawStep.path
              : rawStep.to !== undefined
                ? [{ to: rawStep.to, ...(rawStep.duration !== undefined ? { duration: rawStep.duration } : {}) }]
                : [];
            if (!Array.isArray(waypoints)) throw Error('Long-press path must be an array of points or { to, duration, hold, easing }');
            await touchStart(startX, startY);
            await sleep(hold * 1000, effectiveSignal);
            if (waypoints.length > 0) {
              const moveStartT = nowT();
              const [dragFromX, dragFromY] = [pointerX, pointerY];
              for (const waypoint of waypoints) {
                const isLeg = waypoint && typeof waypoint === 'object' && !Array.isArray(waypoint) && waypoint.to !== undefined;
                const leg = isLeg ? waypoint : { to: waypoint };
                // Each point resolves when the finger heads for it: the page may have changed on the way.
                const [legX, legY] = await resolveTargetPoint(page, leg.to, undefined, locatorOpts);
                const legDuration = leg.duration === undefined ? undefined : seconds(leg.duration, 0, 'long-press leg duration');
                await touchGlide(legX, legY, legDuration, leg.easing ?? rawStep.easing ?? 'minimum-jerk');
                if (leg.hold !== undefined) await sleep(seconds(leg.hold, 0, 'long-press leg hold') * 1000, effectiveSignal);
              }
              insertEvent({
                t: moveStartT,
                type: 'gesture',
                kind: 'drag',
                x: dragFromX,
                y: dragFromY,
                deltaX: roundCoord(pointerX - dragFromX),
                deltaY: roundCoord(pointerY - dragFromY),
                duration: Math.max(0.05, roundTime(nowT() - moveStartT)),
                pointerType: 'touch',
              });
            }
            if (releaseHold > 0) await sleep(releaseHold * 1000, effectiveSignal);
            await touchEnd();
            if (rawStep.settle) await sleep(seconds(rawStep.settle, 0, 'settle') * 1000, effectiveSignal);
            break;
          }
          case 'touchdown': {
            const targetSpec = rawStep.target
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            const [tx, ty] = await resolveTargetPoint(page, targetSpec, [pointerX, pointerY], locatorOpts);
            emitStepMarker([tx, ty]);
            await touchStart(tx, ty);
            break;
          }
          case 'touchmove': {
            let tx;
            let ty;
            const targetSpec = rawStep.to ?? rawStep.target
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            if (targetSpec !== null) {
              [tx, ty] = await resolveTargetPoint(page, targetSpec, undefined, locatorOpts);
            } else if (rawStep.deltaX !== undefined || rawStep.deltaY !== undefined) {
              const dx = rawStep.deltaX ?? 0;
              const dy = rawStep.deltaY ?? 0;
              if (!Number.isFinite(dx) || !Number.isFinite(dy)) throw Error('Touchmove deltaX/deltaY must be finite');
              tx = pointerX + dx;
              ty = pointerY + dy;
            } else {
              throw Error('Touchmove step needs to (or target, x and y, or deltaX/deltaY)');
            }
            emitStepMarker([tx, ty]);
            const duration = rawStep.duration === undefined ? undefined : seconds(rawStep.duration, 0, 'touchmove duration');
            await touchGlide(tx, ty, duration, rawStep.easing ?? 'minimum-jerk');
            break;
          }
          case 'touchup': {
            emitStepMarker([pointerX, pointerY]);
            await touchEnd();
            if (rawStep.settle) await sleep(seconds(rawStep.settle, 0, 'settle') * 1000, effectiveSignal);
            break;
          }
          case 'key': {
            const explicitTarget = rawStep.target !== undefined
              ? await resolveTargetPoint(page, rawStep.target, undefined, locatorOpts)
              : null;
            emitStepMarker(explicitTarget);
            const action = rawStep.action ?? 'press';
            if (!KEY_ACTIONS.has(action)) throw Error(`Invalid key action: ${action}`);
            const { key, modifiers } = parseKeySpec(rawStep.key ?? rawStep.press, rawStep.modifiers);
            const chord = [...modifiers, key].join('+');
            throwIfAborted(effectiveSignal);
            if (action === 'press') {
              await page.keyboard.press(chord);
            } else if (action === 'down') {
              for (const mod of modifiers) await page.keyboard.down(mod);
              await page.keyboard.down(key);
            } else {
              await page.keyboard.up(key);
              for (const mod of [...modifiers].reverse()) await page.keyboard.up(mod);
            }
            emit({ type: 'key', key, modifiers, action });
            if (rawStep.settle) await sleep(rawStep.settle * 1000, effectiveSignal);
            break;
          }
          case 'type': {
            if (typeof rawStep.text !== 'string') {
              throw Error('Type step requires a text string');
            }
            const delayMs = rawStep.delayMs ?? 65;
            if (!Number.isFinite(delayMs) || delayMs < 0) {
              throw Error(`Invalid type delayMs: ${delayMs}`);
            }
            const settle = rawStep.settle ?? 0;
            if (!Number.isFinite(settle) || settle < 0) {
              throw Error(`Invalid type settle: ${settle}`);
            }
            const targetSpec = rawStep.target
              ?? (Number.isFinite(rawStep.x) && Number.isFinite(rawStep.y) ? [rawStep.x, rawStep.y] : null);
            if (targetSpec) {
              const [tx, ty] = await resolveTargetPoint(page, targetSpec, undefined, locatorOpts);
              emitStepMarker([tx, ty]);
              if (touch) {
                await tapAt(tx, ty, rawStep.hold, 0.05);
              } else {
                if (rawStep.move !== false) {
                  await glideTo(tx, ty, rawStep.moveDuration, rawStep.arc ?? 0.08);
                } else {
                  throwIfAborted(effectiveSignal);
                  pointerX = roundCoord(tx);
                  pointerY = roundCoord(ty);
                  await page.mouse.move(pointerX, pointerY);
                  emit({ type: 'pointermove', x: pointerX, y: pointerY });
                }
                throwIfAborted(effectiveSignal);
                await page.mouse.down({ button: 'left' });
                emit({ type: 'pointerdown', x: pointerX, y: pointerY, button: 'left' });
                await sleep((rawStep.hold ?? 0.05) * 1000, effectiveSignal);
                await page.mouse.up({ button: 'left' });
                emit({ type: 'pointerup', x: pointerX, y: pointerY, button: 'left' });
              }
            } else {
              emitStepMarker(null);
            }
            const emitKeys = rawStep.emitKeys === true || rawStep.includeKeys === true;
            const chars = [...rawStep.text];
            throwIfAborted(effectiveSignal);
            if (!emitKeys && !effectiveSignal && typeof page.keyboard.type === 'function') {
              if (chars.length > 0) {
                await page.keyboard.type(rawStep.text, { delay: delayMs });
              }
            } else {
              for (let c = 0; c < chars.length; c++) {
                throwIfAborted(effectiveSignal);
                const ch = chars[c];
                if (typeof page.keyboard.type === 'function') {
                  await page.keyboard.type(ch);
                } else {
                  await page.keyboard.press(ch);
                }
                if (emitKeys) {
                  emit({ type: 'key', key: ch, modifiers: [], action: 'press', typing: true });
                }
                if (delayMs > 0 && c + 1 < chars.length) await sleep(delayMs, effectiveSignal);
              }
            }
            nowT();
            if (settle > 0) await sleep(settle * 1000, effectiveSignal);
            break;
          }
          case 'pause': {
            const explicitTarget = rawStep.target !== undefined
              ? await resolveTargetPoint(page, rawStep.target, undefined, locatorOpts)
              : null;
            emitStepMarker(explicitTarget);
            const seconds = rawStep.duration ?? rawStep.pause ?? ((rawStep.wait ?? 0) / 1000);
            if (!Number.isFinite(seconds) || seconds < 0) throw Error(`Invalid pause duration: ${seconds}`);
            await sleep(seconds * 1000, effectiveSignal);
            break;
          }
          case 'eval': {
            const explicitTarget = rawStep.target !== undefined
              ? await resolveTargetPoint(page, rawStep.target, undefined, locatorOpts)
              : null;
            emitStepMarker(explicitTarget);
            throwIfAborted(effectiveSignal);
            await page.evaluate(`(async () => { ${helpers}\n${rawStep.eval}\n })()`);
            break;
          }
          default:
            throw Error(`Unknown browser take step: ${JSON.stringify(rawStep)}`);
        }

        // Unlabelled steps leave no marker, so record whether the sound has a press of its own to land on.
        if (stepSound !== undefined && stepEventIndex >= 0) {
          events[stepEventIndex].interactive = events.slice(stepEventIndex + 1).some(isStepActionEvent);
        }
      }

      const stepsElapsed = Math.max(lastT, (performance.now() - takeStartMs) / 1000);
      const durationExceeded = recipe.duration !== undefined && stepsElapsed > recipe.duration + 1e-3;

      if (recipe.duration !== undefined) {
        await sleep(recipe.duration * 1000 - (performance.now() - takeStartMs), effectiveSignal);
      } else {
        await sleep((recipe.tail ?? 0.2) * 1000, effectiveSignal);
      }

      // Allow any in-flight compositor frame from the final action to arrive before stopping.
      await sleep(40, effectiveSignal);
      const actualElapsed = Math.max(1 / requestedFps, (performance.now() - takeStartMs) / 1000);
      const targetDuration = recipe.duration !== undefined
        ? (recipe.truncate === true ? recipe.duration : Math.max(recipe.duration, stepsElapsed))
        : actualElapsed;

      await drainSession({ checkWriteErrors: true });

      setPhase('encoding');
      throwIfAborted(effectiveSignal);

      const videoFileName = `take.${format}`;
      const videoPath = assertPathInsideDir(join(out, videoFileName), out, 'take video');
      const statsElapsed = recipe.duration !== undefined && !durationExceeded ? recipe.duration : actualElapsed;

      let encoded;
      let preEncodeCapture;
      if (backend === 'tab-capture') {
        if (!rawStreamFile || rawStreamBytes <= 0) {
          throw Error('Tab capture produced no video chunks');
        }
        if (wrongFrameSize) assertTakeSize(wrongFrameSize, viewport);
        const packetTimes = await probePacketTimes(rawStreamFile, { signal: effectiveSignal });
        const streamRawFrames = packetTimes.map((t, idx) => ({ index: idx + 1, elapsed: t }));
        preEncodeCapture = computeRawCaptureStats({
          rawFrames: streamRawFrames,
          elapsedDuration: statsElapsed,
          requestedFps,
          truncated: recipe.truncate === true && durationExceeded,
          durationExceeded,
          events,
        });
        Object.assign(preEncodeCapture, tabCaptureDropStats(tabCaptureFrameStats, packetTimes.length));
        encoded = await transcodeStream({
          inputFile: rawStreamFile,
          framesDir,
          outputFile: videoPath,
          format,
          fps: requestedFps,
          targetDuration,
          colorSpace,
          signal: effectiveSignal,
        });
      } else {
        preEncodeCapture = computeRawCaptureStats({
          rawFrames,
          elapsedDuration: statsElapsed,
          requestedFps,
          truncated: recipe.truncate === true && durationExceeded,
          durationExceeded,
          events,
        });
        // A headless screencast is exempt: its frames are 1x unless the browser itself is scaled.
        if (mode === 'quality') {
          await assertScreencastFrameSizes([initialFrameFile, ...rawFrames.map((frame) => frame.file)], viewport);
        }
        encoded = await encodeFrames({
          initialFrameFile,
          rawFrames,
          framesDir,
          outputFile: videoPath,
          format,
          fps: requestedFps,
          targetDuration,
          colorSpace,
          signal: effectiveSignal,
        });
      }

      if (mode === 'quality') {
        try {
          assertTakeSize(encoded, viewport);
        } catch (error) {
          await rm(videoPath, { force: true });
          throw error;
        }
      }

      const rawCapture = {
        ...preEncodeCapture,
        backend,
        truncated: Boolean(preEncodeCapture.truncated || encoded.truncated),
      };
      const encodedFps = Number(encoded.fps.toFixed(2));

      const eventTrackData = {
        version: 1,
        captureMode: mode,
        captureBackend: backend,
        ...(noWindow ? { windowless: true } : {}),
        ...(touch ? { input } : {}),
        viewport,
        video: {
          file: basename(videoPath),
          width: encoded.width,
          height: encoded.height,
          fps: encodedFps,
          encodedFps,
          duration: Number(encoded.duration.toFixed(4)),
          frames: encoded.frames,
          ...(colorSpace === 'p3' ? { colorSpace: 'p3' } : {}),
          capture: rawCapture,
        },
        startedAt,
        ...(warnings.length > 0 ? { warnings } : {}),
        events,
      };
      const serializedTrack = serializeEventTrack(eventTrackData);
      const eventTrackPath = assertPathInsideDir(join(out, 'event-track.json'), out, 'event track');
      await writeFileAtomic(eventTrackPath, serializedTrack);

      const videoBytes = await readFile(videoPath);
      const videoSha256 = sha256(videoBytes);
      const eventTrackSha256 = sha256(serializedTrack);

      return {
        file: videoPath,
        take: videoPath,
        takeSha256: videoSha256,
        sha256: videoSha256,
        eventTrack: eventTrackPath,
        eventTrackSha256,
        eventTrackData,
        captureMode: mode,
        captureBackend: backend,
        ...(noWindow ? { windowless: true } : {}),
        viewport,
        width: encoded.width,
        height: encoded.height,
        requestedFps,
        fps: encodedFps,
        encodedFps,
        rawFps: rawCapture.rawFps,
        measuredFps: rawCapture.rawFps,
        capturedFrames: rawCapture.rawFrames,
        rawCapture,
        frames: encoded.frames,
        duration: encoded.duration,
        ...(recipe.duration !== undefined ? { requestedDuration: recipe.duration } : {}),
        ...(durationExceeded ? { durationExceeded: true } : {}),
        ...(rawCapture.truncated ? { truncated: true } : {}),
        codec: encoded.codec,
        audio: encoded.audio,
        ...(encoded.colorSpace ? { colorSpace: encoded.colorSpace } : {}),
        ...(encoded.colorPrimaries ? { colorPrimaries: encoded.colorPrimaries } : {}),
        ...(encoded.colorTransfer ? { colorTransfer: encoded.colorTransfer } : {}),
        ...(encoded.colorRange ? { colorRange: encoded.colorRange } : {}),
        startedAt,
        ...(warnings.length > 0 ? { warnings } : {}),
        source: {
          url,
          format,
          captureMode: mode,
          captureBackend: backend,
          ...(noWindow ? { windowless: true } : {}),
          colorSpace,
          deviceScaleFactor: viewport.deviceScaleFactor,
          ...(touch ? { input } : {}),
          kind: 'browser-take',
        },
      };
    } catch (error) {
      if (effectiveSignal?.aborted) {
        throw toAbortError(effectiveSignal);
      }
      throw error;
    } finally {
      if (effectiveSignal) {
        effectiveSignal.removeEventListener('abort', onCaptureAbort);
      }
      if (!drained && !runnerClosed && phase !== 'closed') {
        setPhase('draining');
      }
      if (screencastSession) {
        await screencastSession.stop({ stopCdp: false });
      }
      if (!effectiveSignal?.aborted) {
        await stopTabCapture();
      } else {
        await abortTabCapture();
      }
      await Promise.allSettled(pendingWrites);
      await cleanupActive();
      if (previousFrontmost) {
        const frontmostToRestore = previousFrontmost;
        previousFrontmost = null;
        await handBackFocus(frontmostToRestore, { browserClosed: true });
      }
      if (framesDir) {
        await rm(framesDir, { recursive: true, force: true });
      }
      setPhase(runnerClosed ? 'closed' : 'idle');
    }
  }

  async function close() {
    runnerClosed = true;
    await cleanupActive();
    if (phase === 'idle' || phase === 'closed') {
      setPhase('closed');
    }
  }

  return {
    capture,
    close,
    get phase() {
      return phase;
    },
    getPhase() {
      return phase;
    },
  };
}

export async function captureBrowserTake({ name, recipe, base, ...options } = {}) {
  const runner = await createBrowserTakeCapture(options);
  try {
    return await runner.capture(name, recipe, base);
  } finally {
    await runner.close();
  }
}
