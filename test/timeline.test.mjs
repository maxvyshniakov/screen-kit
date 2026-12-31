import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  TIMELINE_VERSION,
  CAMERA_EASINGS,
  COLOR_SPACES,
  DEFAULT_STEP_CAMERA_LEAD,
  DEFAULT_STEP_CAMERA_EASING,
  applyEasing,
  sampleCamera,
  cameraViewportRect,
  sampleCursor,
  projectViewportToStage,
  projectViewportToScreen,
  validateEventTrack,
  validateTimeline,
  assertValidTimeline,
  compileTimeline,
  cameraAffineMatrix,
  compileAudioCues,
} from '../src/timeline.mjs';
import { computeFrameScene, projectViewportToRender, sampleLensFocus } from '../src/timeline-scene.mjs';
import * as rootApi from '../src/index.mjs';

/** What `sampleCamera` adds to a camera that is neither tilted nor fading. */
const LEVEL = { pitch: 0, yaw: 0, fadeOpacity: 1 };

function makeFixtureEventTrack(overrides = {}) {
  return {
    version: 1,
    captureMode: 'quality',
    viewport: { width: 1440, height: 810, deviceScaleFactor: 2 },
    video: { file: 'take.mp4', width: 2880, height: 1620, fps: 60, duration: 5.2, frames: 312 },
    startedAt: '2026-11-22T00:00:00.000Z',
    events: [
      { t: 0.0, type: 'pointermove', x: 720, y: 405 },
      { t: 0.5, type: 'pointerdown', x: 400, y: 300, button: 'left' },
      { t: 0.58, type: 'pointerup', x: 400, y: 300, button: 'left' },
      { t: 1.2, type: 'wheel', x: 720, y: 405, deltaX: -180, deltaY: 0, phase: 'changed' },
      { t: 1.4, type: 'gesture', kind: 'scroll', x: 720, y: 405, deltaX: 300, deltaY: 0, duration: 0.35 },
      { t: 2.0, type: 'drag', from: [200, 300], to: [600, 420], duration: 0.6 },
      { t: 3.0, type: 'key', key: 'k', modifiers: ['Meta'], action: 'press' },
      { t: 3.5, type: 'step', index: 0, label: 'drag card' },
    ],
    ...overrides,
  };
}

test('root entry point re-exports timeline compiler and helpers', () => {
  assert.equal(rootApi.compileTimeline, compileTimeline);
  assert.equal(rootApi.validateTimeline, validateTimeline);
  assert.equal(rootApi.sampleCamera, sampleCamera);
  assert.equal(rootApi.compileAudioCues, compileAudioCues);
  assert.equal(rootApi.sampleLensFocus, sampleLensFocus);
  assert.equal(rootApi.projectViewportToScreen, projectViewportToScreen);
});

test('compileTimeline transforms Event Track v1 into a validated, deterministic timeline.json', () => {
  const eventTrack = makeFixtureEventTrack();
  const recipe = {
    stage: {
      width: 1920,
      height: 1080,
      padding: 135,
      background: {
        type: 'gradient',
        angle: 135,
        stops: [
          { color: '#0f172a', offset: 0 },
          { color: '#1e293b', offset: 1 },
        ],
      },
    },
    window: {
      frame: 'macos',
      title: 'Straylight Scenario Editor',
      borderRadius: 14,
      shadow: true,
    },
    camera: {
      outputWidth: 1920,
      outputHeight: 1080,
      keyframes: [
        { t: 0, x: 960, y: 540, zoom: 1, easing: 'linear' },
        { t: 1.0, viewportX: 400, viewportY: 300, zoom: 1.5, easing: 'easeInOut' },
        { t: 3.5, x: 960, y: 540, zoom: 1, easing: 'ease-out' },
      ],
    },
    overlays: {
      cursor: { enabled: true, style: 'macos' },
    },
    outputs: ['web-loop', 'youtube-master'],
  };

  const timelineA = compileTimeline({
    take: { video: 'takes/demo.mp4', eventTrack: 'takes/event-track.json' },
    eventTrack,
    recipe,
  });
  const timelineB = compileTimeline({
    take: { video: 'takes/demo.mp4', eventTrack: 'takes/event-track.json' },
    eventTrack,
    recipe,
  });

  // Deterministic byte-for-byte JSON output and lossless round-trip stability
  const jsonA = JSON.stringify(timelineA, null, 2);
  const jsonB = JSON.stringify(timelineB, null, 2);
  assert.equal(jsonA, jsonB);
  const roundTripped = JSON.parse(jsonA);
  assert.deepEqual(roundTripped, timelineA);
  assert.deepEqual(validateTimeline(roundTripped), { ok: true, errors: [] });

  assert.equal(timelineA.version, TIMELINE_VERSION);
  assert.deepEqual(timelineA.take, {
    video: 'takes/demo.mp4',
    eventTrack: 'takes/event-track.json',
    width: 2880,
    height: 1620,
    fps: 60,
    duration: 5.2,
    frames: 312,
    captureMode: 'quality',
    viewport: { width: 1440, height: 810, deviceScaleFactor: 2 },
  });

  // Window centered inside 1920x1080 stage: x = (1920-1440)/2 = 240, y = (1080-810)/2 = 135
  assert.deepEqual(timelineA.window, {
    frame: 'macos',
    title: 'Straylight Scenario Editor',
    x: 240,
    y: 135,
    width: 1440,
    height: 810,
    borderRadius: 14,
    shadow: true,
  });

  // Viewport target (400, 300) converted to stage (640, 435) and camelCase easing normalized
  assert.deepEqual(timelineA.camera.keyframes[1], {
    t: 1,
    x: 640,
    y: 435,
    zoom: 1.5,
    easing: 'ease-in-out',
  });

  // Overlays compiled from event track
  assert.equal(timelineA.overlays.cursor.enabled, true);
  assert.equal(timelineA.overlays.cursor.style, 'macos');
  assert.equal(timelineA.overlays.cursor.samples.length, 7);
  assert.deepEqual(timelineA.overlays.cursor.samples[0], {
    t: 0,
    x: 720,
    y: 405,
    pressed: false,
    visible: true,
  });
  assert.deepEqual(timelineA.overlays.cursor.samples[1], {
    t: 0.5,
    x: 400,
    y: 300,
    pressed: true,
    visible: true,
  });
  assert.deepEqual(timelineA.overlays.cursor.samples[5], {
    t: 2,
    x: 200,
    y: 300,
    pressed: true,
    visible: true,
  });
  assert.deepEqual(timelineA.overlays.cursor.samples[6], {
    t: 2.6,
    x: 600,
    y: 420,
    pressed: false,
    visible: true,
  });

  // Click ripple + drag start ripple
  assert.equal(timelineA.overlays.ripples.length, 2);
  assert.deepEqual(timelineA.overlays.ripples[0], {
    t: 0.5,
    x: 400,
    y: 300,
    button: 'left',
    duration: 0.45,
  });
  assert.deepEqual(timelineA.overlays.ripples[1], {
    t: 2,
    x: 200,
    y: 300,
    button: 'left',
    duration: 0.45,
  });

  // Wheel, scroll gesture, and drag gesture
  assert.equal(timelineA.overlays.gestures.length, 2);
  assert.deepEqual(timelineA.overlays.gestures[0], {
    t: 1.2,
    kind: 'wheel',
    x: 720,
    y: 405,
    deltaX: -180,
    deltaY: 0,
    duration: 0.25,
  });
  assert.equal(timelineA.overlays.gestures.length, 2);
  assert.deepEqual(timelineA.overlays.gestures[1], {
    t: 1.4,
    kind: 'scroll',
    x: 720,
    y: 405,
    deltaX: 300,
    deltaY: 0,
    duration: 0.35,
  });

  // Drag gesture HUD pill is opt-in (cursor motion and start ripple already show the drag)
  const timelineWithDragHud = compileTimeline({
    eventTrack: makeFixtureEventTrack(),
    video: 'take.mp4',
    recipe: { overlays: { gestures: { includeDrag: true } } },
  });
  assert.deepEqual(timelineWithDragHud.overlays.gestures[2], {
    t: 2,
    kind: 'drag',
    x: 200,
    y: 300,
    deltaX: 400,
    deltaY: 120,
    duration: 0.6,
  });

  // Keystroke pill formatting
  assert.deepEqual(timelineA.overlays.keystrokes, [
    { t: 3, label: '⌘K', keys: ['Meta', 'k'], duration: 1.2 },
  ]);

  // Increment 2 slots + steps + outputs
  assert.deepEqual(timelineA.overlays.captions, { enabled: false, tracks: [] });
  assert.deepEqual(timelineA.audio, { tracks: [] });
  assert.deepEqual(timelineA.steps, [{ t: 3.5, index: 0, label: 'drag card' }]);
  assert.deepEqual(
    timelineA.outputs.map((o) => o.id),
    ['web-loop', 'youtube-master']
  );
});

test('compileTimeline defaults produce a padded stage >= output and valid timeline without recipe options', () => {
  const timeline = compileTimeline({ eventTrack: makeFixtureEventTrack() });
  assert.equal(timeline.stage.width, 1440 + 240);
  assert.equal(timeline.stage.height, 810 + 240);
  assert.equal(timeline.camera.outputWidth, 1440);
  assert.equal(timeline.camera.outputHeight, 810);
  assert.equal(timeline.window.x, 120);
  assert.equal(timeline.window.y, 120);
  assert.equal(timeline.take.video, 'take.mp4');
  assert.equal(timeline.take.eventTrack, 'event-track.json');
  assert.deepEqual(validateTimeline(timeline), { ok: true, errors: [] });

  // At default zoom=1 centered on window, viewport (0, 0) maps to screen (0, 0)
  assert.deepEqual(projectViewportToScreen(0, 0, timeline, 0), { x: 0, y: 0 });
  assert.deepEqual(projectViewportToScreen(720, 405, timeline, 0), { x: 720, y: 405 });
  assert.deepEqual(projectViewportToScreen(1440, 810, timeline, 0), { x: 1440, y: 810 });
});

test('projectViewportToScreen and sampleCamera match exact geometry under zoom, pan, easing, and cuts', () => {
  const timeline = compileTimeline({
    eventTrack: makeFixtureEventTrack(),
    recipe: {
      stage: { width: 1920, height: 1080, padding: 135 },
      window: { frame: 'browser', width: 1440, height: 810 },
      camera: {
        outputWidth: 1920,
        outputHeight: 1080,
        keyframes: [
          { t: 0, x: 960, y: 540, zoom: 1, easing: 'linear' },
          { t: 2, x: 640, y: 435, zoom: 2, easing: 'linear' },
          { t: 3, x: 640, y: 435, zoom: 2, easing: 'hold' },
          { t: 3, x: 1200, y: 600, zoom: 2, easing: 'linear' },
          { t: 4, x: 960, y: 540, zoom: 1, easing: 'ease-in-out' },
        ],
      },
    },
  });

  // t = 0: zoom 1 at stage center (960, 540); window top-left is (240, 135)
  assert.deepEqual(projectViewportToStage(400, 300, timeline), { x: 640, y: 435 });
  assert.deepEqual(projectViewportToScreen(400, 300, timeline, 0), { x: 640, y: 435 });

  // t = 2: zoom 2 centered on stage (640, 435) -> viewport (400, 300) sits at exact screen center (960, 540)
  assert.deepEqual(projectViewportToScreen(400, 300, timeline, 2), { x: 960, y: 540 });
  // +100px right, +50px down in viewport -> +200px right, +100px down on screen at 2x zoom
  assert.deepEqual(projectViewportToScreen(500, 350, timeline, 2), { x: 1160, y: 640 });

  // t = 1: halfway between (960, 540, 1) and (640, 435, 2); position is linear, zoom is geometric (sqrt(1 * 2))
  const mid = sampleCamera(timeline.camera, 1);
  assert.deepEqual(mid, { x: 800, y: 487.5, zoom: Math.SQRT2, ...LEVEL });
  const projectedMid = projectViewportToScreen(400, 300, timeline, 1);
  assert.equal(projectedMid.x, (640 - 800) * Math.SQRT2 + 960);
  assert.equal(projectedMid.y, (435 - 487.5) * Math.SQRT2 + 540);

  // Instant cut at t = 3 is right-continuous
  assert.deepEqual(sampleCamera(timeline.camera, 2.999), { x: 640, y: 435, zoom: 2, ...LEVEL });
  assert.deepEqual(sampleCamera(timeline.camera, 3), { x: 1200, y: 600, zoom: 2, ...LEVEL });

  // Midpoint of ease-in-out at t = 3.5 has factor 0.5
  assert.equal(applyEasing('ease-in-out', 0.5), 0.5);
  assert.deepEqual(sampleCamera(timeline.camera, 3.5), { x: 1080, y: 570, zoom: Math.SQRT2, ...LEVEL });

  // Clamping before first and after last keyframe
  assert.deepEqual(sampleCamera(timeline.camera, -1), { x: 960, y: 540, zoom: 1, ...LEVEL });
  assert.deepEqual(sampleCamera(timeline.camera, 99), { x: 960, y: 540, zoom: 1, ...LEVEL });

  // Cursor interpolation helper (2.3 is midpoint of drag 2.0..2.6 from [200,300] to [600,420])
  const cursorMid = sampleCursor(timeline.overlays.cursor, 2.3);
  assert.ok(Math.abs(cursorMid.x - 400) < 1e-9);
  assert.ok(Math.abs(cursorMid.y - 360) < 1e-9);
  assert.equal(cursorMid.pressed, true);
  assert.equal(cursorMid.visible, true);
});

test('projectViewportToScreen handles scaled windows on stage under zoom and pan', () => {
  const timeline = compileTimeline({
    eventTrack: makeFixtureEventTrack(),
    recipe: {
      stage: { width: 1920, height: 1080, padding: 135 },
      window: { frame: 'device', x: 600, y: 337.5, width: 720, height: 405 },
      camera: {
        outputWidth: 1920,
        outputHeight: 1080,
        keyframes: [
          { t: 0, x: 960, y: 540, zoom: 1, easing: 'linear' },
          { t: 1, viewportX: 720, viewportY: 405, zoom: 2, easing: 'linear' },
        ],
      },
    },
  });

  // Viewport (0, 0) maps to window top-left (600, 337.5); viewport (1440, 810) to (1320, 742.5)
  assert.deepEqual(projectViewportToStage(0, 0, timeline), { x: 600, y: 337.5 });
  assert.deepEqual(projectViewportToStage(1440, 810, timeline), { x: 1320, y: 742.5 });

  // At t=1, camera is centered on viewport center (stage 960, 540) at zoom=2
  assert.deepEqual(projectViewportToScreen(720, 405, timeline, 1), { x: 960, y: 540 });
  // Viewport (0, 0) is -360 stage px in X, -202.5 stage px in Y -> at 2x zoom: -720, -405 from (960, 540)
  assert.deepEqual(projectViewportToScreen(0, 0, timeline, 1), { x: 240, y: 135 });
});

test('overlay switches, key up suppression, and invalid backgrounds behave as specified', () => {
  const eventTrack = makeFixtureEventTrack({
    events: [
      { t: 0.0, type: 'pointermove', x: 100, y: 100 },
      { t: 0.5, type: 'pointerdown', x: 100, y: 100, button: 'right' },
      { t: 1.0, type: 'key', key: 'p', modifiers: ['Meta', 'Shift'], action: 'down' },
      { t: 1.1, type: 'key', key: 'p', modifiers: ['Meta', 'Shift'], action: 'up' },
    ],
  });

  const timeline = compileTimeline({
    eventTrack,
    recipe: {
      overlays: {
        cursor: { enabled: false, style: 'ring' },
        ripples: { enabled: false },
        gestures: { enabled: false },
        keystrokes: { enabled: true, duration: 1.5 },
      },
    },
  });

  assert.equal(timeline.overlays.cursor.enabled, false);
  assert.equal(timeline.overlays.cursor.style, 'ring');
  // Samples stay recorded so toggling cursor.enabled in timeline.json works post-capture
  assert.equal(timeline.overlays.cursor.samples.length, 2);
  assert.equal(sampleCursor(timeline.overlays.cursor, 0.25), null);
  assert.deepEqual(timeline.overlays.ripples, []);
  assert.deepEqual(timeline.overlays.gestures, []);
  assert.deepEqual(timeline.overlays.keystrokes, [
    { t: 1, label: '⌘⇧P', keys: ['Meta', 'Shift', 'p'], duration: 1.5 },
  ]);

  // Invalid stage backgrounds are rejected
  assert.throws(
    () =>
      compileTimeline({
        eventTrack,
        recipe: { stage: { background: { type: 'gradient', stops: [{ color: '#000', offset: 0 }] } } },
      }),
    /at least 2 color stops/
  );
  assert.throws(
    () =>
      compileTimeline({
        eventTrack,
        recipe: { stage: { background: { type: 'image', src: '' } } },
      }),
    /background\.src/
  );
});

test('validateTimeline rejects camera keyframes that leave stage bounds', () => {
  const base = compileTimeline({
    eventTrack: makeFixtureEventTrack(),
    recipe: {
      stage: { width: 1920, height: 1080, padding: 135 },
      camera: { outputWidth: 1920, outputHeight: 1080 },
    },
  });

  // Case 1: Zoomed in 2x (visible 960x540 -> halfWidth 480) but panned too far left (x=400 -> left=-80)
  const pannedOut = structuredClone(base);
  pannedOut.camera.keyframes = [{ t: 0, x: 400, y: 540, zoom: 2, easing: 'linear' }];
  const res1 = validateTimeline(pannedOut);
  assert.equal(res1.ok, false);
  assert.ok(res1.errors.some((e) => /leaves stage/.test(e)));
  assert.throws(() => assertValidTimeline(pannedOut), /leaves stage/);

  // Case 2: Zoom < 1 on stage === output (visible 2400x1350 exceeds 1920x1080)
  const zoomedTooFarOut = structuredClone(base);
  zoomedTooFarOut.camera.keyframes = [{ t: 0, x: 960, y: 540, zoom: 0.8, easing: 'linear' }];
  const res2 = validateTimeline(zoomedTooFarOut);
  assert.equal(res2.ok, false);
  assert.ok(res2.errors.some((e) => /leaves stage/.test(e)));

  // Case 3: compileTimeline rejects out-of-bounds recipe keyframes immediately
  assert.throws(
    () =>
      compileTimeline({
        eventTrack: makeFixtureEventTrack(),
        recipe: {
          stage: { width: 1920, height: 1080, padding: 135 },
          camera: {
            outputWidth: 1920,
            outputHeight: 1080,
            keyframes: [
              { t: 0, x: 960, y: 540, zoom: 1 },
              { t: 1, x: 1600, y: 540, zoom: 2 }, // right = 1600 + 480 = 2080 > 1920
            ],
          },
        },
      }),
    /leaves stage/
  );

  // Case 4: Stage larger than output allows zooming slightly below 1 while staying strictly inside stage
  const wideStage = compileTimeline({
    eventTrack: makeFixtureEventTrack(),
    recipe: {
      stage: { width: 2000, height: 1125, padding: 100 },
      camera: {
        outputWidth: 1600,
        outputHeight: 900,
        keyframes: [
          { t: 0, x: 1000, y: 562.5, zoom: 0.8, easing: 'linear' }, // visible 2000x1125 -> exact stage fit
          { t: 1, x: 1000, y: 562.5, zoom: 1.0, easing: 'ease-in-out' },
        ],
      },
    },
  });
  const rect = cameraViewportRect(wideStage.camera, 0);
  assert.deepEqual(rect, { left: 0, top: 0, right: 2000, bottom: 1125, width: 2000, height: 1125 });
  assert.deepEqual(validateTimeline(wideStage), { ok: true, errors: [] });
});

test('validateTimeline rejects missing take references, invalid frames, bad timestamps, and malformed overlays', () => {
  assert.equal(validateTimeline(null).ok, false);
  assert.equal(validateTimeline({ version: 2 }).ok, false);

  const valid = compileTimeline({ eventTrack: makeFixtureEventTrack() });

  // Missing take video / eventTrack references
  const missingTake = structuredClone(valid);
  missingTake.take.video = '';
  missingTake.take.eventTrack = null;
  const takeRes = validateTimeline(missingTake);
  assert.equal(takeRes.ok, false);
  assert.ok(takeRes.errors.some((e) => /take\.video/.test(e)));
  assert.ok(takeRes.errors.some((e) => /take\.eventTrack/.test(e)));

  // Invalid window frame and window exceeding stage
  const badWindow = structuredClone(valid);
  badWindow.window.frame = 'windows95';
  badWindow.window.x = 500;
  const winRes = validateTimeline(badWindow);
  assert.equal(winRes.ok, false);
  assert.ok(winRes.errors.some((e) => /window\.frame/.test(e)));
  assert.ok(winRes.errors.some((e) => /exceeds stage/.test(e)));

  // Stage smaller than output frame
  const tinyStage = structuredClone(valid);
  tinyStage.stage.width = 1000;
  const stageRes = validateTimeline(tinyStage);
  assert.equal(stageRes.ok, false);
  assert.ok(stageRes.errors.some((e) => /larger than or equal to camera output/.test(e)));

  // Non-monotonic camera keyframes and overlay timestamps
  const badTimestamps = structuredClone(valid);
  badTimestamps.camera.keyframes = [
    { t: 1, x: 840, y: 525, zoom: 1, easing: 'linear' },
    { t: 0.5, x: 840, y: 525, zoom: 1, easing: 'linear' },
  ];
  badTimestamps.overlays.cursor.samples[1].t = 0.2;
  badTimestamps.overlays.cursor.samples[2].t = 0.1;
  badTimestamps.overlays.ripples[1].t = 0.1;
  badTimestamps.overlays.gestures[1].kind = 'teleport';
  badTimestamps.overlays.keystrokes[0].keys = [];
  const tsRes = validateTimeline(badTimestamps);
  assert.equal(tsRes.ok, false);
  assert.ok(tsRes.errors.some((e) => /camera\.keyframes\[1\]\.t/.test(e)));
  assert.ok(tsRes.errors.some((e) => /cursor\.samples\[2\]\.t/.test(e)));
  assert.ok(tsRes.errors.some((e) => /ripples\[1\]\.t/.test(e)));
  assert.ok(tsRes.errors.some((e) => /gestures\[1\]\.kind/.test(e)));
  assert.ok(tsRes.errors.some((e) => /keystrokes\[0\]\.keys/.test(e)));
});

test('validateEventTrack and compileTimeline reject malformed event tracks', () => {
  assert.equal(validateEventTrack(null).ok, false);
  assert.equal(validateEventTrack({ version: 99, events: [] }).ok, false);

  const outOfOrder = makeFixtureEventTrack({
    events: [
      { t: 1.0, type: 'pointermove', x: 10, y: 10 },
      { t: 0.5, type: 'pointermove', x: 20, y: 20 },
    ],
  });
  assert.equal(validateEventTrack(outOfOrder).ok, false);
  assert.throws(() => compileTimeline({ eventTrack: outOfOrder }), /monotonically non-decreasing/);

  const badDrag = makeFixtureEventTrack({
    events: [{ t: 0.2, type: 'drag', from: [10], to: [20, 30], duration: -1 }],
  });
  const dragCheck = validateEventTrack(badDrag);
  assert.equal(dragCheck.ok, false);
  assert.ok(dragCheck.errors.some((e) => /\.from/.test(e)));
  assert.ok(dragCheck.errors.some((e) => /\.duration/.test(e)));

  const missingVideoRef = makeFixtureEventTrack({
    video: { width: 2880, height: 1620, fps: 60, duration: 5.2, frames: 312 },
  });
  assert.throws(() => compileTimeline({ eventTrack: missingVideoRef }), /take\.video/);
});

test('post-capture edits to timeline.json remain valid and update projections without recompiling', () => {
  const timeline = compileTimeline({
    eventTrack: makeFixtureEventTrack(),
    recipe: {
      stage: { width: 1920, height: 1080, padding: 135 },
      camera: { outputWidth: 1920, outputHeight: 1080 },
    },
  });

  // Post-capture edit: change window chrome, cursor style, background, and zoom in
  const edited = structuredClone(timeline);
  edited.window.frame = 'macos';
  edited.window.title = 'Edited Title';
  edited.overlays.cursor.style = 'dot';
  edited.stage.background = { type: 'image', src: 'wallpapers/studio.png', fit: 'cover' };
  edited.camera.keyframes.push({ t: 0.5, x: 640, y: 435, zoom: 2, easing: 'smoothstep' });

  assert.deepEqual(validateTimeline(edited), { ok: true, errors: [] });
  // Click at (400, 300) at t=0.5 now projects to exact screen center (960, 540)
  const click = edited.overlays.ripples[0];
  assert.deepEqual(projectViewportToScreen(click.x, click.y, edited, click.t), { x: 960, y: 540 });
});

test('unified Event Track v1 schema supports stationary/mayBegin wheel phases, 0-duration gestures, optional step labels, and drag pressed state tracking', () => {
  const track = makeFixtureEventTrack({
    video: {
      file: 'take.mp4',
      width: 2880,
      height: 1620,
      fps: 60,
      encodedFps: 60,
      duration: 4.0,
      frames: 240,
      capture: {
        rawFrames: 240,
        firstFrameAt: 0,
        lastFrameAt: 3.9833,
        elapsedDuration: 4.0,
        rawFps: 60,
        maxGapMs: 18.2,
        gapsOver2Frames: 0,
        truncated: false,
      },
    },
    events: [
      { t: 0.0, type: 'pointermove', x: 100, y: 100 },
      { t: 0.2, type: 'wheel', x: 100, y: 100, deltaX: 0, deltaY: 0, phase: 'mayBegin', duration: 0 },
      { t: 0.3, type: 'wheel', x: 100, y: 100, deltaX: 0, deltaY: -40, phase: 'stationary' },
      { t: 0.5, type: 'gesture', kind: 'scroll', x: 100, y: 100, deltaX: 120, deltaY: 0, duration: 0 },
      // Drag WITHOUT explicit pointerdown/pointerup, WITH interior pointermove events
      { t: 1.0, type: 'drag', from: [100, 100], to: [300, 200], duration: 0.6 },
      { t: 1.2, type: 'pointermove', x: 180, y: 140 },
      { t: 1.4, type: 'pointermove', x: 250, y: 175 },
      // After drag ends at 1.6, pointermove at 2.0 must have pressed: false
      { t: 2.0, type: 'pointermove', x: 320, y: 210 },
      { t: 2.5, type: 'step', index: 0 },
      { t: 2.8, type: 'step', index: 1, label: '' },
    ],
  });

  assert.deepEqual(validateEventTrack(track), { ok: true, errors: [] });
  const compiled = compileTimeline({ eventTrack: track });
  assert.deepEqual(validateTimeline(compiled), { ok: true, errors: [] });

  // Interior pointermove samples during drag (1.2, 1.4) keep pressed: true; release at 1.6 and move at 2.0 have pressed: false
  const samples = compiled.overlays.cursor.samples;
  assert.equal(samples.find((s) => s.t === 1.0)?.pressed, true);
  assert.equal(samples.find((s) => s.t === 1.2)?.pressed, true);
  assert.equal(samples.find((s) => s.t === 1.4)?.pressed, true);
  assert.equal(samples.find((s) => s.t === 1.6)?.pressed, false);
  assert.deepEqual(
    { x: samples.find((s) => s.t === 1.6)?.x, y: samples.find((s) => s.t === 1.6)?.y },
    { x: 300, y: 200 }
  );
  assert.equal(samples.find((s) => s.t === 2.0)?.pressed, false);

  // Missing and empty step labels normalize to non-empty fallback step-<index>
  assert.deepEqual(compiled.steps, [
    { t: 2.5, index: 0, label: 'step-0' },
    { t: 2.8, index: 1, label: 'step-1' },
  ]);
});

test('compileTimeline suppresses unmodified typing keys unless includeTyping is true, keeps shortcuts/special keys, and emits modified-click HUD pills', () => {
  const track = makeFixtureEventTrack({
    events: [
      { t: 0.1, type: 'pointerdown', x: 300, y: 200, button: 'left' }, // plain click -> no pill
      { t: 0.2, type: 'pointerup', x: 300, y: 200, button: 'left' },
      { t: 0.4, type: 'pointerdown', x: 320, y: 240, button: 'left', modifiers: ['Shift'] },
      { t: 0.5, type: 'pointerup', x: 320, y: 240, button: 'left' },
      { t: 0.7, type: 'pointerdown', x: 320, y: 280, button: 'left', modifiers: ['Meta'] },
      { t: 0.8, type: 'pointerup', x: 320, y: 280, button: 'left' },
      { t: 1.0, type: 'key', key: 'f', modifiers: ['Meta'], action: 'press' },
      { t: 1.2, type: 'key', key: 'o', modifiers: [], action: 'press' },
      { t: 1.3, type: 'key', key: 'a', modifiers: [], action: 'press' },
      { t: 1.4, type: 'key', key: 'k', modifiers: [], action: 'press' },
      { t: 1.6, type: 'key', key: ' ', modifiers: [], action: 'press' },
      { t: 1.8, type: 'key', key: 'ArrowDown', modifiers: [], action: 'press' },
      { t: 2.0, type: 'key', key: 'Tab', modifiers: [], action: 'press' },
      { t: 2.2, type: 'key', key: 'Backspace', modifiers: [], action: 'press' },
      { t: 2.4, type: 'key', key: 'Enter', modifiers: [], action: 'press' },
      { t: 2.6, type: 'key', key: 'Escape', modifiers: [], action: 'press' },
      { t: 2.8, type: 'key', key: 'l', modifiers: ['Shift', 'Meta'], action: 'press' },
    ],
  });

  const defaultTimeline = compileTimeline({ eventTrack: track });
  assert.deepEqual(validateTimeline(defaultTimeline), { ok: true, errors: [] });
  assert.deepEqual(
    defaultTimeline.overlays.keystrokes.map((k) => k.label),
    ['⇧ Click', '⌘ Click', '⌘F', 'Space', '↓', '⇥', '⌫', '↩', 'Esc', '⇧⌘L'],
  );

  const withTyping = compileTimeline({
    eventTrack: track,
    recipe: { overlays: { keystrokes: { enabled: true, includeTyping: true } } },
  });
  assert.deepEqual(validateTimeline(withTyping), { ok: true, errors: [] });
  assert.deepEqual(
    withTyping.overlays.keystrokes.map((k) => k.label),
    ['⇧ Click', '⌘ Click', '⌘F', 'O', 'A', 'K', 'Space', '↓', '⇥', '⌫', '↩', 'Esc', '⇧⌘L'],
  );
});

test('compileTimeline supports declarative camera target (pointer, window, [vx, vy]) and clampToWindow to prevent dark stage margins', () => {
  const track = makeFixtureEventTrack({
    viewport: { width: 1440, height: 810, deviceScaleFactor: 2 },
    events: [
      { t: 0.0, type: 'pointermove', x: 720, y: 405 },
      { t: 1.0, type: 'pointermove', x: 40, y: 30 }, // near top-left corner of viewport!
      { t: 2.0, type: 'pointermove', x: 1410, y: 790 }, // near bottom-right corner of viewport!
    ],
  });

  // Stage 1920x1080, window 1440x810 at [240..1680, 135..945], camera output 1680x945
  const timeline = compileTimeline({
    eventTrack: track,
    recipe: {
      stage: { width: 1920, height: 1080, padding: 135 },
      window: { frame: 'browser', width: 1440, height: 810 },
      camera: {
        outputWidth: 1680,
        outputHeight: 945,
        keyframes: [
          { t: 0, target: 'window', zoom: 1.0, easing: 'linear' },
          // At zoom=2.0, visible rect is 840x472.5 (smaller than 1440x810 window); pointer at [40, 30] clamps flush to window top-left [240, 135]
          { t: 1.0, target: 'pointer', zoom: 2.0, easing: 'ease-in-out' },
          // Explicit viewport tuple near bottom-right corner clamps flush to window bottom-right [1680, 945]
          { t: 2.0, target: [1420, 800], zoom: 2.0, easing: 'ease-in-out' },
          // Opting out with clampToWindow: false allows revealing stage margin while still staying inside stage [0..1920, 0..1080]
          { t: 3.0, target: [40, 30], zoom: 2.0, clampToWindow: false, easing: 'ease-out' },
          { t: 4.0, target: 'window', zoom: 1.0, easing: 'ease-in-out' },
        ],
      },
    },
  });

  assert.deepEqual(validateTimeline(timeline), { ok: true, errors: [] });

  // t=0: centered on window (960, 540)
  assert.deepEqual(sampleCamera(timeline.camera, 0), { x: 960, y: 540, zoom: 1, ...LEVEL });

  // t=1.0: clamped to window top-left [240..1080, 135..607.5] -> zero dark stage margin!
  const rectAt1 = cameraViewportRect(timeline.camera, 1.0);
  assert.equal(rectAt1.left, timeline.window.x);
  assert.equal(rectAt1.top, timeline.window.y);
  assert.ok(rectAt1.right <= timeline.window.x + timeline.window.width);
  assert.ok(rectAt1.bottom <= timeline.window.y + timeline.window.height);

  // t=2.0: clamped to window bottom-right [840..1680, 472.5..945] -> zero dark stage margin!
  const rectAt2 = cameraViewportRect(timeline.camera, 2.0);
  assert.equal(rectAt2.right, timeline.window.x + timeline.window.width);
  assert.equal(rectAt2.bottom, timeline.window.y + timeline.window.height);
  assert.ok(rectAt2.left >= timeline.window.x);
  assert.ok(rectAt2.top >= timeline.window.y);

  // Interpolated midpoint t=1.5 ALSO stays strictly inside window bounds!
  const rectAt15 = cameraViewportRect(timeline.camera, 1.5);
  assert.ok(rectAt15.left >= timeline.window.x - 1e-6);
  assert.ok(rectAt15.top >= timeline.window.y - 1e-6);
  assert.ok(rectAt15.right <= timeline.window.x + timeline.window.width + 1e-6);
  assert.ok(rectAt15.bottom <= timeline.window.y + timeline.window.height + 1e-6);

  // t=3.0 (clampToWindow: false): reveals left/top stage margin (< window.x/y) while staying >= 0 inside stage
  const rectAt3 = cameraViewportRect(timeline.camera, 3.0);
  assert.equal(rectAt3.left, 0);
  assert.equal(rectAt3.top, 0);
  assert.ok(rectAt3.left < timeline.window.x);

  // Invalid target fails cleanly
  assert.throws(
    () =>
      compileTimeline({
        eventTrack: track,
        recipe: { camera: { keyframes: [{ t: 0, target: 'mars', zoom: 1.5 }] } },
      }),
    /Invalid camera keyframe target/,
  );
});

test('compileTimeline compiles per-step camera hints (wide, target target/pointer/window/[vx,vy], lead, hold, clampToWindow) and preserves explicit keyframe precedence', () => {
  const track = makeFixtureEventTrack({
    viewport: { width: 1440, height: 810, deviceScaleFactor: 2 },
    video: { file: 'take.mp4', width: 2880, height: 1620, fps: 60, duration: 4.5, frames: 270 },
    events: [
      { t: 0.0, type: 'pointermove', x: 720, y: 405 },
      // Step 0 at t=0.8: target near top-left corner [30, 20], zoom 2.0 -> clamped flush to window top-left!
      {
        t: 0.8,
        type: 'step',
        index: 0,
        label: 'Open Gallery',
        target: [30, 20],
        camera: { zoom: 2.0, target: 'target', lead: 0.2, hold: 0.4, easing: 'ease-in-out' },
      },
      { t: 1.0, type: 'pointerdown', x: 30, y: 20, button: 'left' },
      { t: 1.07, type: 'pointerup', x: 30, y: 20, button: 'left' },
      // Step 1 at t=2.2: focus on pointer at bottom-right corner [1420, 795], zoom 1.75
      { t: 2.2, type: 'pointermove', x: 1420, y: 795 },
      {
        t: 2.2,
        type: 'step',
        index: 1,
        label: 'Filter Corner',
        camera: { zoom: 1.75, target: 'pointer', lead: 0.15, hold: 0.35 },
      },
      // Step 2 at t=2.45 (tight gap 0.25s < hold 0.35 + lead 0.15): explicit [vx, vy] focus
      {
        t: 2.45,
        type: 'step',
        index: 2,
        label: 'Center Detail',
        camera: { zoom: 1.5, target: [720, 405], lead: 0.15, hold: 0.4 },
      },
      // Step 3 at t=3.6: reset wide
      {
        t: 3.6,
        type: 'step',
        index: 3,
        label: 'Overview',
        camera: 'wide',
      },
    ],
  });

  assert.deepEqual(validateEventTrack(track), { ok: true, errors: [] });

  const timeline = compileTimeline({
    eventTrack: track,
    recipe: {
      presentation: {
        stage: { width: 1920, height: 1080, padding: 135 },
        window: { frame: 'macos', title: 'Gallery Demo', width: 1440, height: 810 },
        camera: { outputWidth: 1680, outputHeight: 945 },
      },
    },
  });

  assert.deepEqual(validateTimeline(timeline), { ok: true, errors: [] });
  assert.equal(timeline.window.frame, 'macos');
  assert.equal(timeline.window.title, 'Gallery Demo');

  // At t=0 and t=0.6 (0.8 - lead 0.2), camera holds wide (960, 540, zoom 1)
  assert.deepEqual(sampleCamera(timeline.camera, 0), { x: 960, y: 540, zoom: 1, ...LEVEL });
  assert.deepEqual(sampleCamera(timeline.camera, 0.6), { x: 960, y: 540, zoom: 1, ...LEVEL });

  // At t=0.8 (Step 0) and through hold t=1.2, camera is at zoom 2.0 clamped flush to window top-left [240, 135]
  const atStep0 = sampleCamera(timeline.camera, 0.8);
  assert.equal(atStep0.zoom, 2);
  const rect0 = cameraViewportRect(timeline.camera, atStep0);
  assert.equal(rect0.left, timeline.window.x);
  assert.equal(rect0.top, timeline.window.y);
  assert.deepEqual(sampleCamera(timeline.camera, 1.2), atStep0);

  // At t=2.2 (Step 1), camera is at zoom 1.75 clamped flush to window bottom-right [1680, 945]
  const atStep1 = sampleCamera(timeline.camera, 2.2);
  assert.equal(atStep1.zoom, 1.75);
  const rect1 = cameraViewportRect(timeline.camera, atStep1);
  assert.ok(Math.abs(rect1.right - (timeline.window.x + timeline.window.width)) < 1e-6);
  assert.ok(Math.abs(rect1.bottom - (timeline.window.y + timeline.window.height)) < 1e-6);

  // At t=2.45 (Step 2, tight interval), camera cleanly reaches zoom 1.5 centered at stage (960, 540)
  assert.deepEqual(sampleCamera(timeline.camera, 2.45), { x: 960, y: 540, zoom: 1.5, ...LEVEL });

  // At t=3.6 (Step 3 'wide'), camera returns to zoom 1.0 centered on window
  assert.deepEqual(sampleCamera(timeline.camera, 3.6), { x: 960, y: 540, zoom: 1, ...LEVEL });

  // Explicit recipe.camera.keyframes overrides step camera hints (100% backwards compatible)
  const explicitOverride = compileTimeline({
    eventTrack: track,
    recipe: {
      stage: { width: 1920, height: 1080, padding: 135 },
      camera: {
        outputWidth: 1680,
        outputHeight: 945,
        keyframes: [
          { t: 0, x: 960, y: 540, zoom: 1, easing: 'linear' },
          { t: 2.0, x: 960, y: 540, zoom: 1.25, easing: 'ease-out' },
        ],
      },
    },
  });
  assert.equal(explicitOverride.camera.keyframes.length, 2);
  assert.ok(Math.abs(sampleCamera(explicitOverride.camera, 0.8).zoom - 1.25 ** 0.784) < 1e-6);
  assert.notEqual(sampleCamera(explicitOverride.camera, 0.8).zoom, 2);

  // Opt-out via fromSteps: false keeps static wide camera
  const disabledFromSteps = compileTimeline({
    eventTrack: track,
    recipe: {
      stage: { width: 1920, height: 1080, padding: 135 },
      camera: { outputWidth: 1680, outputHeight: 945, fromSteps: false },
    },
  });
  assert.equal(disabledFromSteps.camera.keyframes.length, 1);
  assert.equal(disabledFromSteps.camera.keyframes[0].zoom, 1);

  // Malformed step camera hint is rejected by validateEventTrack
  const invalidTrack = makeFixtureEventTrack({
    events: [{ t: 0.5, type: 'step', index: 0, label: 'bad', camera: { zoom: -1, target: 'mars', focus: 'window' } }],
  });
  const check = validateEventTrack(invalidTrack);
  assert.equal(check.ok, false);
  assert.ok(check.errors.some((e) => /\.zoom/.test(e)));
  assert.ok(check.errors.some((e) => /\.target must be/.test(e)));
  assert.ok(check.errors.some((e) => /\.focus is not supported; use .*\.target/.test(e)));
});

test('sine-in-out easing, smooth 1.3s / sine-in-out default step camera glides (with quint-in-out still supported), and optional colorSpace validation', () => {
  assert.ok(CAMERA_EASINGS.includes('sine-in-out'));
  assert.ok(CAMERA_EASINGS.includes('quint-in-out'));
  assert.equal(DEFAULT_STEP_CAMERA_LEAD, 1.3);
  assert.equal(DEFAULT_STEP_CAMERA_EASING, 'sine-in-out');
  assert.deepEqual(COLOR_SPACES, ['srgb', 'p3']);

  // Verify exact sine-in-out curve -(cos(pi * u) - 1) / 2 and gentler mid-curve slope vs quint-in-out
  assert.equal(applyEasing('sine-in-out', 0), 0);
  assert.equal(Object.is(applyEasing('sine-in-out', 0), -0), false);
  assert.ok(Math.abs(applyEasing('sine-in-out', 0.25) - (-(Math.cos(Math.PI * 0.25) - 1) / 2)) < 1e-12);
  assert.ok(Math.abs(applyEasing('sine-in-out', 0.5) - 0.5) < 1e-12);
  assert.equal(applyEasing('sine-in-out', 1), 1);
  // At u=0.25, sine-in-out (~0.1464) has already smoothly begun moving instead of lingering near 0 (~0.0156) like quintic
  assert.ok(applyEasing('sine-in-out', 0.25) > applyEasing('quint-in-out', 0.25) * 5);

  const stepTrack = makeFixtureEventTrack({
    video: { file: 'take.mp4', width: 2880, height: 1620, fps: 60, duration: 5.0, frames: 300, colorSpace: 'p3' },
    events: [
      { t: 0.0, type: 'pointermove', x: 720, y: 405 },
      { t: 2.0, type: 'step', index: 0, label: 'Zoom in', target: [500, 350], camera: { zoom: 1.6, target: 'target' } },
      { t: 4.2, type: 'step', index: 1, label: 'Back wide', camera: 'wide' },
    ],
  });

  const compiled = compileTimeline({
    eventTrack: stepTrack,
    recipe: {
      outputs: [
        { preset: 'web-loop', colorSpace: 'p3' },
        { preset: 'youtube-master', colorSpace: 'srgb' },
      ],
    },
  });
  assert.deepEqual(validateTimeline(compiled), { ok: true, errors: [] });
  assert.equal(compiled.take.colorSpace, 'p3');
  assert.equal(compiled.outputs[0].colorSpace, 'p3');
  assert.equal(compiled.outputs[1].colorSpace, 'srgb');

  // Default step camera lead = 1.3s (depart at 2.0 - 1.3 = 0.7s) and default easing = 'sine-in-out'
  const arriveZoom = compiled.camera.keyframes.find((kf) => kf.t === 2);
  const departZoom = compiled.camera.keyframes.find((kf) => kf.t === 0.7);
  const arriveWide = compiled.camera.keyframes.find((kf) => kf.t === 4.2);
  assert.ok(departZoom, 'expected 1.3s lead departure keyframe at t=0.7');
  assert.equal(arriveZoom?.easing, 'sine-in-out');
  assert.equal(arriveWide?.easing, 'sine-in-out');

  // Explicit quint-in-out recipe step still compiles cleanly
  const explicitQuint = compileTimeline({
    eventTrack: makeFixtureEventTrack({
      events: [
        { t: 1.5, type: 'step', index: 0, label: 'Quint zoom', target: [720, 405], camera: { zoom: 1.5, easing: 'quint-in-out', lead: 0.85 } },
      ],
    }),
  });
  assert.equal(explicitQuint.camera.keyframes.at(-1).easing, 'quint-in-out');

  // Invalid colorSpace values are rejected on eventTrack, timeline.take, and timeline.outputs
  assert.equal(validateEventTrack(makeFixtureEventTrack({ video: { ...stepTrack.video, colorSpace: 'rec2100' } })).ok, false);
  const badTakeCs = structuredClone(compiled);
  badTakeCs.take.colorSpace = 'adobe-rgb';
  assert.equal(validateTimeline(badTakeCs).ok, false);
  const badOutCs = structuredClone(compiled);
  badOutCs.outputs[0].colorSpace = 'bt601';
  assert.equal(validateTimeline(badOutCs).ok, false);
});

test('macos-inset window frame compiles with overlay trafficLights and zero extra top bar', () => {
  const track = makeFixtureEventTrack();
  const compiled = compileTimeline({
    eventTrack: track,
    recipe: {
      window: { frame: 'macos-inset', trafficLights: { x: 14, y: 15 } },
    },
  });
  assert.deepEqual(validateTimeline(compiled), { ok: true, errors: [] });
  assert.equal(compiled.window.frame, 'macos-inset');
  assert.equal(compiled.window.borderRadius, 20);
  assert.deepEqual(compiled.window.trafficLights, { x: 14, y: 15 });

  const noLights = compileTimeline({
    eventTrack: track,
    recipe: {
      window: { frame: 'macos-inset', trafficLights: false },
    },
  });
  assert.deepEqual(validateTimeline(noLights), { ok: true, errors: [] });
  assert.equal(noLights.window.trafficLights, false);

  const badLights = structuredClone(compiled);
  badLights.window.trafficLights = { x: -4, y: 14 };
  assert.equal(validateTimeline(badLights).ok, false);
});

test('validateTimeline validates optional narrationSegments metadata on master audio tracks', () => {
  const valid = compileTimeline({ eventTrack: makeFixtureEventTrack() });

  const withValidMaster = structuredClone(valid);
  withValidMaster.audio.tracks = [
    {
      id: 'audio-mix',
      kind: 'master',
      src: 'master.wav',
      start: 0,
      volume: 1,
      narrationSegments: [
        { id: 'narration-en-000', language: 'en', stepIndex: 0, start: 0.12, end: 1.5, duration: 1.38 },
      ],
    },
  ];
  assert.deepEqual(validateTimeline(withValidMaster), { ok: true, errors: [] });

  const invalidCases = [
    'corrupted',
    [null],
    [{ start: -1, end: 1 }],
    [{ start: 2, end: 1 }],
    [{ start: 0, duration: -0.5 }],
    [{ start: 0 }],
    [{ start: 0, end: 1, stepIndex: -1 }],
    [{ start: 0, end: 1, stepIndex: 0.5 }],
    [{ start: 0, end: 1, id: '   ' }],
    [{ start: 0, end: 1, language: '' }],
  ];

  for (const narrationSegments of invalidCases) {
    const broken = structuredClone(withValidMaster);
    broken.audio.tracks[0].narrationSegments = narrationSegments;
    const res = validateTimeline(broken);
    assert.equal(res.ok, false, `expected invalid narrationSegments to fail: ${JSON.stringify(narrationSegments)}`);
    assert.ok(res.errors.some((e) => /narrationSegments/.test(e)));
  }
});

/** A 1440x810 take centred on a 4000x3000 solid stage: room for a tilted camera on every side. */
function makeCinematicTimeline(camera = {}, recipe = {}) {
  return compileTimeline({
    eventTrack: makeFixtureEventTrack(),
    recipe: {
      stage: { width: 4000, height: 3000, background: { type: 'solid', color: '#0f172a' } },
      camera: { outputWidth: 1600, outputHeight: 900, ...camera },
      ...recipe,
    },
  });
}

const closeTo = (actual, expected, message, tolerance = 1e-6) =>
  assert.ok(Math.abs(actual - expected) < tolerance, `${message}: expected ${expected}, got ${actual}`);

test('zoom interpolates geometrically: equal times multiply the zoom by equal factors', () => {
  const camera = {
    outputWidth: 1600,
    outputHeight: 900,
    keyframes: [
      { t: 0, x: 0, y: 0, zoom: 0.5, easing: 'linear' },
      { t: 3, x: 0, y: 0, zoom: 4, easing: 'linear' },
    ],
  };
  closeTo(sampleCamera(camera, 1).zoom, 1, 'one third');
  closeTo(sampleCamera(camera, 2).zoom, 2, 'two thirds');
});

test('a tilted camera projects points through yaw then pitch, identically for screen and render space', () => {
  // 90 degrees of yaw sends stage +x to screen +y, foreshortened by cos(60) = 0.5, and stage +y to screen -x.
  const [a, b, c, d] = cameraAffineMatrix({ zoom: 2, pitch: 60, yaw: 90 });
  [[a, 0], [b, 1], [c, -2], [d, 0]].forEach(([actual, expected], i) => closeTo(actual, expected, `matrix[${i}]`));
  assert.deepEqual(cameraAffineMatrix({ zoom: 2 }), [2, 0, 0, 2]);

  const timeline = makeCinematicTimeline({ keyframes: [{ t: 0, x: 2000, y: 1500, zoom: 2, pitch: 60, yaw: 90 }] });
  // The viewport centre (720, 405) is the camera centre; 100 px to its right lands 100 px below the frame centre.
  const screen = projectViewportToScreen(820, 405, timeline, 0);
  closeTo(screen.x, 800, 'screen x');
  closeTo(screen.y, 550, 'screen y');

  // At twice the output size the CSS matrix, the projected cursor and the screen point agree.
  const scene = computeFrameScene(timeline, { frame: 0, width: 3200, height: 1800 });
  const css = /^matrix\((.+)\)$/.exec(scene.camera.cssTransform)[1].split(',').map(Number);
  const stagePoint = projectViewportToStage(820, 405, timeline);
  const render = projectViewportToRender(820, 405, timeline, 0, 3200, 1800);
  closeTo(css[0] * stagePoint.x + css[2] * stagePoint.y + css[4], render.x, 'css x', 0.01);
  closeTo(css[1] * stagePoint.x + css[3] * stagePoint.y + css[5], render.y, 'css y', 0.01);
  closeTo(render.x, screen.x * 2, 'render x');
  closeTo(render.y, screen.y * 2, 'render y');

  // A level camera keeps the translate/scale form.
  const level = computeFrameScene(makeCinematicTimeline(), { frame: 0 });
  assert.equal(level.camera.cssTransform, 'translate(-1200px, -1050px) scale(1)');
});

test('camera bounds check all four corners of a tilted frame', () => {
  // Level, a 1600x900 frame at (900, 600) shows [100..1700, 150..1050]. Pitched 60 degrees it sees twice as far up
  // and down (y from -300); turned 45 degrees its corners reach 884 px to each side (x from 16, y from -284).
  const at = (extra, y = 600) =>
    makeCinematicTimeline({ keyframes: [{ t: 0, x: 900, y, zoom: 1, ...extra }] });
  assert.doesNotThrow(() => at({}));
  assert.throws(() => at({ pitch: 60 }), /leaves stage/);
  assert.throws(() => at({ yaw: 45 }), /leaves stage/);
  assert.doesNotThrow(() => at({ pitch: 60 }, 900));
  assert.doesNotThrow(() => at({ yaw: 45 }, 900));

  // The rectangle is the box around the corners, so each edge of it is touched by one.
  const rect = cameraViewportRect(at({ yaw: 45 }, 900).camera, 0);
  closeTo(rect.left, 900 - 1250 / Math.SQRT2, 'left corner');
  closeTo(rect.bottom, 900 + 1250 / Math.SQRT2, 'bottom corner');

  // Between two frames that fit, the turn itself can leave the stage.
  assert.throws(
    () =>
      makeCinematicTimeline({
        keyframes: [
          { t: 0, x: 810, y: 1500, zoom: 1 },
          { t: 1, x: 810, y: 1500, zoom: 1, yaw: 180, easing: 'linear' },
        ],
      }),
    /segment 0->1 .*leaves stage/
  );
});

test('tilt needs a solid ground and landscape outputs, and stays within its angle limits', () => {
  const tilted = { keyframes: [{ t: 0, x: 2000, y: 1500, zoom: 1, pitch: 45 }] };
  const valid = makeCinematicTimeline(tilted);
  const issuesAfter = (edit) => {
    const copy = structuredClone(valid);
    edit(copy);
    return validateTimeline(copy).issues.map((issue) => issue.message);
  };
  assert.deepEqual(issuesAfter(() => {}), []);
  assert.match(
    issuesAfter((t) => { t.stage.background = { type: 'image', src: 'a.png' }; }).join(),
    /need timeline\.stage\.background\.type "solid"/
  );
  assert.match(
    issuesAfter((t) => { t.outputs.push({ id: 'tall', format: 'mp4', width: 1080, height: 1920, fps: 60 }); }).join(),
    /not supported on portrait outputs \(tall/
  );
  assert.match(
    issuesAfter((t) => { t.camera.verticalKeyframes = [{ t: 0, x: 2000, y: 1500, zoom: 1, easing: 'linear' }]; }).join(),
    /verticalKeyframes/
  );
  assert.match(issuesAfter((t) => { t.camera.keyframes[0].pitch = 81; }).join(), /pitch must be between -80 and 80/);
  assert.match(issuesAfter((t) => { t.camera.keyframes[0].yaw = -181; }).join(), /yaw must be between -180 and 180/);
  assert.match(issuesAfter((t) => { t.stage.color = 'sepia'; }).join(), /stage\.color must be one of source, mono/);
});

test('fadeIn and fadeOut dip to the ground around a cut and only fit the edges of a shot', () => {
  const at = { x: 2000, y: 1500, zoom: 1, easing: 'linear' };
  const { camera } = makeCinematicTimeline({
    keyframes: [
      { t: 0, ...at },
      { t: 1, ...at },
      { t: 2, ...at, fadeOut: 0.5 },
      { t: 2, ...at, x: 1800, fadeIn: 0.4 },
      { t: 4, ...at, x: 1800 },
    ],
  });
  const opacity = (t) => sampleCamera(camera, t).fadeOpacity;
  assert.equal(opacity(0), 1);
  assert.equal(opacity(1.5), 1);
  closeTo(opacity(1.75), 0.5, 'half of an ease-in-out fade out');
  assert.ok(opacity(1.999) < 0.001);
  // The cut belongs to the new shot, which starts from the ground.
  assert.equal(opacity(2), 0);
  assert.equal(sampleCamera(camera, 2).x, 1800);
  closeTo(opacity(2.2), 0.875, 'half of an ease-out fade in');
  assert.equal(opacity(2.4), 1);
  assert.equal(opacity(9), 1);

  const withFade = (fades) =>
    makeCinematicTimeline({ keyframes: [0, 1, 2].map((t) => ({ t, ...at, ...fades[t] })) });
  assert.throws(() => withFade({ 1: { fadeIn: 0.2 } }), /fadeIn is only allowed on the keyframe that opens a shot/);
  assert.throws(() => withFade({ 1: { fadeOut: 0.2 } }), /fadeOut is only allowed on the keyframe that closes a shot/);
  // Only the last of several keyframes at one time is ever shown.
  const cutTo = (first, second) =>
    makeCinematicTimeline({ keyframes: [{ t: 0, ...at }, { t: 1, ...at }, { t: 1, ...at, ...first }, { t: 1, ...at, ...second }, { t: 2, ...at }] });
  assert.throws(() => cutTo({ fadeIn: 0.2 }, {}), /keyframes\[2\]\.fadeIn is only allowed/);
  assert.doesNotThrow(() => cutTo({}, { fadeIn: 0.2 }));
  assert.throws(() => withFade({ 0: { fadeIn: -1 } }), /fadeIn must be a non-negative/);
});

test('fades also reach portrait outputs, with and without vertical keyframes', () => {
  const at = { x: 2000, y: 1500, zoom: 1 };
  const keyframes = [{ t: 0, ...at, fadeIn: 1 }, { t: 2, ...at }];
  for (const camera of [{ keyframes }, { keyframes: [{ t: 0, ...at }], verticalKeyframes: keyframes }]) {
    const timeline = makeCinematicTimeline(camera, { outputs: ['shorts'] });
    const scene = computeFrameScene(timeline, { frame: 30, fps: 60, width: 1080, height: 1920 });
    closeTo(scene.camera.fadeOpacity, 0.875, scene.camera.mode);
  }
});

test('the lens focus follows the pointer, racks to a point and cuts on coincident times', () => {
  const timeline = makeCinematicTimeline({
    lens: {
      focus: [
        { t: 0, target: 'pointer' },
        { t: 1, target: 'pointer' },
        { t: 2, target: [100, 200], easing: 'linear' },
        { t: 3, target: [100, 200] },
        { t: 3, target: [900, 700] },
      ],
    },
  });
  const focus = (t, source = timeline) => sampleLensFocus(source, t);
  assert.deepEqual(focus(0), { x: 720, y: 405 });
  // The pointer moves (720, 405) -> (400, 300) over 0..0.5 s.
  assert.deepEqual(focus(0.25), { x: 560, y: 352.5 });
  // Halfway through the rack the start is still the live pointer.
  const live = sampleCursor(timeline.overlays.cursor, 1.5);
  assert.deepEqual(focus(1.5), { x: (live.x + 100) / 2, y: (live.y + 200) / 2 });
  assert.deepEqual(focus(2.9), { x: 100, y: 200 });
  assert.deepEqual(focus(3), { x: 900, y: 700 });

  const hiddenCursor = structuredClone(timeline);
  hiddenCursor.overlays.cursor.enabled = false;
  assert.deepEqual(focus(0.25, hiddenCursor), { x: 560, y: 352.5 });
  hiddenCursor.overlays.cursor.samples = [];
  assert.deepEqual(focus(0.25, hiddenCursor), { x: 720, y: 405 });
});

test('the lens keeps the band around the focus sharp and scales with the output', () => {
  const lens = { blur: 0.1, band: 100, near: 0.5, focus: [{ t: 0, target: [720, 505] }] };
  const timeline = makeCinematicTimeline({ lens });
  // The focus is 100 px below the centre of a 900 px frame: 350 px up from the bottom, where a 0 degree gradient starts.
  const scene = computeFrameScene(timeline, { frame: 0 }).lens;
  closeTo(scene.at, 350, 'focus on the gradient line');
  assert.equal(scene.layers.length, 12);
  // Second layer (radius 0.5 -> 1): far side starts at 350 + 100 + 0.5 / 0.1, near side needs twice the distance.
  assert.equal(
    scene.layers[1].mask,
    'linear-gradient(0deg, #000 230.00px, transparent 240.00px, transparent 455.00px, #000 460.00px)'
  );
  // Widths add up as squares to the widest radius.
  closeTo(Math.sqrt(scene.layers.reduce((sum, layer) => sum + layer.ownBlur ** 2, 0)), 23, 'total blur');
  assert.match(scene.haze, /rgb\(15 23 42 \/ 0\.82\) 1060\.00px\)$/);

  // Haze starts outside the sharp band however wide it is; the default band keeps 220/760 and 330/900.
  const hazeStops = (band) => {
    const { at, haze } = computeFrameScene(makeCinematicTimeline({ lens: { ...lens, band } }), { frame: 0 }).lens;
    return [...haze.matchAll(/(-?[\d.]+)px/g)].map((match) => Math.round(Number(match[1]) - at));
  };
  assert.deepEqual(hazeStops(150), [-900, -330, 220, 760]);
  assert.deepEqual(hazeStops(400), [-1150, -580, 470, 1010]);

  const doubled = computeFrameScene(timeline, { frame: 0, width: 3200, height: 1800 }).lens;
  closeTo(doubled.at, 700, 'focus at 2x');
  closeTo(doubled.layers[11].radius, 46, 'radius at 2x');

  // At 90 degrees depth runs left to right: the focus is at the frame centre.
  const sideways = structuredClone(timeline);
  sideways.camera.lens.angle = 90;
  closeTo(computeFrameScene(sideways, { frame: 0 }).lens.at, 800, 'focus on a horizontal axis');

  // Ground colours outside hex and rgb() still tint the haze.
  const named = structuredClone(timeline);
  named.stage.background.color = 'white';
  assert.match(computeFrameScene(named, { frame: 0 }).lens.vignette, /color-mix\(in srgb, white 90%, transparent\)/);

  const malformed = structuredClone(timeline);
  malformed.stage.background.color = 'rgb(1.2.3, 4, 5)';
  assert.doesNotMatch(computeFrameScene(malformed, { frame: 0 }).lens.haze, /NaN/);
  const unset = structuredClone(timeline);
  delete unset.stage.background.color;
  assert.equal(computeFrameScene(unset, { frame: 0 }).lens.haze, scene.haze);

  for (const off of [{ blur: 0 }, { enabled: false }]) {
    assert.equal(computeFrameScene(makeCinematicTimeline({ lens: { ...lens, ...off } }), { frame: 0 }).lens, null);
  }
  assert.equal(computeFrameScene(makeCinematicTimeline(), { frame: 0 }).lens, null);
});

test('the lens axis follows the tilted rows, so a row is equally sharp from end to end', () => {
  // Signed distance of a viewport point from the focus, along the lens axis, in output px.
  const depthOf = (timeline, t, point) => {
    const { lens, renderWidth, renderHeight } = computeFrameScene(timeline, { frame: t * 60, fps: 60 });
    const at = projectViewportToRender(...point, timeline, t, renderWidth, renderHeight);
    const rad = (lens.angle * Math.PI) / 180;
    return (at.x - lens.focus.x) * Math.sin(rad) - (at.y - lens.focus.y) * Math.cos(rad);
  };
  const row = [[220, 405], [1220, 405]];
  const make = (lens = {}) =>
    makeCinematicTimeline({
      keyframes: [
        { t: 0, x: 2000, y: 1500, zoom: 1, pitch: 40, yaw: -24 },
        { t: 1, x: 2000, y: 1500, zoom: 1, pitch: 30, yaw: 16, easing: 'linear' },
        { t: 2, x: 2000, y: 1500, zoom: 1, easing: 'linear' },
      ],
      lens: { focus: [{ t: 0, target: [720, 405] }], ...lens },
    });

  const timeline = make();
  assert.equal(timeline.camera.lens.angle, 'auto');
  for (const t of [0, 0.25, 0.5, 1, 1.5]) {
    for (const point of row) closeTo(depthOf(timeline, t, point), 0, `row end at ${t} s`);
    // Rows above the focus lie on the far side, rows below on the near side.
    assert.ok(depthOf(timeline, t, [720, 305]) > 50, `row above at ${t} s`);
    assert.ok(depthOf(timeline, t, [720, 505]) < -50, `row below at ${t} s`);
  }
  // A fixed angle stays fixed to the output frame, whatever the camera does.
  const fixed = make({ angle: 0 });
  assert.equal(computeFrameScene(fixed, { frame: 0 }).lens.angle, 0);
  assert.ok(Math.abs(depthOf(fixed, 0, row[0])) > 100);
  // Without yaw the axis is vertical at any pitch.
  assert.equal(computeFrameScene(makeCinematicTimeline({
    keyframes: [{ t: 0, x: 2000, y: 1500, zoom: 1, pitch: 40 }],
    lens: { focus: [{ t: 0, target: [720, 405] }] },
  }), { frame: 0 }).lens.angle, 0);
});

test('camera.lens is validated only as far as it is used', () => {
  const focus = [{ t: 0, target: 'pointer' }];
  const build = (lens, recipe) => () => makeCinematicTimeline({ lens }, recipe);
  assert.throws(build({}), /lens\.focus must be a non-empty array/);
  assert.throws(build({ focus: [] }), /lens\.focus must be a non-empty array/);
  assert.doesNotThrow(build({ blur: 0 }));
  assert.throws(build({ focus: [{ t: 0, target: 'window' }] }), /target must be "pointer" or \[vx, vy\]/);
  assert.throws(build({ focus: [{ t: 2, target: 'pointer' }, { t: 1, target: 'pointer' }] }), /non-decreasing/);
  assert.throws(build({ focus: [{ t: 0, target: 'pointer', easing: 'bounce' }] }), /easing must be one of/);
  assert.throws(build({ focus, blur: -1 }), /lens\.blur/);
  assert.throws(build({ focus, near: 0.01 }), /lens\.near/);
  assert.throws(build({ focus, angle: 'row' }), /lens\.angle must be "auto" or a finite number of degrees/);
  assert.doesNotThrow(build({ focus, angle: 'auto' }));
  const gradient = { type: 'gradient', stops: [{ color: '#000', offset: 0 }, { color: '#fff', offset: 1 }] };
  const onGradient = { stage: { width: 4000, height: 3000, background: gradient } };
  assert.throws(build({ focus }, onGradient), /lens needs timeline\.stage\.background\.type "solid"/);
  assert.doesNotThrow(build({ focus, enabled: false }, onGradient));
});

test('compileAudioCues scores typed characters, navigation keys and clicks, with step sounds on the action', () => {
  const track = makeFixtureEventTrack({
    events: [
      { t: 0.1, type: 'step', index: 0, label: 'open', sound: 'open' },
      { t: 0.4, type: 'pointerdown', x: 10, y: 10, button: 'left' },
      { t: 0.5, type: 'pointerup', x: 10, y: 10, button: 'left' },
      { t: 0.8, type: 'pointerdown', x: 10, y: 10, button: 'left' },
      { t: 1.0, type: 'step', index: 1, label: 'type' },
      ...[...'hello'].map((key, i) => ({ t: 1.1 + i / 10, type: 'key', key, action: 'press', typing: true })),
      { t: 2.0, type: 'key', key: 'Enter', action: 'down' },
      { t: 2.1, type: 'key', key: 'Enter', action: 'up' },
      { t: 2.2, type: 'key', key: 'k', modifiers: ['Meta'], action: 'press' },
      { t: 3.0, type: 'step', index: 2, label: 'done', sound: { cue: 'success', volume: 0.6 } },
      { t: 3.5, type: 'step', index: 3, label: 'end' },
      { t: 6.0, type: 'pointerdown', x: 10, y: 10, button: 'left' }, // after the 5.2 s take
    ],
  });
  const emphasis = 'subtle';
  assert.deepEqual(compileAudioCues(track), [
    { t: 0.4, cue: 'open', emphasis },
    { t: 0.8, cue: 'tap', emphasis },
    { t: 1.1, cue: 'type', emphasis, pitch: 0, pan: -0.1 },
    { t: 1.2, cue: 'type', emphasis, pitch: 0.7, pan: 0.06 },
    { t: 1.3, cue: 'type', emphasis, pitch: -0.5, pan: -0.04 },
    { t: 1.4, cue: 'type', emphasis, pitch: 0.4, pan: 0.1 },
    { t: 1.5, cue: 'type', emphasis, pitch: 0, pan: -0.1 },
    { t: 2, cue: 'select', emphasis },
    { t: 3, cue: 'success', emphasis, volume: 0.6 },
  ]);

  const bad = (sound) =>
    validateEventTrack(makeFixtureEventTrack({ events: [{ t: 0, type: 'step', index: 0, sound }] })).errors.join();
  assert.equal(bad('close'), '');
  assert.match(bad('boom'), /sound must be one of/);
  assert.match(bad({ cue: 'tap', volume: 3 }), /sound\.volume/);
  assert.match(bad({ cue: 'tap', emphasis: 'loud' }), /sound\.emphasis/);
  assert.match(bad(4), /sound must be a cue name/);
});

test('a step sound stays with its own step and does not disturb the typing variation', () => {
  const cuesFor = (events) =>
    compileAudioCues(makeFixtureEventTrack({ events })).map(({ t, cue, pitch }) => [t, cue, ...(pitch === undefined ? [] : [pitch])]);
  const press = (t, key, extra) => ({ t, type: 'key', key, action: 'press', ...extra });

  // A step that made no press plays at its marker; the later unmarked click keeps its tap.
  const click = { t: 2, type: 'pointerdown', x: 1, y: 1, button: 'left' };
  assert.deepEqual(cuesFor([{ t: 1, type: 'step', index: 0, sound: 'notify', interactive: false }, click]), [[1, 'notify'], [2, 'tap']]);
  assert.deepEqual(cuesFor([{ t: 1, type: 'step', index: 0, sound: 'open', interactive: true }, click]), [[2, 'open']]);
  // A key without a cue of its own still takes the sound.
  assert.deepEqual(
    cuesFor([{ t: 1, type: 'step', index: 0, sound: 'close', interactive: true }, press(1.5, 'Escape'), click]),
    [[1.5, 'close'], [2, 'tap']]
  );
  // The replaced first character does not use up a variation: the next one starts the cycle.
  assert.deepEqual(
    cuesFor([{ t: 1, type: 'step', index: 0, sound: 'toggle' }, ...['a', 'b', 'c'].map((key, i) => press(2 + i, key, { typing: true }))]),
    [[2, 'toggle'], [3, 'type', 0], [4, 'type', 0.7]]
  );
  assert.match(
    validateEventTrack(makeFixtureEventTrack({ events: [{ t: 0, type: 'step', index: 0, interactive: 'yes' }] })).errors.join(),
    /interactive must be a boolean/
  );
});

test('compileTimeline scores the take only when asked, and an explicit cue list is the whole score', () => {
  const eventTrack = makeFixtureEventTrack();
  const audio = (recipeAudio) => compileTimeline({ eventTrack, recipe: { audio: recipeAudio } }).audio;
  const compiled = compileAudioCues(eventTrack);
  assert.equal(compiled.length, 1);

  assert.deepEqual(audio({}), { tracks: [] });
  assert.deepEqual(audio({ timbre: 'glass' }), { tracks: [], timbre: 'glass', cues: compiled });
  assert.deepEqual(audio({ sfx: 'ruido' }), { tracks: [], cues: compiled });
  assert.deepEqual(audio({ cues: true }), { tracks: [], cues: compiled });
  assert.deepEqual(audio({ timbre: 'wood', cues: false }), { tracks: [], timbre: 'wood' });
  assert.deepEqual(audio({ timbre: 'synth', cues: [{ t: 2, cue: 'notify' }, { t: 1, cue: 'loading', pan: -1 }] }).cues, [
    { t: 1, cue: 'loading', pan: -1 },
    { t: 2, cue: 'notify' },
  ]);

  assert.throws(() => audio({ timbre: 'brass' }), /audio\.timbre must be one of/);
  assert.throws(() => audio({ cues: [{ t: 0, cue: 'tap', pitch: 25 }] }), /pitch must be between -24 and 24/);
  assert.doesNotThrow(() => audio({ cues: [{ t: 0, cue: 'tap', pitch: -24 }] }));
  assert.throws(() => audio({ cues: 'all' }), /audio\.cues must be an array/);
  assert.throws(() => audio({ cues: [{ t: 0, cue: 'boom' }] }), /cues\[0\]\.cue must be one of/);
  assert.throws(() => audio({ cues: [{ t: -1, cue: 'tap' }] }), /cues\[0\]\.t/);
  assert.throws(() => audio({ cues: [{ t: 0, cue: 'tap', pan: 2, emphasis: 'loud' }] }), /emphasis[\s\S]*pan/);
});
