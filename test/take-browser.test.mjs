import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import test from 'node:test';
import sharp from 'sharp';
import { reviewRun } from '../src/review.mjs';
import { captureRun, hash } from '../src/run.mjs';
import {
  CAPTURE_BACKENDS,
  CAPTURE_MODES,
  buildBrowserLaunchArgs,
  captureBrowserTake,
  computeRawCaptureStats,
  tabCaptureDropStats,
  computeSmoothSubSteps,
  createMacFocusController,
  encodeScreencastFrames,
  minimumJerk,
  minimumJerkTrajectory,
  probeStreamPacketTimes,
  resolveCaptureBackend,
  resolveChromiumExecutable,
  resolveTargetPoint,
  serializeEventTrack,
  transcodeCapturedStream,
  validateCaptureBackend,
  validateCaptureMode,
  validateEventTrack,
} from '../src/take-browser.mjs';
import { compileAudioCues, compileTimeline, validateTimeline } from '../src/timeline.mjs';
import { probeVideo } from '../src/video.mjs';

test('validateCaptureMode accepts explicit quality and headless modes and rejects invalid values', () => {
  assert.deepEqual(CAPTURE_MODES, ['quality', 'headless']);
  assert.equal(validateCaptureMode('quality'), 'quality');
  assert.equal(validateCaptureMode('headless'), 'headless');

  for (const invalid of [undefined, null, '', 'auto', 'retina', 'headful', 1, {}]) {
    assert.throws(() => validateCaptureMode(invalid), /Invalid capture mode/);
  }
});

test('minimumJerk profile has zero endpoint speed, midpoint symmetry, and monotonic trajectories', () => {
  assert.equal(minimumJerk(-0.5), 0);
  assert.equal(minimumJerk(0), 0);
  assert.ok(Math.abs(minimumJerk(0.5) - 0.5) < 1e-12);
  assert.equal(minimumJerk(1), 1);
  assert.equal(minimumJerk(1.5), 1);
  assert.throws(() => minimumJerk(Number.NaN), /Invalid minimum-jerk/);

  // Endpoint ease-in / ease-out: first and last steps cover much less distance than middle step.
  const startStep = minimumJerk(0.05) - minimumJerk(0);
  const midStep = minimumJerk(0.525) - minimumJerk(0.475);
  const endStep = minimumJerk(1) - minimumJerk(0.95);
  assert.ok(midStep > startStep * 10, 'midpoint velocity exceeds ease-in start');
  assert.ok(midStep > endStep * 10, 'midpoint velocity exceeds ease-out end');
  assert.ok(Math.abs(startStep - endStep) < 1e-12, 'symmetric ease-in and ease-out');

  const path = minimumJerkTrajectory({
    from: [100, 200],
    to: [500, 200],
    duration: 0.5,
    sampleRate: 60,
    startTime: 1.25,
    arc: 0.1,
  });
  assert.equal(path.length, 31); // 0..30 inclusive
  assert.deepEqual(path[0], { t: 1.25, x: 100, y: 200 });
  assert.deepEqual(path.at(-1), { t: 1.75, x: 500, y: 200 });

  for (let i = 1; i < path.length; i++) {
    assert.ok(path[i].t >= path[i - 1].t, 'timestamps are monotonically non-decreasing');
    assert.ok(path[i].x >= path[i - 1].x, 'x progresses monotonically along horizontal trajectory');
  }
  // Positive arc offsets y slightly in the middle before returning to 200.
  const mid = path[15];
  assert.ok(mid.y > 205, `expected slight human arc offset, got ${mid.y}`);

  // Straight trajectory (arc: 0) stays strictly on y = 200.
  const straight = minimumJerkTrajectory({ from: { x: 10, y: 200 }, to: { x: 210, y: 200 }, duration: 0.2, arc: 0 });
  assert.ok(straight.every((pt) => pt.y === 200));

  // Zero duration returns destination immediately.
  assert.deepEqual(
    minimumJerkTrajectory({ from: [10, 20], to: [10, 20], duration: 0, startTime: 0.4 }),
    [{ t: 0.4, x: 10, y: 20 }],
  );
});

test('validateEventTrack and serializeEventTrack enforce Event Track v1 contract', () => {
  const validTrack = {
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
  };

  const json = serializeEventTrack(validTrack);
  assert.ok(json.endsWith('\n'));
  assert.deepEqual(validateEventTrack(JSON.parse(json)), validTrack);

  // Version & mode checks
  assert.throws(() => validateEventTrack({ ...validTrack, version: 2 }), /version/);
  assert.throws(() => validateEventTrack({ ...validTrack, captureMode: 'fast' }), /Invalid capture mode/);
  assert.throws(() => validateEventTrack({ ...validTrack, startedAt: 'not-a-date' }), /startedAt/);

  // Negative & out-of-order timestamps
  assert.throws(
    () => validateEventTrack({ ...validTrack, events: [{ t: -0.01, type: 'pointermove', x: 0, y: 0 }] }),
    />= 0/,
  );
  assert.throws(
    () => validateEventTrack({
      ...validTrack,
      events: [
        { t: 0.5, type: 'pointermove', x: 10, y: 10 },
        { t: 0.49, type: 'pointermove', x: 20, y: 20 },
      ],
    }),
    /monotonically non-decreasing/,
  );

  // Event-specific validation
  assert.throws(
    () => validateEventTrack({ ...validTrack, events: [{ t: 0, type: 'pointerdown', x: 1, y: 2, button: 'thumb' }] }),
    /valid button/,
  );
  assert.throws(
    () => validateEventTrack({ ...validTrack, events: [{ t: 0, type: 'key', key: 'k', modifiers: ['Command'], action: 'press' }] }),
    /modifiers/,
  );
  assert.throws(
    () => validateEventTrack({ ...validTrack, events: [{ t: 0, type: 'drag', from: [1], to: [2, 3], duration: 0.2 }] }),
    /drag/,
  );
});

test('resolveChromiumExecutable honors overrides and Playwright executable without hardcoded paths', () => {
  const existing = new Set(['/custom/chrome', '/pw/chrome']);
  const exists = (p) => existing.has(p);

  assert.equal(
    resolveChromiumExecutable({
      executablePath: '/custom/chrome',
      playwrightChromium: { executablePath: () => '/pw/chrome' },
      exists,
    }),
    '/custom/chrome',
  );

  assert.equal(
    resolveChromiumExecutable({
      env: { SCREEN_KIT_CHROMIUM_PATH: '/custom/chrome' },
      exists,
    }),
    '/custom/chrome',
  );

  assert.equal(
    resolveChromiumExecutable({
      env: {},
      playwrightChromium: { executablePath: () => '/pw/chrome' },
      exists,
    }),
    '/pw/chrome',
  );

  assert.throws(
    () => resolveChromiumExecutable({ executablePath: '/missing/chrome', exists }),
    /does not exist/,
  );

  assert.throws(
    () => resolveChromiumExecutable({
      env: { PLAYWRIGHT_BROWSERS_PATH: '/nonexistent-pw', AGENT_BROWSER_HOME: '/nonexistent-ab' },
      playwrightChromium: { executablePath: () => '/missing/pw' },
      platform: 'linux',
      exists: () => false,
    }),
    /No local Chromium executable found/,
  );
});

test('Linux Chromium fallback paths and non-darwin focus controller no-op', async () => {
  const linuxSystemPaths = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ];

  for (const candidate of linuxSystemPaths) {
    assert.equal(
      resolveChromiumExecutable({
        env: { PLAYWRIGHT_BROWSERS_PATH: '/nonexistent-pw', AGENT_BROWSER_HOME: '/nonexistent-ab' },
        playwrightChromium: { executablePath: () => '/missing/pw' },
        platform: 'linux',
        exists: (p) => p === candidate,
      }),
      candidate,
    );
  }

  let execCalled = false;
  const focus = createMacFocusController({
    platform: 'linux',
    runExec: async () => {
      execCalled = true;
      return { stdout: '' };
    },
  });
  assert.equal(await focus.captureFrontmost(), null);
  assert.equal(await focus.restoreFrontmost('com.example.App'), false);
  assert.equal(execCalled, false);
});

test('macOS Chromium paths: the Playwright cache in ~/Library/Caches first, then /Applications', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'screen-kit-mac-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cached = join(home, 'Library/Caches/ms-playwright/chromium-1200/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
  await mkdir(dirname(cached), { recursive: true });
  await writeFile(cached, '');
  const installed = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const find = (exists) => resolveChromiumExecutable({ env: {}, platform: 'darwin', home, exists, playwrightChromium: { executablePath: () => '/missing/pw' } });
  assert.equal(find((p) => p === installed || p.startsWith(home)), cached);
  assert.equal(find((p) => p === installed), installed);
  assert.throws(() => find((p) => p.startsWith('/usr/bin/')), /No local Chromium executable found/, 'a Linux path is no macOS browser');
});

test('macOS focus handback trims osascript output, never activates the capture browser and survives a refusal', async () => {
  const calls = [];
  let answer = '\n';
  const focus = createMacFocusController({ platform: 'darwin', runExec: async (file, args) => {
    calls.push([file, args.at(-1)]);
    return { stdout: answer };
  } });
  assert.equal(await focus.captureFrontmost(), null, 'no frontmost application prints an empty line');
  assert.equal(await focus.restoreFrontmost('com.google.Chrome.for.testing'), false);
  assert.equal(calls.length, 1);
  answer = 'true\n';
  assert.equal(await focus.restoreFrontmost('com.example.Editor'), true);
  assert.deepEqual(calls[1], ['osascript', 'com.example.Editor']);
  answer = 'false\n';
  assert.equal(await focus.restoreFrontmost('com.example.Editor'), false, 'osascript exits cleanly when macOS refuses');
  const refused = createMacFocusController({ platform: 'darwin', runExec: async () => { throw Error('osascript: not authorized'); } });
  assert.equal(await refused.captureFrontmost(), null);
  assert.equal(await refused.restoreFrontmost('com.example.Editor'), false);
});

test('quality mode configures Retina 2x headful occlusion flags, hands back focus, and cleans up', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-quality-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dummyFrame = await sharp({ create: { width: 2880, height: 1620, channels: 3, background: '#112233' } }).jpeg().toBuffer();
  const base64Frame = dummyFrame.toString('base64');

  const trace = [];
  let closed = false;
  let cdpDetached = false;

  const focusCalls = [];
  const focusController = createMacFocusController({
    platform: 'darwin',
    runExec: async (cmd, args) => {
      focusCalls.push([cmd, ...args]);
      if (args.some((a) => a.includes('frontmostApplication'))) {
        return { stdout: 'com.mitchellh.ghostty\n' };
      }
      return { stdout: 'true\n' };
    },
  });

  const mockPlaywright = {
    chromium: {
      async launch(opts) {
        trace.push({ step: 'launch', opts });
        return {
          async newContext(ctxOpts) {
            trace.push({ step: 'newContext', ctxOpts });
            return {
              async newPage() {
                return {
                  async goto(url) { trace.push({ step: 'goto', url }); },
                  async evaluate() { return true; },
                  mouse: {
                    async move() {},
                    async down() {},
                    async up() {},
                    async wheel() {},
                  },
                  keyboard: { async press() {}, async down() {}, async up() {} },
                };
              },
              async newCDPSession() {
                let listener = null;
                return {
                  on(event, fn) { if (event === 'Page.screencastFrame') listener = fn; },
                  async send(method, params) {
                    trace.push({ step: `cdp:${method}`, params });
                    if (method === 'Page.captureScreenshot') return { data: base64Frame };
                    if (method === 'Page.startScreencast' && listener) {
                      listener({ data: base64Frame, metadata: { timestamp: 100.0 }, sessionId: 1 });
                      listener({ data: base64Frame, metadata: { timestamp: 100.0166 }, sessionId: 2 });
                    }
                    return {};
                  },
                  async detach() { cdpDetached = true; },
                };
              },
              async close() {},
            };
          },
          async close() { closed = true; },
        };
      },
    },
  };

  const result = await captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'quality',
    captureBackend: 'screencast',
    playwright: mockPlaywright,
    focusController,
    encodeFrames: async ({ outputFile, rawFrames }) => {
      await writeFile(outputFile, Buffer.from('mock-video-bytes'));
      return {
        width: 2880,
        height: 1620,
        fps: 60,
        duration: 0.5,
        frames: 30,
        measuredFps: 60,
        capturedFrames: rawFrames.length,
        codec: 'h264',
        audio: false,
      };
    },
    recipe: {
      url: 'https://example.test/demo',
      duration: 0.05,
      steps: [
        { type: 'click', x: 300, y: 220, move: false, modifiers: ['Shift', 'Meta'], hold: 0.01, label: 'modified click' },
        { type: 'gesture', kind: 'pinch', x: 420, y: 300, scaleFactor: 1.3, steps: 2, duration: 0.04, label: 'pinch zoom' },
        { type: 'key', key: 'Meta+k', label: 'open palette' },
      ],
    },
  });

  const launchCall = trace.find((e) => e.step === 'launch');
  assert.equal(launchCall.opts.headless, false);
  assert.ok(launchCall.opts.args.includes('--disable-backgrounding-occluded-windows'));
  assert.ok(launchCall.opts.args.includes('--disable-renderer-backgrounding'));

  const ctxCall = trace.find((e) => e.step === 'newContext');
  assert.deepEqual(ctxCall.ctxOpts, { viewport: { width: 1440, height: 810 }, deviceScaleFactor: 2 });

  const screencastCall = trace.find((e) => e.step === 'cdp:Page.startScreencast');
  assert.equal(screencastCall.params.maxWidth, 2880);
  assert.equal(screencastCall.params.maxHeight, 1620);

  // Focus captured once before launch, then handed back to com.mitchellh.ghostty via JXA argument array.
  assert.ok(focusCalls.length >= 2);
  assert.equal(focusCalls[0][0], 'osascript');
  assert.equal(focusCalls[1].at(-1), 'com.mitchellh.ghostty');

  assert.equal(result.captureMode, 'quality');
  assert.equal(result.width, 2880);
  assert.equal(result.height, 1620);
  assert.equal(result.fps, 60);
  assert.ok(trace.some((e) => e.step === 'cdp:Input.dispatchMouseEvent' && e.params?.modifiers === 2));
  assert.ok(result.eventTrackData.events.some((e) => e.type === 'gesture' && e.kind === 'pinch' && e.duration >= 0.04));
  assert.equal(result.encodedFps, 60);
  assert.ok(result.rawCapture);
  assert.equal(result.rawCapture.rawFrames, 2);
  assert.equal(result.rawCapture.gapsOver2Frames, 0);
  assert.deepEqual(result.eventTrackData.video.capture, result.rawCapture);
  assert.equal(closed, true);
  assert.equal(cdpDetached, true);

  // Event track emitted by take-browser compiles cleanly through compileTimeline()
  const compiled = compileTimeline({ eventTrack: result.eventTrackData });
  assert.deepEqual(validateTimeline(compiled), { ok: true, errors: [] });
});

test('computeRawCaptureStats reports honest rawFps (including >250ms gaps), captureBrowserTake extends past exceeded duration without silent truncation, and encodeScreencastFrames tags BT.709 / P3 on MP4 & WebM', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-raw-capture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Honest rawFps & gap stats (400ms stall is NOT excluded from rawFps)
  const stats = computeRawCaptureStats({
    rawFrames: [
      { index: 1, cdpTimestamp: 10.0, elapsed: 0.01 },
      { index: 2, cdpTimestamp: 10.016, elapsed: 0.026 },
      { index: 3, cdpTimestamp: 10.416, elapsed: 0.426 }, // 400ms stall!
      { index: 4, cdpTimestamp: 10.432, elapsed: 0.442 },
    ],
    elapsedDuration: 1.0,
    requestedFps: 60,
  });
  assert.equal(stats.rawFrames, 4);
  assert.equal(stats.rawFps, 4); // Honest 4 / 1.0s = 4 fps, NOT ~60 fps!
  assert.equal(stats.maxGapMs, 400);
  assert.equal(stats.gapsOver2Frames, 1);
  assert.equal(stats.truncated, false);

  // 2. EventTrack validated by take-browser (with stationary, mayBegin, 0-dur gesture, blank label) compiles cleanly
  const richTrack = validateEventTrack({
    version: 1,
    captureMode: 'headless',
    viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
    video: {
      file: 'take.mp4',
      width: 640,
      height: 360,
      fps: 30,
      encodedFps: 30,
      duration: 2.0,
      frames: 60,
      capture: stats,
    },
    startedAt: '2026-11-22T00:00:00.000Z',
    events: [
      { t: 0, type: 'pointermove', x: 100, y: 100 },
      { t: 0.2, type: 'wheel', x: 100, y: 100, deltaX: 0, deltaY: -20, phase: 'mayBegin' },
      { t: 0.3, type: 'wheel', x: 100, y: 100, deltaX: 0, deltaY: 0, phase: 'stationary' },
      { t: 0.5, type: 'gesture', kind: 'scroll', x: 100, y: 100, deltaX: 50, deltaY: 0, duration: 0 },
      { t: 0.8, type: 'step', index: 0, label: '' },
    ],
  });
  const compiled = compileTimeline({ eventTrack: richTrack });
  assert.deepEqual(validateTimeline(compiled), { ok: true, errors: [] });
  assert.equal(compiled.steps[0].label, 'step-0');

  // 3. Steps exceeding recipe.duration extend targetDuration and flag durationExceeded instead of silently truncating
  const dummyFrame = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#2563eb' } }).png().toBuffer();
  const base64Frame = dummyFrame.toString('base64');
  let encodedTargetDuration = 0;

  const mockPw = {
    chromium: {
      async launch() {
        return {
          async newContext() {
            return {
              async newPage() {
                return {
                  async goto() {},
                  async evaluate() { return true; },
                  mouse: { async move() {}, async down() {}, async up() {}, async wheel() {} },
                  keyboard: { async press() {}, async down() {}, async up() {} },
                };
              },
              async newCDPSession() {
                let listener = null;
                return {
                  on(ev, fn) { if (ev === 'Page.screencastFrame') listener = fn; },
                  async send(method) {
                    if (method === 'Page.captureScreenshot') return { data: base64Frame };
                    if (method === 'Page.startScreencast' && listener) {
                      listener({ data: base64Frame, metadata: { timestamp: 50.0 }, sessionId: 1 });
                    }
                    return {};
                  },
                  async detach() {},
                };
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };

  const overrunTake = await captureBrowserTake({
    out: join(dir, 'overrun'),
    captureMode: 'headless',
    playwright: mockPw,
    encodeFrames: async ({ outputFile, targetDuration, rawFrames }) => {
      encodedTargetDuration = targetDuration;
      await writeFile(outputFile, Buffer.from('video'));
      return {
        width: 640,
        height: 360,
        fps: 30,
        duration: targetDuration,
        frames: Math.max(1, Math.round(targetDuration * 30)),
        measuredFps: 10,
        capturedFrames: rawFrames.length,
        codec: 'h264',
        audio: false,
      };
    },
    recipe: {
      url: 'https://example.test/slow-steps',
      viewport: [640, 360],
      fps: 30,
      duration: 0.05,
      steps: [
        { type: 'pause', duration: 0.16 },
        { type: 'key', key: 'Enter', label: '' },
      ],
    },
  });

  assert.equal(overrunTake.durationExceeded, true);
  assert.equal(overrunTake.rawCapture.durationExceeded, true);
  assert.equal(overrunTake.rawCapture.truncated, false);
  assert.ok(encodedTargetDuration >= 0.15, `expected extended targetDuration >= 0.15s, got ${encodedTargetDuration}`);
  assert.equal(overrunTake.eventTrackData.events.find((e) => e.type === 'step')?.label, 'step-1');

  // 4. Explicit BT.709 (sRGB) and Display P3 color tags across both MP4 and WebM in encodeScreencastFrames
  const encDir = join(dir, 'enc');
  await writeFile(join(dir, 'f0.png'), dummyFrame);
  await writeFile(join(dir, 'f1.png'), dummyFrame);
  for (const format of ['mp4', 'webm']) {
    const srgbOut = join(dir, `srgb.${format}`);
    const p3Out = join(dir, `p3.${format}`);
    await encodeScreencastFrames({
      initialFrameFile: join(dir, 'f0.png'),
      rawFrames: [
        { index: 1, file: join(dir, 'f0.png'), elapsed: 0 },
        { index: 2, file: join(dir, 'f1.png'), elapsed: 0.1 },
      ],
      framesDir: dir,
      outputFile: srgbOut,
      format,
      fps: 10,
      targetDuration: 0.2,
      colorSpace: 'srgb',
    });
    const srgbProbe = await probeVideo(srgbOut);
    assert.equal(srgbProbe.colorPrimaries, 'bt709', `srgb ${format} colorPrimaries`);
    assert.equal(srgbProbe.colorTransfer, 'bt709', `srgb ${format} colorTransfer`);
    assert.equal(srgbProbe.colorSpace, 'bt709', `srgb ${format} colorSpace`);
    assert.equal(srgbProbe.colorRange, 'tv', `srgb ${format} colorRange`);

    await encodeScreencastFrames({
      initialFrameFile: join(dir, 'f0.png'),
      rawFrames: [
        { index: 1, file: join(dir, 'f0.png'), elapsed: 0 },
        { index: 2, file: join(dir, 'f1.png'), elapsed: 0.1 },
      ],
      framesDir: dir,
      outputFile: p3Out,
      format,
      fps: 10,
      targetDuration: 0.2,
      colorSpace: 'p3',
    });
    const p3Probe = await probeVideo(p3Out);
    assert.equal(p3Probe.colorPrimaries, 'smpte432', `p3 ${format} colorPrimaries`);
    assert.equal(p3Probe.colorTransfer, 'iec61966-2-1', `p3 ${format} colorTransfer`);
    assert.equal(p3Probe.colorSpace, 'bt709', `p3 ${format} colorSpace`);
    assert.equal(p3Probe.colorRange, 'tv', `p3 ${format} colorRange`);
    void encDir;
  }
});

test('typing step, modified-click pointerdown modifiers, and motion-window-aware computeRawCaptureStats work end-to-end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-type-modclick-motion-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dummyFrame = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#0f172a' } }).png().toBuffer();
  const base64Frame = dummyFrame.toString('base64');
  const typedCalls = [];

  const mockPw = {
    chromium: {
      async launch() {
        return {
          async newContext() {
            return {
              async newPage() {
                return {
                  async goto() {},
                  async evaluate() { return [240, 120]; },
                  mouse: { async move() {}, async down() {}, async up() {}, async wheel() {} },
                  keyboard: {
                    async press(chord) { typedCalls.push({ op: 'press', chord }); },
                    async down(mod) { typedCalls.push({ op: 'down', mod }); },
                    async up(mod) { typedCalls.push({ op: 'up', mod }); },
                    async type(text, opts) { typedCalls.push({ op: 'type', text, opts }); },
                  },
                };
              },
              async newCDPSession() {
                let listener = null;
                return {
                  on(ev, fn) { if (ev === 'Page.screencastFrame') listener = fn; },
                  async send(method) {
                    if (method === 'Page.captureScreenshot') return { data: base64Frame };
                    if (method === 'Page.startScreencast' && listener) {
                      listener({ data: base64Frame, metadata: { timestamp: 20.0 }, sessionId: 1 });
                      listener({ data: base64Frame, metadata: { timestamp: 20.016 }, sessionId: 2 });
                    }
                    return {};
                  },
                  async detach() {},
                };
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };

  const result = await captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'headless',
    playwright: mockPw,
    encodeFrames: async ({ outputFile, targetDuration, rawFrames }) => {
      await writeFile(outputFile, Buffer.from('video'));
      return {
        width: 640,
        height: 360,
        fps: 60,
        duration: targetDuration,
        frames: Math.max(1, Math.round(targetDuration * 60)),
        measuredFps: 60,
        capturedFrames: rawFrames.length,
        codec: 'h264',
        audio: false,
      };
    },
    recipe: {
      url: 'https://example.test/data-grid',
      viewport: [640, 360],
      fps: 60,
      tail: 0.02,
      steps: [
        { type: 'click', x: 200, y: 100, move: false, modifiers: ['Shift'], hold: 0.01, label: 'Shift select row' },
        { type: 'dblclick', x: 200, y: 140, move: false, modifiers: ['cmd'], hold: 0.01, label: 'Command double click' },
        { type: 'type', text: 'oak', delayMs: 5, settle: 0.02, label: 'Filter oak' },
        { type: 'key', key: 'Escape', label: 'Clear filter' },
      ],
    },
  });

  // 1. Typing step invokes keyboard.type('oak', { delay: 5 }), emits step event, and emits NO key toast spam
  assert.deepEqual(
    typedCalls.filter((c) => c.op === 'type'),
    [{ op: 'type', text: 'oak', opts: { delay: 5 } }],
  );
  const events = result.eventTrackData.events;
  assert.ok(events.some((e) => e.type === 'step' && e.label === 'Filter oak'));
  const keyEvents = events.filter((e) => e.type === 'key');
  assert.equal(keyEvents.length, 1);
  assert.equal(keyEvents[0].key, 'Escape');

  // 2. Modified clicks record canonical modifiers on pointerdown and compile into HUD keystroke pills
  const pointerdowns = events.filter((e) => e.type === 'pointerdown');
  assert.deepEqual(pointerdowns[0].modifiers, ['Shift']);
  assert.deepEqual(pointerdowns[1].modifiers, ['Meta']);
  assert.deepEqual(pointerdowns[2].modifiers, ['Meta']);

  // Invalid modifiers on pointerdown/pointerup are rejected by validateEventTrack
  assert.throws(
    () => validateEventTrack({
      ...result.eventTrackData,
      events: [{ t: 0, type: 'pointerdown', x: 10, y: 10, button: 'left', modifiers: ['SuperKey'] }],
    }),
    /modifiers/,
  );

  const compiled = compileTimeline({ eventTrack: result.eventTrackData });
  assert.deepEqual(
    compiled.overlays.keystrokes.map((k) => k.label),
    ['⇧ Click', '⌘ Click', '⌘ Click', 'Esc'],
  );

  // 3. computeRawCaptureStats separates static pause/settle gaps from active-motion-window stalls
  const pauseOnlyEvents = [
    { t: 0.0, type: 'pointermove', x: 100, y: 100 },
    // Active scroll gesture 0.10..0.30 (frames arrive every 16ms)
    { t: 0.10, type: 'gesture', kind: 'scroll', x: 100, y: 100, deltaX: -200, deltaY: 0, duration: 0.2 },
    // Static pause / settle 0.30..0.85 (no screencast frames needed while static!)
    // Active drag + pointermove burst 0.85..1.05 (frames arrive every 16ms)
    { t: 0.85, type: 'drag', from: [100, 100], to: [220, 100], duration: 0.2 },
    { t: 0.88, type: 'pointermove', x: 140, y: 100 },
    { t: 0.94, type: 'pointermove', x: 180, y: 100 },
    { t: 1.00, type: 'pointermove', x: 220, y: 100 },
  ];
  const healthyWithStaticPause = computeRawCaptureStats({
    rawFrames: [
      { index: 1, cdpTimestamp: 1.00, elapsed: 0.00 },
      { index: 2, cdpTimestamp: 1.10, elapsed: 0.10 },
      { index: 3, cdpTimestamp: 1.12, elapsed: 0.12 },
      { index: 4, cdpTimestamp: 1.15, elapsed: 0.15 },
      { index: 5, cdpTimestamp: 1.18, elapsed: 0.18 },
      { index: 6, cdpTimestamp: 1.21, elapsed: 0.21 },
      { index: 7, cdpTimestamp: 1.24, elapsed: 0.24 },
      { index: 8, cdpTimestamp: 1.27, elapsed: 0.27 },
      { index: 9, cdpTimestamp: 1.30, elapsed: 0.30 },
      // 550ms static pause here (1.30 -> 1.85)!
      { index: 10, cdpTimestamp: 1.85, elapsed: 0.85 },
      { index: 11, cdpTimestamp: 1.88, elapsed: 0.88 },
      { index: 12, cdpTimestamp: 1.91, elapsed: 0.91 },
      { index: 13, cdpTimestamp: 1.94, elapsed: 0.94 },
      { index: 14, cdpTimestamp: 1.97, elapsed: 0.97 },
      { index: 15, cdpTimestamp: 2.00, elapsed: 1.00 },
      { index: 16, cdpTimestamp: 2.03, elapsed: 1.03 },
      { index: 17, cdpTimestamp: 2.05, elapsed: 1.05 },
    ],
    elapsedDuration: 1.1,
    requestedFps: 60,
    events: pauseOnlyEvents,
  });
  assert.equal(healthyWithStaticPause.maxGapMs, 550);
  assert.ok(healthyWithStaticPause.gapsOver2Frames >= 1);
  assert.equal(healthyWithStaticPause.activeMotionGapsOver2Frames, 0);
  assert.ok(healthyWithStaticPause.activeMotionMaxGapMs <= 30);
  assert.deepEqual(healthyWithStaticPause.activeMotionWindows, [
    { start: 0.1, end: 0.3 },
    { start: 0.85, end: 1.05 },
  ]);

  // Real stall DURING active wheel / pressed pointermove burst IS flagged in activeMotionGapsOver2Frames
  const stalledDuringMotion = computeRawCaptureStats({
    rawFrames: [
      { index: 1, cdpTimestamp: 5.00, elapsed: 0.00 },
      { index: 2, cdpTimestamp: 5.10, elapsed: 0.10 },
      // 180ms stall right in the middle of wheel + pressed pointermove bursts!
      { index: 3, cdpTimestamp: 5.28, elapsed: 0.28 },
      { index: 4, cdpTimestamp: 5.30, elapsed: 0.30 },
    ],
    elapsedDuration: 0.4,
    requestedFps: 60,
    events: [
      { t: 0.10, type: 'wheel', x: 50, y: 50, deltaX: 0, deltaY: 120, duration: 0.05 },
      { t: 0.10, type: 'pointerdown', x: 50, y: 50, button: 'left' },
      { t: 0.15, type: 'pointermove', x: 90, y: 50 },
      { t: 0.22, type: 'pointermove', x: 130, y: 50 },
      { t: 0.28, type: 'pointermove', x: 170, y: 50 },
      { t: 0.30, type: 'pointerup', x: 170, y: 50, button: 'left' },
    ],
  });
  assert.equal(stalledDuringMotion.activeMotionGapsOver2Frames, 1);
  assert.equal(stalledDuringMotion.activeMotionMaxGapMs, 180);
});

test('semantic DOM locators ({ selector, role, text, label, offset, nth }) scroll off-screen elements, drive minimum-jerk steps, and record resolved target + camera hints', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-semantic-locators-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dummyFrame = await sharp({ create: { width: 32, height: 24, channels: 3, background: '#0f172a' } }).png().toBuffer();
  const base64Frame = dummyFrame.toString('base64');

  let galleryScrolledIntoView = false;
  const locatorTrace = [];
  const mouseMoves = [];
  const typedText = [];

  const makeMockLocator = (id, getBox) => {
    const createIndexed = (nthIndex) => ({
      async waitFor({ state, timeout }) {
        locatorTrace.push({ op: 'waitFor', id, nthIndex, state, timeout });
      },
      async scrollIntoViewIfNeeded() {
        locatorTrace.push({ op: 'scrollIntoViewIfNeeded', id, nthIndex });
        if (id === 'role:button:Gallery') galleryScrolledIntoView = true;
      },
      async boundingBox() {
        return getBox(nthIndex);
      },
    });
    return {
      first: () => createIndexed(0),
      nth: (n) => createIndexed(n),
    };
  };

  const mockPage = {
    viewportSize: () => ({ width: 640, height: 360 }),
    async goto() {},
    async evaluate() { return true; },
    locator(selector) {
      locatorTrace.push({ op: 'locator', selector });
      if (selector === '.row-item') {
        return makeMockLocator('selector:.row-item', (n) => ({
          x: 200,
          y: 40 + n * 30,
          width: 100,
          height: 24,
        }));
      }
      if (selector === '#drop-slot') {
        return makeMockLocator('selector:#drop-slot', () => ({ x: 420, y: 180, width: 120, height: 60 }));
      }
      return makeMockLocator(`selector:${selector}`, () => null);
    },
    getByRole(role, opts) {
      locatorTrace.push({ op: 'getByRole', role, opts });
      if (role === 'button' && opts?.name === 'Gallery' && opts?.exact === true) {
        return makeMockLocator('role:button:Gallery', () =>
          galleryScrolledIntoView
            ? { x: 100, y: 140, width: 120, height: 40 } // scrolled into viewport -> center [160, 160]
            : { x: 100, y: 980, width: 120, height: 40 }, // initially off-screen below 360px fold!
        );
      }
      return makeMockLocator(`role:${role}`, () => null);
    },
    getByText(text, opts) {
      locatorTrace.push({ op: 'getByText', text, opts });
      if (text === 'Quick search') {
        return makeMockLocator('text:Quick search', () => ({ x: 300, y: 30, width: 140, height: 32 }));
      }
      return makeMockLocator(`text:${text}`, () => null);
    },
    getByLabel(label, opts) {
      locatorTrace.push({ op: 'getByLabel', label, opts });
      if (label === 'Filter query') {
        return makeMockLocator('label:Filter query', () => ({ x: 40, y: 36, width: 200, height: 36 }));
      }
      return makeMockLocator(`label:${label}`, () => null);
    },
    mouse: {
      async move(x, y) { mouseMoves.push([x, y]); },
      async down() {},
      async up() {},
      async wheel() {},
    },
    keyboard: {
      async press() {},
      async down() {},
      async up() {},
      async type(text) { typedText.push(text); },
    },
  };

  // Direct unit checks on resolveTargetPoint error handling
  await assert.rejects(
    resolveTargetPoint(mockPage, { role: 'button', name: 'Missing', timeout: 50 }),
    /matched no visible element/,
  );
  await assert.rejects(
    resolveTargetPoint(mockPage, { selector: '.row-item', nth: -1 }),
    /Invalid target\.nth/,
  );
  await assert.rejects(
    resolveTargetPoint(mockPage, { selector: '#a', role: 'button' }),
    /Unsupported target specification/,
  );

  const mockPw = {
    chromium: {
      async launch() {
        return {
          async newContext() {
            return {
              async newPage() { return mockPage; },
              async newCDPSession() {
                let listener = null;
                return {
                  on(ev, fn) { if (ev === 'Page.screencastFrame') listener = fn; },
                  async send(method) {
                    if (method === 'Page.captureScreenshot') return { data: base64Frame };
                    if (method === 'Page.startScreencast' && listener) {
                      listener({ data: base64Frame, metadata: { timestamp: 10.0 }, sessionId: 1 });
                      listener({ data: base64Frame, metadata: { timestamp: 10.016 }, sessionId: 2 });
                    }
                    return {};
                  },
                  async detach() {},
                };
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };

  // Reject invalid per-step camera hint before running broken choreography
  await assert.rejects(
    captureBrowserTake({
      out: join(dir, 'bad-cam'),
      captureMode: 'headless',
      playwright: mockPw,
      encodeFrames: async () => ({ width: 640, height: 360, fps: 30, duration: 0.2, frames: 6, codec: 'h264', audio: false }),
      recipe: {
        url: 'https://example.test/app',
        viewport: [640, 360],
        steps: [{ type: 'click', target: { text: 'Quick search' }, camera: { zoom: 0, target: 'invalid' } }],
      },
    }),
    /Invalid step camera hint/,
  );
  await assert.rejects(
    captureBrowserTake({
      out: join(dir, 'bad-sound'),
      captureMode: 'headless',
      playwright: mockPw,
      encodeFrames: async () => ({ width: 640, height: 360, fps: 30, duration: 0.2, frames: 6, codec: 'h264', audio: false }),
      recipe: { url: 'https://example.test/app', viewport: [640, 360], steps: [{ type: 'pause', duration: 0, sound: 'boom' }] },
    }),
    /Invalid step sound: steps\[0\]\.sound must be one of/,
  );

  const take = await captureBrowserTake({
    out: join(dir, 'locator-take'),
    captureMode: 'headless',
    playwright: mockPw,
    encodeFrames: async ({ outputFile, targetDuration, rawFrames }) => {
      await writeFile(outputFile, Buffer.from('video'));
      return {
        width: 640,
        height: 360,
        fps: 60,
        duration: targetDuration,
        frames: Math.max(1, Math.round(targetDuration * 60)),
        measuredFps: 60,
        capturedFrames: rawFrames.length,
        codec: 'h264',
        audio: false,
      };
    },
    recipe: {
      url: 'https://example.test/app',
      viewport: [640, 360],
      fps: 60,
      tail: 0.02,
      steps: [
        // 0: off-screen ARIA role locator -> scrolls into view -> [160, 160]
        {
          type: 'click',
          target: { role: 'button', name: 'Gallery', exact: true },
          moveDuration: 0.05,
          hold: 0.01,
          label: 'Open Gallery',
          camera: { zoom: 1.75, target: 'target', lead: 0.1, hold: 0.2 },
          sound: 'open',
        },
        // 1: move to text locator with offset [10, -6] -> [370 + 10, 46 - 6] = [380, 40]
        {
          type: 'move',
          target: { text: 'Quick search', exact: true, offset: [10, -6] },
          duration: 0.04,
          label: 'Hover Search',
        },
        // 2: dblclick CSS selector with nth: 2 -> y = 40 + 60 + 12 = 112, x = 250
        {
          type: 'dblclick',
          target: { selector: '.row-item', nth: 2 },
          moveDuration: 0.04,
          hold: 0.01,
          label: 'Inspect Row 2',
        },
        // 3: drag from nth: 1 ([250, 82]) to #drop-slot ([480, 210]) -> midpoint [365, 146]
        {
          type: 'drag',
          from: { selector: '.row-item', nth: 1 },
          to: { selector: '#drop-slot' },
          moveDuration: 0.03,
          duration: 0.05,
          releaseHold: 0.01,
          label: 'Drag Row',
          camera: { zoom: 1.5, target: 'target' },
        },
        // 4: wheel on #drop-slot
        {
          type: 'wheel',
          target: { selector: '#drop-slot' },
          moveDuration: 0.03,
          deltaX: 0,
          deltaY: 80,
          label: 'Wheel Slot',
        },
        // 5: gesture on #drop-slot
        {
          type: 'gesture',
          kind: 'pinch',
          target: { selector: '#drop-slot' },
          scaleFactor: 1.2,
          steps: 2,
          duration: 0.03,
          label: 'Pinch Slot',
        },
        // 6: type into label locator -> [140, 54], reset camera wide
        {
          type: 'type',
          target: { label: 'Filter query' },
          moveDuration: 0.03,
          hold: 0.01,
          delayMs: 2,
          text: 'hi',
          label: 'Type Filter',
          camera: 'wide',
        },
        // 7: a sound with no press of its own, then 8: an unlabelled key, which leaves no step marker
        { sound: { cue: 'notify', volume: 0.5 }, duration: 0.01 },
        { type: 'key', key: 'Enter' },
      ],
    },
  });

  // Off-screen Gallery button triggered scrollIntoViewIfNeeded before pointer glide
  assert.equal(galleryScrolledIntoView, true);
  assert.ok(locatorTrace.some((t) => t.op === 'scrollIntoViewIfNeeded' && t.id === 'role:button:Gallery'));
  assert.deepEqual(typedText, ['hi']);

  // Verify step events preserved exact resolved target coordinates and camera hints
  const stepEvents = take.eventTrackData.events.filter((e) => e.type === 'step');
  assert.equal(stepEvents.length, 8);
  assert.deepEqual(stepEvents[0].target, [160, 160]);
  assert.deepEqual(stepEvents[0].camera, { zoom: 1.75, target: 'target', lead: 0.1, hold: 0.2 });
  assert.deepEqual(stepEvents[1].target, [380, 40]);
  assert.deepEqual(stepEvents[2].target, [250, 112]);
  assert.deepEqual(stepEvents[3].target, [365, 146]);
  assert.deepEqual(stepEvents[3].camera, { zoom: 1.5, target: 'target' });
  assert.deepEqual(stepEvents[4].target, [480, 210]);
  assert.deepEqual(stepEvents[5].target, [480, 210]);
  assert.deepEqual(stepEvents[6].target, [140, 54]);
  assert.equal(stepEvents[6].camera, 'wide');
  assert.deepEqual([stepEvents[0].sound, stepEvents[0].interactive], ['open', true]);
  assert.deepEqual([stepEvents[7].sound, stepEvents[7].interactive], [{ cue: 'notify', volume: 0.5 }, false]);
  assert.equal('interactive' in stepEvents[1], false);
  const cues = compileAudioCues(take.eventTrackData);
  assert.equal(cues[0].cue, 'open');
  assert.equal(cues[0].t, take.eventTrackData.events.find((e) => e.type === 'pointerdown').t);
  assert.deepEqual(cues.slice(-2).map(({ cue }) => cue), ['notify', 'select']);

  // Verify real pointerdowns landed at exact resolved semantic locator coordinates
  const pointerdowns = take.eventTrackData.events.filter((e) => e.type === 'pointerdown');
  assert.deepEqual([pointerdowns[0].x, pointerdowns[0].y], [160, 160]); // Gallery click
  assert.deepEqual([pointerdowns[1].x, pointerdowns[1].y], [250, 112]); // Row 2 dblclick #1
  assert.deepEqual([pointerdowns[2].x, pointerdowns[2].y], [250, 112]); // Row 2 dblclick #2
  assert.deepEqual([pointerdowns[3].x, pointerdowns[3].y], [250, 82]); // Drag start from Row 1
  assert.deepEqual([pointerdowns[4].x, pointerdowns[4].y], [140, 54]); // Type input focus click

  // Compiles cleanly into a validated timeline with automatic step camera keyframes
  const compiled = compileTimeline({ eventTrack: take.eventTrackData });
  assert.deepEqual(validateTimeline(compiled), { ok: true, errors: [] });
  assert.ok(compiled.camera.keyframes.length >= 4);
});

test('real headless browser captures clean video take, rich event-track.json, and verifiable run.json', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-take-browser-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; width: 100%; height: 100%; background: rgb(18, 28, 45); font: 16px system-ui; overflow: hidden; user-select: none; }
  #action-btn {
    position: absolute; left: 40px; top: 30px; width: 160px; height: 70px;
    background: rgb(180, 40, 40); color: #fff; border: 0; border-radius: 8px; font-size: 16px;
  }
  #action-btn:hover { background: rgb(220, 140, 20); }
  #action-btn:active { transform: scale(0.97); }
  #card {
    position: absolute; left: 60px; top: 130px; width: 90px; height: 50px;
    background: rgb(60, 120, 220); color: #fff; display: flex; align-items: center; justify-content: center; border-radius: 6px;
  }
  #scroller {
    position: absolute; left: 40px; top: 210px; width: 560px; height: 110px;
    overflow-x: auto; overscroll-behavior-x: contain; background: rgb(35, 45, 65);
  }
  #scroller-inner {
    width: 2200px; height: 100%;
    background: repeating-linear-gradient(90deg, rgb(50, 70, 100) 0 80px, rgb(90, 130, 180) 80px 160px);
  }
  #pulse {
    position: absolute; right: 6px; bottom: 6px; width: 8px; height: 8px; border-radius: 50%;
    background: rgb(40, 80, 120);
  }
</style>
</head>
<body>
  <button id="action-btn">Activate</button>
  <div id="card">Drag</div>
  <div id="scroller"><div id="scroller-inner"></div></div>
  <div id="pulse"></div>
  <script>
    const pulseEl = document.getElementById('pulse');
    let pulseTick = 0;
    (function loop() {
      pulseTick = (pulseTick + 1) % 60;
      pulseEl.style.opacity = String(0.4 + (pulseTick / 60) * 0.5);
      requestAnimationFrame(loop);
    })();
    window.__state = { hovered: false, clicked: false, draggedTo: null, wheelEvents: 0, scrolledMax: 0, shortcut: null };
    const btn = document.getElementById('action-btn');
    btn.addEventListener('pointerenter', () => { window.__state.hovered = true; });
    btn.addEventListener('click', () => {
      window.__state.clicked = true;
      document.body.style.background = 'rgb(20, 150, 70)';
    });

    const card = document.getElementById('card');
    let dragging = false, offsetX = 0, offsetY = 0;
    card.addEventListener('pointerdown', (e) => {
      dragging = true;
      card.setPointerCapture(e.pointerId);
      const r = card.getBoundingClientRect();
      offsetX = e.clientX - r.left;
      offsetY = e.clientY - r.top;
    });
    card.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const nx = Math.round(e.clientX - offsetX);
      const ny = Math.round(e.clientY - offsetY);
      card.style.left = nx + 'px';
      card.style.top = ny + 'px';
      window.__state.draggedTo = [nx, ny];
    });
    card.addEventListener('pointerup', () => { dragging = false; });

    const scroller = document.getElementById('scroller');
    scroller.addEventListener('wheel', () => { window.__state.wheelEvents++; }, { passive: true });
    scroller.addEventListener('scroll', () => {
      window.__state.scrolledMax = Math.max(window.__state.scrolledMax, scroller.scrollLeft);
    }, { passive: true });

    window.addEventListener('keydown', (e) => {
      if (e.metaKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        window.__state.shortcut = 'Meta+k';
      }
    });
  </script>
</body>
</html>`;

  const server = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/`;

  const out = join(cwd, 'out');
  const config = {
    recipes: {
      demo: {
        source: 'browser',
        captureMode: 'headless',
        format: 'mp4',
        url,
        viewport: [640, 360],
        fps: 30,
        steps: [
          { type: 'hover', target: { role: 'button', name: 'Activate', exact: true }, duration: 0.2, label: 'hover button' },
          { type: 'click', target: { role: 'button', name: 'Activate', exact: true }, hold: 0.06, label: 'click button', camera: { zoom: 1.5, target: 'target' } },
          { type: 'drag', from: { text: 'Drag', exact: true }, to: [340, 155], duration: 0.25, label: 'drag card', camera: 'wide' },
          { type: 'wheel', target: '#scroller', deltaX: 160, deltaY: 0, phase: 'changed', label: 'wheel scroll' },
          { type: 'gesture', kind: 'scroll', target: '#scroller', deltaX: -240, deltaY: 0, duration: 0.25, settle: 0.15, label: 'trackpad scroll' },
          { type: 'key', key: 'k', modifiers: ['Meta'], action: 'press', label: 'command palette' },
          { type: 'pause', duration: 0.15 },
          {
            type: 'eval',
            eval: `
              const s = window.__state;
              if (!s.hovered) throw Error('pointer hover never triggered');
              if (!s.clicked) throw Error('button click never triggered');
              if (!s.draggedTo || s.draggedTo[0] < 250) throw Error('card drag did not move card: ' + JSON.stringify(s.draggedTo));
              if (s.wheelEvents < 1) throw Error('wheel event did not reach scroller');
              if (s.scrolledMax < 150) throw Error('scroll did not advance scroller: ' + s.scrolledMax);
              if (s.shortcut !== 'Meta+k') throw Error('Meta+k shortcut did not fire');
              if (document.getElementById('__demo_cursor')) throw Error('cursor must not be baked into DOM');
            `,
          },
        ],
      },
    },
  };

  const report = await captureRun({ config, cwd, out });
  assert.equal(report.status, 'complete');

  const entry = report.recipes.demo;
  assert.equal(entry.status, 'complete');
  assert.equal(entry.captureMode, 'headless');
  assert.equal(entry.requestedFps, 30);
  assert.equal(entry.fps, 30);
  assert.ok(entry.measuredFps > 0, `expected positive measuredFps, got ${entry.measuredFps}`);
  assert.ok(entry.capturedFrames >= 2, `expected multiple captured screencast frames, got ${entry.capturedFrames}`);
  assert.equal(entry.width, 640);
  assert.equal(entry.height, 360);
  assert.ok(entry.frames >= 30);
  assert.ok(entry.duration >= 1.0);

  // Verify video take and event-track.json files and hashes in run.json.
  const exportedVideo = join(out, entry.file);
  const takeVideo = join(out, entry.take);
  const eventTrackFile = join(out, entry.eventTrack);

  assert.equal(entry.sha256, hash(await readFile(exportedVideo)));
  assert.equal(entry.takeSha256, hash(await readFile(takeVideo)));
  assert.equal(entry.eventTrackSha256, hash(await readFile(eventTrackFile)));
  assert.equal(entry.inputs.length, 2);

  const probe = await probeVideo(exportedVideo);
  assert.deepEqual([probe.width, probe.height], [640, 360]);
  assert.equal(probe.audio, false);

  // Verify first frame (dark blue background) vs last frame (green background after real click) and no baked cursor.
  const firstPixel = execFileSync('ffmpeg', [
    '-v', 'error', '-i', exportedVideo, '-vf', 'crop=10:10:580:20,scale=1:1', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
  ]);
  const lastPixel = execFileSync('ffmpeg', [
    '-v', 'error', '-sseof', '-0.15', '-i', exportedVideo, '-vf', 'crop=10:10:580:20,scale=1:1', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
  ]);
  assert.ok(firstPixel[2] > firstPixel[1], `initial background should be dark blue, got rgb(${firstPixel[0]},${firstPixel[1]},${firstPixel[2]})`);
  assert.ok(lastPixel[1] > 110 && lastPixel[0] < 60, `final background should turn green after click, got rgb(${lastPixel[0]},${lastPixel[1]},${lastPixel[2]})`);

  // Validate Event Track v1 contents.
  const track = validateEventTrack(JSON.parse(await readFile(eventTrackFile, 'utf8')));
  assert.equal(track.version, 1);
  assert.equal(track.captureMode, 'headless');
  assert.deepEqual(track.viewport, { width: 640, height: 360, deviceScaleFactor: 1 });
  assert.equal(track.video.file, 'take.mp4');
  assert.equal(track.video.width, 640);
  assert.equal(track.video.height, 360);

  const types = new Set(track.events.map((e) => e.type));
  for (const expectedType of ['pointermove', 'pointerdown', 'pointerup', 'drag', 'wheel', 'gesture', 'key', 'step']) {
    assert.ok(types.has(expectedType), `event-track missing event type: ${expectedType}`);
  }

  // Review passes on valid manifest, and fails if event-track.json is tampered with.
  const manifest = join(out, 'run.json');
  const reviewOk = await reviewRun({ manifest });
  assert.equal(reviewOk.ok, true);

  const tampered = { ...track, events: [{ t: 2, type: 'pointermove', x: 0, y: 0 }, { t: 1, type: 'pointermove', x: 1, y: 1 }] };
  const tamperedText = JSON.stringify(tampered);
  await writeFile(eventTrackFile, tamperedText);
  const reviewHashFail = await reviewRun({ manifest });
  assert.equal(reviewHashFail.ok, false);
});

test('failed browser take closes Chromium cleanly and leaves an inspectable failed manifest', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'screen-kit-take-fail-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const pageFile = join(cwd, 'page.html');
  await writeFile(pageFile, '<!doctype html><body><p>ready</p></body>');
  const out = join(cwd, 'out');

  await assert.rejects(
    captureRun({
      cwd,
      out,
      config: {
        recipes: {
          broken: {
            source: 'browser',
            captureMode: 'headless',
            format: 'mp4',
            url: pathToFileURL(pageFile).href,
            viewport: [320, 240],
            steps: [{ type: 'click', target: '#does-not-exist' }],
          },
        },
      },
    }),
    /matched no visible element/,
  );

  const report = JSON.parse(await readFile(join(out, 'run.json'), 'utf8'));
  assert.equal(report.status, 'failed');
  assert.equal(report.recipes.broken.status, 'failed');
  assert.match(report.recipes.broken.error, /matched no visible element/);
});

test('computeSmoothSubSteps and captureBrowserTake dispatch smooth 60 Hz sine-bell sub-steps for wheel, scroll gesture, and pinch with exact total deltas', async (t) => {
  // 1. Unit checks on computeSmoothSubSteps
  const minSubSteps = computeSmoothSubSteps({ deltaX: 180, deltaY: -90, duration: 0.05 });
  assert.equal(minSubSteps.length, 12, 'short durations clamp to >= 12 smooth sub-steps');

  const halfSecSubSteps = computeSmoothSubSteps({ deltaX: -360, deltaY: 240, scaleFactor: 1.5, duration: 0.5 });
  assert.equal(halfSecSubSteps.length, 30, '0.5s at 60 Hz yields 30 sub-steps');

  const sumDx = halfSecSubSteps.reduce((acc, s) => acc + s.deltaX, 0);
  const sumDy = halfSecSubSteps.reduce((acc, s) => acc + s.deltaY, 0);
  const prodScale = halfSecSubSteps.reduce((acc, s) => acc * s.scaleFactor, 1);
  assert.ok(Math.abs(sumDx - -360) < 1e-6, `expected exact deltaX -360, got ${sumDx}`);
  assert.ok(Math.abs(sumDy - 240) < 1e-6, `expected exact deltaY 240, got ${sumDy}`);
  assert.ok(Math.abs(prodScale - 1.5) < 1e-9, `expected exact scaleFactor 1.5, got ${prodScale}`);

  // Symmetric sin(pi * u) bell velocity profile: edge steps are gentle, mid-curve step is peak
  assert.equal(halfSecSubSteps[0].weight, halfSecSubSteps.at(-1).weight);
  assert.ok(halfSecSubSteps[14].weight > halfSecSubSteps[0].weight * 5);

  // 2. Integration check through captureBrowserTake (wheel + scroll gesture + pinch + P3 video tag)
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-smooth-wheel-pinch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dummyFrame = (
    await sharp({ create: { width: 32, height: 24, channels: 3, background: '#0f172a' } }).png().toBuffer()
  ).toString('base64');

  const wheelDispatches = [];
  const cdpWheelDispatches = [];

  const mockPw = {
    chromium: {
      async launch() {
        return {
          async newContext() {
            return {
              async newPage() {
                return {
                  viewportSize: () => ({ width: 640, height: 360 }),
                  async goto() {},
                  async evaluate() { return true; },
                  mouse: {
                    async move() {},
                    async down() {},
                    async up() {},
                    async wheel(dx, dy) { wheelDispatches.push({ dx, dy }); },
                  },
                  keyboard: { async press() {}, async down() {}, async up() {} },
                };
              },
              async newCDPSession() {
                let listener = null;
                return {
                  on(ev, fn) { if (ev === 'Page.screencastFrame') listener = fn; },
                  async send(method, params) {
                    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseWheel') {
                      cdpWheelDispatches.push(params);
                    }
                    if (method === 'Page.captureScreenshot') return { data: dummyFrame };
                    if (method === 'Page.startScreencast' && listener) {
                      listener({ data: dummyFrame, metadata: { timestamp: 1.0 }, sessionId: 1 });
                      listener({ data: dummyFrame, metadata: { timestamp: 1.05 }, sessionId: 2 });
                    }
                    return {};
                  },
                  async detach() {},
                };
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };

  const captured = await captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'headless',
    playwright: mockPw,
    encodeFrames: async ({ outputFile, targetDuration, colorSpace }) => {
      await writeFile(outputFile, Buffer.from('mp4'));
      return {
        width: 640,
        height: 360,
        fps: 60,
        duration: Math.max(0.4, targetDuration),
        frames: Math.max(24, Math.round(targetDuration * 60)),
        measuredFps: 60,
        capturedFrames: 2,
        codec: 'h264',
        audio: false,
        colorSpace: colorSpace === 'p3' ? 'bt709' : 'bt709',
        colorPrimaries: colorSpace === 'p3' ? 'smpte432' : 'bt709',
        colorTransfer: colorSpace === 'p3' ? 'iec61966-2-1' : 'bt709',
      };
    },
    recipe: {
      url: 'https://example.test/smooth',
      viewport: [640, 360],
      colorSpace: 'p3',
      fps: 60,
      tail: 0.01,
      steps: [
        { type: 'wheel', x: 200, y: 180, moveDuration: 0, deltaX: 240, deltaY: -120, duration: 0.05 },
        { type: 'gesture', kind: 'scroll', x: 200, y: 180, deltaX: -300, deltaY: 60, duration: 0.05 },
        { type: 'gesture', kind: 'pinch', x: 320, y: 180, scaleFactor: 1.4, duration: 0.05 },
      ],
    },
  });

  // Wheel dispatched >= 12 smooth sub-steps summing to exact (240, -120)
  assert.equal(wheelDispatches.length, 12);
  assert.ok(Math.abs(wheelDispatches.reduce((a, d) => a + d.dx, 0) - 240) < 1e-5);
  assert.ok(Math.abs(wheelDispatches.reduce((a, d) => a + d.dy, 0) - -120) < 1e-5);

  // Scroll gesture (modifiers: 0) and pinch gesture (modifiers: 2) each dispatched 12 smooth sub-steps
  const scrollDispatches = cdpWheelDispatches.filter((d) => d.modifiers === 0);
  const pinchDispatches = cdpWheelDispatches.filter((d) => d.modifiers === 2);
  assert.equal(scrollDispatches.length, 12);
  assert.equal(pinchDispatches.length, 12);
  // Trackpad finger drag (-300, +60) maps to wheel delta (+300, -60)
  assert.ok(Math.abs(scrollDispatches.reduce((a, d) => a + d.deltaX, 0) - 300) < 1e-5);
  assert.ok(Math.abs(scrollDispatches.reduce((a, d) => a + d.deltaY, 0) - -60) < 1e-5);
  // Pinch wheel deltas reconstruct exact scaleFactor 1.4 via exp(-sum(deltaY) / 240)
  const reconstructedScale = Math.exp(-pinchDispatches.reduce((a, d) => a + d.deltaY, 0) / 240);
  assert.ok(Math.abs(reconstructedScale - 1.4) < 1e-4, `expected pinch scale 1.4, got ${reconstructedScale}`);

  // Event track records exactly 1 wheel event and 2 gesture events (no HUD pill spam) + P3 colorSpace
  assert.equal(captured.eventTrackData.video.colorSpace, 'p3');
  assert.equal(captured.eventTrackData.events.filter((e) => e.type === 'wheel').length, 1);
  assert.equal(captured.eventTrackData.events.filter((e) => e.type === 'gesture').length, 2);
});

test('validateCaptureBackend and resolveCaptureBackend default quality to tab-capture and headless to screencast', () => {
  assert.deepEqual(CAPTURE_BACKENDS, ['auto', 'tab-capture', 'screencast']);
  for (const valid of CAPTURE_BACKENDS) {
    assert.equal(validateCaptureBackend(valid), valid);
  }
  for (const invalid of [undefined, null, '', 'webrtc', 'cdp', 123, {}]) {
    assert.throws(() => validateCaptureBackend(invalid), /Invalid capture backend/);
  }

  assert.equal(resolveCaptureBackend({ captureBackend: 'auto', captureMode: 'quality' }), 'tab-capture');
  assert.equal(resolveCaptureBackend({ captureBackend: 'auto', captureMode: 'headless' }), 'screencast');
  assert.equal(resolveCaptureBackend({ captureBackend: 'screencast', captureMode: 'quality' }), 'screencast');
  assert.equal(resolveCaptureBackend({ captureBackend: 'tab-capture', captureMode: 'quality' }), 'tab-capture');
  assert.throws(
    () => resolveCaptureBackend({ captureBackend: 'tab-capture', captureMode: 'headless' }),
    /requires captureMode "quality"/,
  );
});

test('tabCaptureDropStats counts capture discards and encoder drops, not frames the page never painted (#27)', () => {
  // 117 painted frames during a take, 2 discarded by the capture, 115 delivered, 114 encoded: 3 painted frames lost.
  assert.deepEqual(tabCaptureDropStats({ sourceFrames: 117, discardedFrames: 2, deliveredFrames: 115 }, 114), {
    sourceFrames: 117,
    discardedFrames: 2,
    deliveredFrames: 115,
    encodedFrames: 114,
    droppedFrames: 3,
  });
  // A take whose page sat still for long stretches: few frames, none lost.
  assert.equal(tabCaptureDropStats({ sourceFrames: 104, discardedFrames: 0, deliveredFrames: 104 }, 104).droppedFrames, 0);
  // A packet the muxer split never counts as a negative drop.
  assert.equal(tabCaptureDropStats({ sourceFrames: 50, discardedFrames: 0, deliveredFrames: 50 }, 51).droppedFrames, 0);
  // No counters from the browser: no drop evidence, so review falls back to the gap statistics.
  assert.deepEqual(tabCaptureDropStats(null, 100), {});
  assert.deepEqual(tabCaptureDropStats({ sourceFrames: 10, discardedFrames: undefined, deliveredFrames: 10 }, 10), {});
});

test('buildBrowserLaunchArgs constructs tab-capture, insecure-origin, P3, and backgrounding flags accurately', () => {
  const args = buildBrowserLaunchArgs({
    mode: 'quality',
    backend: 'tab-capture',
    colorSpace: 'p3',
    url: 'http://192.168.1.42:6006/iframe.html',
    titleToken: 'sk-token-123',
    browserArgs: ['--force-device-scale-factor=2'],
  });
  assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
  assert.ok(args.includes('--disable-renderer-backgrounding'));
  assert.ok(args.includes('--disable-background-timer-throttling'));
  assert.ok(args.includes('--auto-select-tab-capture-source-by-title=sk-token-123'));
  assert.ok(args.includes('--enable-usermedia-screen-capturing'));
  assert.ok(args.includes('--unsafely-treat-insecure-origin-as-secure=http://192.168.1.42:6006'));
  assert.ok(args.includes('--force-color-profile=display-p3-d65'));
  assert.ok(args.includes('--force-device-scale-factor=2'));

  // Loopback HTTP and HTTPS origins do not need --unsafely-treat-insecure-origin-as-secure
  const localArgs = buildBrowserLaunchArgs({
    mode: 'quality',
    backend: 'tab-capture',
    colorSpace: 'srgb',
    url: 'http://127.0.0.1:6019/iframe.html',
    titleToken: 'sk-local',
  });
  assert.ok(!localArgs.some((a) => a.startsWith('--unsafely-treat-insecure-origin-as-secure=')));
  assert.ok(!localArgs.includes('--force-color-profile=display-p3-d65'));

  const headlessArgs = buildBrowserLaunchArgs({
    mode: 'headless',
    backend: 'screencast',
    url: 'https://example.test',
  });
  assert.deepEqual(headlessArgs, []);

  assert.throws(
    () => buildBrowserLaunchArgs({ mode: 'quality', backend: 'tab-capture' }),
    /requires a non-empty titleToken/,
  );
});

test('transcodeCapturedStream produces all-intra CFR take.mp4 with P3 tags, exact duration, and neutral dark gray RGB', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-transcode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const rawWebm = join(dir, 'raw-capture.webm');
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#121212:s=320x180:r=60:d=0.35',
    '-c:v', 'libvpx-vp9', '-b:v', '2M',
    rawWebm,
  ]);

  const packetTimes = await probeStreamPacketTimes(rawWebm);
  assert.ok(packetTimes.length >= 18, `expected >= 18 packets, got ${packetTimes.length}`);
  assert.equal(packetTimes[0], 0);

  const outMp4 = join(dir, 'take.mp4');
  const encoded = await transcodeCapturedStream({
    inputFile: rawWebm,
    framesDir: dir,
    outputFile: outMp4,
    format: 'mp4',
    fps: 60,
    targetDuration: 0.6,
    colorSpace: 'p3',
  });

  assert.equal(encoded.width, 320);
  assert.equal(encoded.height, 180);
  assert.equal(Math.round(encoded.fps), 60);
  assert.equal(encoded.frames, 36);
  assert.equal(encoded.colorPrimaries, 'smpte432');
  assert.equal(encoded.colorTransfer, 'iec61966-2-1');
  assert.equal(encoded.colorSpace, 'bt709');
  assert.equal(encoded.colorRange, 'tv');

  // Verify neutral #121212 dark gray has zero green cast (R === G === B)
  const rgb = execFileSync('ffmpeg', [
    '-v', 'error', '-i', outMp4,
    '-frames:v', '1',
    '-vf', 'format=rgb24,crop=1:1:20:20',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ]);
  assert.equal(rgb[0], rgb[1], `expected neutral R===G, got RGB(${rgb[0]},${rgb[1]},${rgb[2]})`);
  assert.equal(rgb[1], rgb[2], `expected neutral G===B, got RGB(${rgb[0]},${rgb[1]},${rgb[2]})`);
});

test('captureBrowserTake in quality mode defaults to tab-capture, aligns takeStartMs on start callback, and reports backend stats', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-mock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const trace = [];
  const exposed = new Map();
  let stoppedInPage = false;

  const mockPlaywright = {
    chromium: {
      async launch(opts) {
        trace.push({ step: 'launch', opts });
        return {
          async newContext(ctxOpts) {
            trace.push({ step: 'newContext', ctxOpts });
            return {
              async newPage() {
                return {
                  async goto(url) { trace.push({ step: 'goto', url }); },
                  async exposeFunction(name, fn) {
                    exposed.set(name, fn);
                  },
                  async evaluate(fn, arg) {
                    if (arg && typeof arg === 'object' && typeof arg.token === 'string' && arg.bps) {
                      trace.push({ step: 'tabCaptureStart', arg });
                      exposed.get('__screenKitTabCaptureStart')?.();
                      exposed.get('__screenKitTabCaptureChunk')?.(Buffer.from('mock-webm-bytes').toString('base64'));
                      return;
                    }
                    if (typeof fn === 'function' && String(fn).includes('__screenKitTabCapture')) {
                      stoppedInPage = true;
                      return;
                    }
                    return null;
                  },
                  mouse: {
                    async move() {},
                    async down() {},
                    async up() {},
                    async wheel() {},
                  },
                  keyboard: {
                    async press() {},
                    async down() {},
                    async up() {},
                    async type() {},
                  },
                };
              },
              async newCDPSession() {
                return {
                  on() {},
                  off() {},
                  async send(method) {
                    trace.push({ step: `cdp:${method}` });
                    return {};
                  },
                  async detach() {},
                };
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };

  const result = await captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'quality',
    playwright: mockPlaywright,
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    probePacketTimes: async () => [0, 0.0167, 0.0333, 0.05, 0.0667, 0.0833],
    transcodeStream: async ({ inputFile, outputFile }) => {
      const raw = await readFile(inputFile);
      assert.equal(raw.toString(), 'mock-webm-bytes');
      await writeFile(outputFile, Buffer.from('mock-mp4-bytes'));
      return {
        width: 2880,
        height: 1620,
        fps: 60,
        duration: 0.1,
        frames: 6,
        codec: 'h264',
        audio: false,
        colorSpace: 'bt709',
        colorPrimaries: 'smpte432',
        colorTransfer: 'iec61966-2-1',
        colorRange: 'tv',
        truncated: false,
      };
    },
    recipe: {
      url: 'http://127.0.0.1:6021/iframe.html',
      duration: 0.1,
      colorSpace: 'p3',
      steps: [{ type: 'pause', duration: 0.03 }],
    },
  });

  const launchCall = trace.find((e) => e.step === 'launch');
  assert.ok(launchCall.opts.args.some((a) => a.startsWith('--auto-select-tab-capture-source-by-title=screen-kit-tab-')));
  assert.ok(launchCall.opts.args.includes('--enable-usermedia-screen-capturing'));
  assert.ok(!trace.some((e) => e.step === 'cdp:Page.startScreencast'), 'must not start CDP screencast in tab-capture mode');
  assert.equal(stoppedInPage, true);

  assert.equal(result.captureMode, 'quality');
  assert.equal(result.captureBackend, 'tab-capture');
  assert.equal(result.rawCapture.backend, 'tab-capture');
  assert.equal(result.rawCapture.rawFrames, 6);
  assert.equal(result.rawCapture.gapsOver2Frames, 0);
  assert.equal(result.eventTrackData.captureBackend, 'tab-capture');
  assert.equal(result.source.captureBackend, 'tab-capture');
});

// Minimal valid 32x32 neutral #121212 H.264 Constrained Baseline L5.2 avcC + IDR AVCC slice (no B-frames).
const SAMPLE_H264_AVCC = Buffer.from('AULANP/hABVnQsA03JbARAAAAwAEAAADAMg8YM4BAAVozgIyyA==', 'base64');
const SAMPLE_H264_IDR = Buffer.from('AAAAEGWIhAS///8PRQABS58nXXg=', 'base64');

function createTabCaptureVmPlaywright({
  setupSandbox,
  trace = [],
} = {}) {
  let sandbox = null;
  const exposed = new Map();
  return {
    getSandbox: () => sandbox,
    playwright: {
      chromium: {
        async launch(opts) {
          trace.push({ step: 'launch', opts });
          return {
            async newContext(ctxOpts) {
              trace.push({ step: 'newContext', ctxOpts });
              return {
                async newPage() {
                  const baseGlobals = {
                    console,
                    setTimeout,
                    clearTimeout,
                    Promise,
                    Error,
                    TypeError,
                    RangeError,
                    Uint8Array,
                    Int8Array,
                    Int16Array,
                    Uint16Array,
                    Int32Array,
                    Uint32Array,
                    ArrayBuffer,
                    DataView,
                    BigInt,
                    TextEncoder,
                    ReadableStream,
                    Date,
                    Math,
                    Number,
                    String,
                    Array,
                    Object,
                    Map,
                    Set,
                    btoa: (binary) => Buffer.from(binary, 'binary').toString('base64'),
                    document: { title: 'initial-title' },
                  };
                  sandbox = vm.createContext(baseGlobals);
                  sandbox.window = sandbox;
                  sandbox.globalThis = sandbox;
                  setupSandbox?.(sandbox);

                  return {
                    async goto(url) { trace.push({ step: 'goto', url }); },
                    async exposeFunction(name, fn) {
                      exposed.set(name, fn);
                      sandbox[name] = fn;
                    },
                    async evaluate(fn, arg) {
                      if (arg && typeof arg === 'object' && 'sel' in arg && 'limit' in arg) {
                        return true;
                      }
                      if (typeof fn === 'function') {
                        const compiled = vm.runInContext(`(${fn.toString()})`, sandbox);
                        return await compiled(arg);
                      }
                      return null;
                    },
                    mouse: {
                      async move() {},
                      async down() {},
                      async up() {},
                      async wheel() {},
                    },
                    keyboard: {
                      async press() {},
                      async down() {},
                      async up() {},
                      async type() {},
                    },
                  };
                },
                async newCDPSession() {
                  return {
                    on() {},
                    off() {},
                    async send() { return {}; },
                    async detach() {},
                  };
                },
                async close() {},
              };
            },
            async close() {},
          };
        },
      },
    },
  };
}

test('tab-capture WebCodecs pipeline handles fast producer / slow encoder with spill queue, GPU RGBA P3 fallback, <= 4 live Viz frames, and exact VFR Matroska timestamps (#30)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-webcodecs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 28 frames at 5 ms intervals (200 fps): first 14 planar I420 (with 16-px padded codedHeight),
  // next 14 format === null GPU IOSurface textures requiring RGBA copyTo with Display P3 colorSpace.
  const TOTAL_FRAMES = 28;
  const FRAME_INTERVAL_MS = 5;
  const ENCODE_TIME_MS = 25;
  const BASE_TS_US = 5_000_000;

  let liveCapturerFrames = 0;
  let maxLiveCapturerFrames = 0;
  let copyToCount = 0;
  let rgbaCopyCount = 0;
  let maxEncodeQueueSize = 0;
  let configuredEncoder = null;
  const seenSpillColorSpaces = [];
  const encodedTimestampsUs = [];
  const expectedPtsSec = [];
  let savedMkvCopy = null;

  const stats = { totalFrames: 10, discardedFrames: 0, deliveredFrames: 10 };
  let streamController = null;
  let producerTimer = null;
  let trackStopped = false;

  const { playwright: mockPlaywright } = createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      // Ref-counted Viz buffer pool tracker: tracks both open JS handles and frames held inside encoder.
      class MockVideoFrame {
        constructor(source, init = {}) {
          this._closed = false;
          if (source instanceof MockVideoFrame) {
            this._vizPool = source._vizPool;
            if (this._vizPool) this._vizPool.refs += 1;
            this.format = source.format;
            this.codedWidth = source.codedWidth;
            this.codedHeight = source.codedHeight;
            this.displayWidth = source.displayWidth;
            this.displayHeight = source.displayHeight;
            this.visibleRect = source.visibleRect ? { ...source.visibleRect } : null;
            this.colorSpace = source.colorSpace ? { ...source.colorSpace } : null;
            this.timestamp = init.timestamp ?? source.timestamp;
          } else if (source instanceof Uint8Array || ArrayBuffer.isView(source)) {
            this._vizPool = null; // RAM-backed spill frame — zero Viz slots held
            this.format = init.format;
            this.codedWidth = init.codedWidth;
            this.codedHeight = init.codedHeight;
            this.displayWidth = init.displayWidth ?? init.codedWidth;
            this.displayHeight = init.displayHeight ?? init.codedHeight;
            this.visibleRect = init.visibleRect ?? { x: 0, y: 0, width: init.codedWidth, height: init.codedHeight };
            this.colorSpace = init.colorSpace ?? null;
            this.timestamp = init.timestamp ?? 0;
            if (init.format === 'I420') {
              seenSpillColorSpaces.push(init.colorSpace);
            }
          } else {
            // Fresh capturer frame from Viz buffer pool
            this._vizPool = { refs: 1, released: false };
            liveCapturerFrames += 1;
            if (liveCapturerFrames > maxLiveCapturerFrames) {
              maxLiveCapturerFrames = liveCapturerFrames;
            }
            this.format = source.format;
            this.codedWidth = source.codedWidth;
            this.codedHeight = source.codedHeight;
            this.displayWidth = source.displayWidth ?? source.visibleRect.width;
            this.displayHeight = source.displayHeight ?? source.visibleRect.height;
            this.visibleRect = { ...source.visibleRect };
            this.colorSpace = source.colorSpace ?? null;
            this.timestamp = source.timestamp;
          }
        }

        allocationSize(opts) {
          const w = this.visibleRect?.width ?? this.codedWidth;
          const h = this.visibleRect?.height ?? this.codedHeight;
          const fmt = opts?.format ?? this.format;
          if (fmt === 'RGBA') return w * h * 4;
          return Math.ceil(w * h * 1.5);
        }

        async copyTo(dest, opts) {
          copyToCount += 1;
          const fmt = opts?.format ?? this.format;
          if (fmt === 'RGBA') rgbaCopyCount += 1;
          const w = this.visibleRect?.width ?? this.codedWidth;
          const h = this.visibleRect?.height ?? this.codedHeight;
          const needed = this.allocationSize(opts);
          if (dest.byteLength < needed) throw new TypeError('copyTo destination too small');
          await new Promise((r) => setTimeout(r, 1));
          if (fmt === 'RGBA') {
            return [{ offset: 0, stride: w * 4 }];
          }
          return [
            { offset: 0, stride: w },
            { offset: w * h, stride: w / 2 },
            { offset: w * h + (w * h) / 4, stride: w / 2 },
          ];
        }

        close() {
          if (this._closed) return;
          this._closed = true;
          if (this._vizPool) {
            this._vizPool.refs -= 1;
            if (this._vizPool.refs === 0 && !this._vizPool.released) {
              this._vizPool.released = true;
              liveCapturerFrames -= 1;
            }
          }
        }
      }

      class MockVideoEncoder {
        constructor({ output, error }) {
          this._output = output;
          this._error = error;
          this.state = 'unconfigured';
          this.encodeQueueSize = 0;
          this.ondequeue = null;
          this._queue = [];
          this._draining = false;
          this._flushWaiters = [];
          this._emittedConfig = false;
        }

        static async isConfigSupported(cfg) {
          return { supported: cfg.codec === 'avc1.420034' || cfg.codec === 'vp09.00.10.08' || cfg.codec === 'vp8', config: cfg };
        }

        configure(cfg) {
          configuredEncoder = cfg;
          this.state = 'configured';
        }

        encode(vf, opts = {}) {
          if (this.state !== 'configured') throw new Error('encoder not configured');
          // Retain Viz pool ref until encoder finishes this frame
          const vizPool = vf._vizPool;
          if (vizPool) vizPool.refs += 1;
          this.encodeQueueSize += 1;
          if (this.encodeQueueSize > maxEncodeQueueSize) {
            maxEncodeQueueSize = this.encodeQueueSize;
          }
          this._queue.push({
            timestamp: vf.timestamp,
            keyFrame: Boolean(opts.keyFrame),
            vizPool,
          });
          if (!this._draining) this._runQueue();
        }

        _runQueue() {
          this._draining = true;
          const next = () => {
            if (this.state === 'closed') {
              while (this._queue.length > 0) {
                const dropped = this._queue.shift();
                if (dropped.vizPool) {
                  dropped.vizPool.refs -= 1;
                  if (dropped.vizPool.refs === 0 && !dropped.vizPool.released) {
                    dropped.vizPool.released = true;
                    liveCapturerFrames -= 1;
                  }
                }
              }
              this._draining = false;
              return;
            }
            const job = this._queue.shift();
            if (!job) {
              this._draining = false;
              while (this._flushWaiters.length > 0) this._flushWaiters.shift()();
              return;
            }
            setTimeout(() => {
              if (this.state === 'closed') {
                if (job.vizPool) {
                  job.vizPool.refs -= 1;
                  if (job.vizPool.refs === 0 && !job.vizPool.released) {
                    job.vizPool.released = true;
                    liveCapturerFrames -= 1;
                  }
                }
                next();
                return;
              }
              this.encodeQueueSize = Math.max(0, this.encodeQueueSize - 1);
              if (job.vizPool) {
                job.vizPool.refs -= 1;
                if (job.vizPool.refs === 0 && !job.vizPool.released) {
                  job.vizPool.released = true;
                  liveCapturerFrames -= 1;
                }
              }
              encodedTimestampsUs.push(job.timestamp);
              const payload = new Uint8Array(SAMPLE_H264_IDR);
              const chunk = {
                type: 'key',
                timestamp: job.timestamp,
                duration: FRAME_INTERVAL_MS * 1000,
                byteLength: payload.byteLength,
                copyTo(dest) {
                  new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength).set(payload);
                },
              };
              const metadata = !this._emittedConfig
                ? {
                    decoderConfig: {
                      codec: configuredEncoder.codec,
                      codedWidth: configuredEncoder.width,
                      codedHeight: configuredEncoder.height,
                      description: new Uint8Array(SAMPLE_H264_AVCC),
                    },
                  }
                : undefined;
              this._emittedConfig = true;
              this._output(chunk, metadata);
              this.ondequeue?.();
              next();
            }, ENCODE_TIME_MS);
          };
          next();
        }

        flush() {
          if (!this._draining && this._queue.length === 0) return Promise.resolve();
          return new Promise((done) => this._flushWaiters.push(done));
        }

        close() {
          this.state = 'closed';
          while (this._flushWaiters.length > 0) this._flushWaiters.shift()();
        }
      }

      class MockMediaStreamTrackProcessor {
        constructor({ track, maxBufferSize }) {
          this.track = track;
          this.maxBufferSize = maxBufferSize;
          let emitted = 0;
          this.readable = new ReadableStream({
            start(controller) {
              streamController = controller;
              const emitOne = () => {
                if (trackStopped || emitted >= TOTAL_FRAMES) {
                  if (producerTimer) {
                    clearInterval(producerTimer);
                    producerTimer = null;
                  }
                  return;
                }
                const idx = emitted++;
                // Variable frame-rate intervals: mostly 5ms, plus one 40ms pause at frame 10
                const offsetUs = idx * FRAME_INTERVAL_MS * 1000 + (idx >= 10 ? 35_000 : 0);
                expectedPtsSec.push(offsetUs / 1_000_000);
                stats.totalFrames += 1;
                stats.deliveredFrames += 1;
                const isGpu = idx >= 14;
                controller.enqueue(new MockVideoFrame({
                  format: isGpu ? null : 'I420',
                  codedWidth: 32,
                  codedHeight: 48, // intentionally larger than visibleRect.height (32) to verify visibleRect copy sizing
                  visibleRect: { x: 0, y: 0, width: 32, height: 32 },
                  colorSpace: isGpu ? null : { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
                  timestamp: BASE_TS_US + offsetUs,
                }));
              };
              emitOne();
              producerTimer = setInterval(emitOne, FRAME_INTERVAL_MS);
            },
          });
        }
      }

      const track = {
        stats,
        stop() {
          trackStopped = true;
          if (producerTimer) {
            clearInterval(producerTimer);
            producerTimer = null;
          }
          try { streamController?.close(); } catch {}
        },
      };

      sb.VideoFrame = MockVideoFrame;
      sb.VideoEncoder = MockVideoEncoder;
      sb.MediaStreamTrackProcessor = MockMediaStreamTrackProcessor;
      sb.navigator = {
        mediaDevices: {
          async getDisplayMedia() {
            return {
              getVideoTracks: () => [track],
              getTracks: () => [track],
            };
          },
        },
      };
    },
  });

  const result = await captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'quality',
    playwright: mockPlaywright,
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    transcodeStream: async ({ inputFile, outputFile }) => {
      assert.ok(inputFile.endsWith('.mkv'), `expected Matroska inputFile, got ${inputFile}`);
      savedMkvCopy = join(dir, 'saved-raw.mkv');
      await writeFile(savedMkvCopy, await readFile(inputFile));
      await writeFile(outputFile, Buffer.from('mock-mp4-bytes'));
      return {
        width: 32,
        height: 32,
        fps: 60,
        duration: 0.3,
        frames: 18,
        codec: 'h264',
        audio: false,
        colorSpace: 'bt709',
        colorPrimaries: 'smpte432',
        colorTransfer: 'iec61966-2-1',
        colorRange: 'tv',
        truncated: false,
      };
    },
    recipe: {
      url: 'http://127.0.0.1:6021/iframe.html',
      viewport: [16, 16],
      deviceScaleFactor: 2,
      colorSpace: 'p3',
      duration: 0.2,
      steps: [{ type: 'pause', duration: 0.18 }],
    },
  });

  // 1. Encoder selected AVC Constrained Baseline with quality latencyMode and no-preference HW accel
  assert.equal(configuredEncoder.codec, 'avc1.420034');
  assert.equal(configuredEncoder.latencyMode, 'quality');
  assert.equal(configuredEncoder.hardwareAcceleration, 'no-preference');
  assert.equal(configuredEncoder.avc?.format, 'avc');
  assert.equal(configuredEncoder.width, 32);
  assert.equal(configuredEncoder.height, 32);

  // 2. Two-tier backpressure engaged spill queue (converting GPU format === null RGBA copies to uniform I420 matching Frame 0) while capping Viz frames <= 4
  assert.ok(copyToCount >= 14, `expected spill copyTo to handle backpressure, got ${copyToCount}`);
  assert.equal(rgbaCopyCount, 14, 'all 14 GPU format===null frames must copy as RGBA');
  assert.ok(maxEncodeQueueSize <= 3, `expected encoder in-flight queue <= 3, got ${maxEncodeQueueSize}`);
  assert.ok(maxLiveCapturerFrames <= 4, `expected <= 4 live Viz capturer frames, got ${maxLiveCapturerFrames}`);
  assert.equal(liveCapturerFrames, 0, 'all Viz capturer frames must be closed after teardown');
  assert.equal(encodedTimestampsUs.length, TOTAL_FRAMES);
  assert.ok(seenSpillColorSpaces.length >= 14, `expected >= 14 spilled I420 frames, got ${seenSpillColorSpaces.length}`);
  assert.deepEqual({ ...seenSpillColorSpaces.at(-1) }, {
    primaries: 'bt709',
    transfer: 'bt709',
    matrix: 'bt709',
    fullRange: false,
  });

  // 3. Zero drops: every delivered frame was encoded and probed from real Matroska packets
  assert.equal(result.rawCapture.sourceFrames, TOTAL_FRAMES);
  assert.equal(result.rawCapture.deliveredFrames, TOTAL_FRAMES);
  assert.equal(result.rawCapture.encodedFrames, TOTAL_FRAMES);
  assert.equal(result.rawCapture.discardedFrames, 0);
  assert.equal(result.rawCapture.droppedFrames, 0);

  // 4. Real ffprobe (`probeStreamPacketTimes`) and ffmpeg decode verify the streaming Matroska container
  const probedPts = await probeStreamPacketTimes(savedMkvCopy);
  assert.equal(probedPts.length, TOTAL_FRAMES);
  assert.equal(probedPts[0], 0);
  for (let i = 0; i < TOTAL_FRAMES; i += 1) {
    assert.ok(
      Math.abs(probedPts[i] - expectedPtsSec[i]) < 1e-5,
      `frame ${i} pts mismatch: got ${probedPts[i]}, expected ${expectedPtsSec[i]}`,
    );
    if (i > 0) {
      assert.ok(probedPts[i] > probedPts[i - 1], `strictly monotonic pts at frame ${i}`);
    }
  }
  const mkvProbe = await probeVideo(savedMkvCopy);
  assert.equal(mkvProbe.codec, 'h264');
  assert.equal(mkvProbe.width, 32);
  assert.equal(mkvProbe.height, 32);
  assert.equal(mkvProbe.frames, TOTAL_FRAMES);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', savedMkvCopy, '-r', '1000', '-c:v', 'rawvideo', '-f', 'null', '-']);
  const firstFramePng = execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-i', savedMkvCopy,
    '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-',
  ]);
  const { data: px } = await sharp(firstFramePng).raw().toBuffer({ resolveWithObject: true });
  assert.equal(px[0], px[1], `decoded Matroska neutral gray R===G, got RGB(${px[0]},${px[1]},${px[2]})`);
  assert.equal(px[1], px[2], `decoded Matroska neutral gray G===B, got RGB(${px[0]},${px[1]},${px[2]})`);
});

test('transcodeCapturedStream transcodes WebCodecs Matroska capture to all-intra CFR take.mp4 with P3 tags and neutral dark gray RGB (#30)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-mkv-transcode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stats = { totalFrames: 0, discardedFrames: 0, deliveredFrames: 0 };
  let streamController = null;
  const { playwright: mockPlaywright } = createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      class SimpleFrame {
        constructor(src, init = {}) {
          this.format = 'I420';
          this.codedWidth = 32;
          this.codedHeight = 32;
          this.displayWidth = 32;
          this.displayHeight = 32;
          this.visibleRect = { x: 0, y: 0, width: 32, height: 32 };
          this.timestamp = init.timestamp ?? src.timestamp ?? 0;
        }
        allocationSize() { return 32 * 32 * 2; }
        async copyTo() { return [{ offset: 0, stride: 32 }]; }
        close() {}
      }
      class FastEncoder {
        constructor({ output }) {
          this._output = output;
          this.state = 'unconfigured';
          this.encodeQueueSize = 0;
          this.ondequeue = null;
          this._first = true;
        }
        static async isConfigSupported(cfg) { return { supported: cfg.codec === 'avc1.420034', config: cfg }; }
        configure() { this.state = 'configured'; }
        encode(vf) {
          const payload = new Uint8Array(SAMPLE_H264_IDR);
          const isFirst = this._first;
          this._first = false;
          this._output(
            {
              type: 'key',
              timestamp: vf.timestamp,
              byteLength: payload.byteLength,
              copyTo(dest) { new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength).set(payload); },
            },
            isFirst ? { decoderConfig: { codec: 'avc1.420034', codedWidth: 32, codedHeight: 32, description: new Uint8Array(SAMPLE_H264_AVCC) } } : undefined,
          );
        }
        flush() { return Promise.resolve(); }
        close() { this.state = 'closed'; }
      }
      class BurstProcessor {
        constructor() {
          this.readable = new ReadableStream({
            start(controller) {
              streamController = controller;
              for (let i = 0; i < 12; i += 1) {
                stats.totalFrames += 1;
                stats.deliveredFrames += 1;
                controller.enqueue(new SimpleFrame({ timestamp: 2_000_000 + i * 16_667 }));
              }
            },
          });
        }
      }
      const track = { stats, stop() { try { streamController?.close(); } catch {} } };
      sb.VideoFrame = SimpleFrame;
      sb.VideoEncoder = FastEncoder;
      sb.MediaStreamTrackProcessor = BurstProcessor;
      sb.navigator = {
        mediaDevices: {
          async getDisplayMedia() { return { getVideoTracks: () => [track], getTracks: () => [track] }; },
        },
      };
    },
  });

  const result = await captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'quality',
    playwright: mockPlaywright,
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    recipe: {
      url: 'http://127.0.0.1:6021/',
      viewport: [16, 16],
      deviceScaleFactor: 2,
      colorSpace: 'p3',
      fps: 60,
      duration: 0.2,
      steps: [{ type: 'pause', duration: 0.05 }],
    },
  });

  assert.equal(result.rawCapture.droppedFrames, 0);
  assert.equal(result.rawCapture.encodedFrames, 12);
  assert.equal(result.colorPrimaries, 'smpte432');
  assert.equal(result.colorTransfer, 'iec61966-2-1');
  assert.equal(result.colorSpace, 'bt709');
  assert.equal(result.colorRange, 'tv');
  const rgb = execFileSync('ffmpeg', [
    '-v', 'error', '-i', result.file,
    '-frames:v', '1',
    '-vf', 'format=rgb24,crop=1:1:16:16',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-',
  ]);
  assert.equal(rgb[0], rgb[1], `expected neutral R===G, got RGB(${rgb[0]},${rgb[1]},${rgb[2]})`);
  assert.equal(rgb[1], rgb[2], `expected neutral G===B, got RGB(${rgb[0]},${rgb[1]},${rgb[2]})`);
});

test('tab-capture reads frame counters after stop/flush in both MediaRecorder fallback and WebCodecs so mid-take drops are not hidden (#28)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-span-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Subcase A: MediaRecorder fallback (VideoEncoder / MediaStreamTrackProcessor absent).
  // 10 frames delivered before stop, 1 dropped mid-take (9 encoded so far); during recorder.stop() flush,
  // 2 more frames are delivered (total 12) and flushed (total 11 encoded). Pre-stop stats reading saw 10 vs 11
  // and hid the drop (0); post-stop reading sees 12 vs 11 and reports droppedFrames === 1.
  const mrStats = { totalFrames: 5, discardedFrames: 0, deliveredFrames: 5 };
  let mrTrackStopped = false;
  const { playwright: mrPlaywright } = createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      class MockBlob {
        constructor(buf) { this._buf = buf; this.size = buf.byteLength; }
        async arrayBuffer() { return this._buf.buffer.slice(this._buf.byteOffset, this._buf.byteOffset + this._buf.byteLength); }
      }
      class MockMediaRecorder {
        constructor(stream) {
          this.stream = stream;
          this.state = 'inactive';
          this._listeners = new Map();
          this.ondataavailable = null;
        }
        static isTypeSupported(mime) { return mime === 'video/webm'; }
        addEventListener(ev, fn) {
          const list = this._listeners.get(ev) ?? [];
          list.push(fn);
          this._listeners.set(ev, list);
        }
        _emit(ev, payload) {
          for (const fn of this._listeners.get(ev) ?? []) fn(payload);
        }
        start() {
          this.state = 'recording';
          setTimeout(() => {
            this._emit('start');
            // 10 frames delivered during recording (1 will be dropped by encoder)
            mrStats.totalFrames += 10;
            mrStats.deliveredFrames += 10;
            this.ondataavailable?.({ data: new MockBlob(Buffer.from('chunk-1')) });
          }, 5);
        }
        stop() {
          this.state = 'inactive';
          setTimeout(() => {
            // 2 more frames delivered while stop() flushes before 'stop' fires
            mrStats.totalFrames += 2;
            mrStats.deliveredFrames += 2;
            this.ondataavailable?.({ data: new MockBlob(Buffer.from('chunk-2')) });
            this._emit('stop');
          }, 10);
        }
      }
      const track = {
        stats: mrStats,
        stop() { mrTrackStopped = true; },
      };
      sb.MediaRecorder = MockMediaRecorder;
      sb.navigator = {
        mediaDevices: {
          async getDisplayMedia() {
            return { getVideoTracks: () => [track], getTracks: () => [track] };
          },
        },
      };
    },
  });

  const mrResult = await captureBrowserTake({
    out: join(dir, 'mr-take'),
    captureMode: 'quality',
    playwright: mrPlaywright,
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    // 11 encoded packets total (12 delivered - 1 mid-take drop)
    probePacketTimes: async () => Array.from({ length: 11 }, (_, i) => Number((i * 0.016).toFixed(4))),
    transcodeStream: async ({ outputFile }) => {
      await writeFile(outputFile, Buffer.from('mp4'));
      return { width: 640, height: 360, fps: 60, duration: 0.2, frames: 12, codec: 'h264', audio: false, truncated: false };
    },
    recipe: { url: 'http://127.0.0.1:6021/', viewport: [640, 360], deviceScaleFactor: 1, duration: 0.05, steps: [{ type: 'pause', duration: 0.03 }] },
  });

  assert.equal(mrTrackStopped, true);
  assert.equal(mrResult.rawCapture.sourceFrames, 12);
  assert.equal(mrResult.rawCapture.deliveredFrames, 12);
  assert.equal(mrResult.rawCapture.encodedFrames, 11);
  assert.equal(mrResult.rawCapture.droppedFrames, 1);

  // Subcase B: WebCodecs path with 12 delivered frames, 1 mid-take encoder drop, and 2 flushed during encoder.flush().
  const wcStats = { totalFrames: 3, discardedFrames: 0, deliveredFrames: 3 };
  let wcStreamController = null;
  let wcTrackStopped = false;
  const { playwright: wcPlaywright } = createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      class SimpleVideoFrame {
        constructor(src, init = {}) {
          this.format = src.format ?? init.format ?? 'I420';
          this.codedWidth = src.codedWidth ?? init.codedWidth ?? 32;
          this.codedHeight = src.codedHeight ?? init.codedHeight ?? 32;
          this.displayWidth = 32;
          this.displayHeight = 32;
          this.visibleRect = { x: 0, y: 0, width: 32, height: 32 };
          this.timestamp = init.timestamp ?? src.timestamp ?? 0;
        }
        allocationSize() { return 32 * 32 * 2; }
        async copyTo() { return [{ offset: 0, stride: 32 }]; }
        close() {}
      }
      class DroppingVideoEncoder {
        constructor({ output }) {
          this._output = output;
          this.state = 'unconfigured';
          this.encodeQueueSize = 0;
          this.ondequeue = null;
          this._buffered = [];
          this._count = 0;
        }
        static async isConfigSupported(cfg) { return { supported: true, config: cfg }; }
        configure() { this.state = 'configured'; }
        encode(vf) {
          const idx = this._count++;
          if (idx === 4) return; // Simulate 1 mid-take encoder drop
          if (idx >= 10) {
            // Hold final 2 frames until flush()
            this.encodeQueueSize += 1;
            this._buffered.push(vf.timestamp);
            return;
          }
          this._emit(vf.timestamp, idx === 0);
        }
        _emit(ts, isFirst) {
          const payload = new Uint8Array(SAMPLE_H264_IDR);
          this._output(
            {
              type: 'key',
              timestamp: ts,
              byteLength: payload.byteLength,
              copyTo(dest) { new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength).set(payload); },
            },
            isFirst ? { decoderConfig: { codec: 'avc1.420034', codedWidth: 32, codedHeight: 32, description: new Uint8Array(SAMPLE_H264_AVCC) } } : undefined,
          );
        }
        async flush() {
          await new Promise((r) => setTimeout(r, 10));
          for (const ts of this._buffered) {
            this.encodeQueueSize = Math.max(0, this.encodeQueueSize - 1);
            this._emit(ts, false);
          }
          this._buffered.length = 0;
        }
        close() { this.state = 'closed'; }
      }
      class SimpleProcessor {
        constructor() {
          this.readable = new ReadableStream({
            start(controller) {
              wcStreamController = controller;
              for (let i = 0; i < 12; i += 1) {
                wcStats.totalFrames += 1;
                wcStats.deliveredFrames += 1;
                controller.enqueue(new SimpleVideoFrame({ timestamp: 1000 + i * 16_000 }));
              }
            },
          });
        }
      }
      const track = {
        stats: wcStats,
        stop() {
          wcTrackStopped = true;
          try { wcStreamController?.close(); } catch {}
        },
      };
      sb.VideoFrame = SimpleVideoFrame;
      sb.VideoEncoder = DroppingVideoEncoder;
      sb.MediaStreamTrackProcessor = SimpleProcessor;
      sb.navigator = {
        mediaDevices: {
          async getDisplayMedia() {
            return { getVideoTracks: () => [track], getTracks: () => [track] };
          },
        },
      };
    },
  });

  const wcResult = await captureBrowserTake({
    out: join(dir, 'wc-take'),
    captureMode: 'quality',
    playwright: wcPlaywright,
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    transcodeStream: async ({ outputFile }) => {
      await writeFile(outputFile, Buffer.from('mp4'));
      return { width: 32, height: 32, fps: 60, duration: 0.2, frames: 12, codec: 'h264', audio: false, truncated: false };
    },
    recipe: { url: 'http://127.0.0.1:6021/', viewport: [16, 16], duration: 0.05, steps: [{ type: 'pause', duration: 0.02 }] },
  });

  assert.equal(wcTrackStopped, true);
  assert.equal(wcResult.rawCapture.sourceFrames, 12);
  assert.equal(wcResult.rawCapture.deliveredFrames, 12);
  assert.equal(wcResult.rawCapture.encodedFrames, 11);
  assert.equal(wcResult.rawCapture.droppedFrames, 1);
});

test('tab-capture WebCodecs falls back to VP9 for odd dimensions and cleans up encoder, reader, and tracks on abort (#30)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-odd-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Odd dimensions (641x361) skip avc1.420034 and configure vp09.00.10.08
  const probedCodecs = [];
  let chosenCodec = null;
  let abortedEncoderClosed = false;
  let abortedTrackStopped = false;
  let abortedReaderCancelled = false;

  const ac = new AbortController();
  const { playwright: abortPlaywright } = createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      class OddFrame {
        constructor(src, init = {}) {
          this.format = 'I420';
          this.codedWidth = 641;
          this.codedHeight = 361;
          this.displayWidth = 641;
          this.displayHeight = 361;
          this.visibleRect = { x: 0, y: 0, width: 641, height: 361 };
          this.timestamp = init.timestamp ?? src.timestamp ?? 0;
        }
        allocationSize() { return 641 * 361 * 2; }
        async copyTo() { return [{ offset: 0, stride: 641 }]; }
        close() {}
      }
      class SlowEncoder {
        constructor() {
          this.state = 'unconfigured';
          this.encodeQueueSize = 0;
          this.ondequeue = null;
        }
        static async isConfigSupported(cfg) {
          probedCodecs.push(cfg.codec);
          return { supported: cfg.codec === 'vp09.00.10.08', config: cfg };
        }
        configure(cfg) {
          chosenCodec = cfg.codec;
          this.state = 'configured';
        }
        encode() {
          this.encodeQueueSize += 1;
        }
        flush() { return Promise.resolve(); }
        close() {
          this.state = 'closed';
          abortedEncoderClosed = true;
        }
      }
      class HangingProcessor {
        constructor() {
          this.readable = new ReadableStream({
            start(controller) {
              for (let i = 0; i < 6; i += 1) {
                controller.enqueue(new OddFrame({ timestamp: i * 10_000 }));
              }
            },
            cancel() {
              abortedReaderCancelled = true;
            },
          });
        }
      }
      const track = {
        stats: { totalFrames: 6, discardedFrames: 0, deliveredFrames: 6 },
        stop() { abortedTrackStopped = true; },
      };
      sb.VideoFrame = OddFrame;
      sb.VideoEncoder = SlowEncoder;
      sb.MediaStreamTrackProcessor = HangingProcessor;
      sb.navigator = {
        mediaDevices: {
          async getDisplayMedia() {
            return { getVideoTracks: () => [track], getTracks: () => [track] };
          },
        },
      };
    },
  });

  setTimeout(() => ac.abort('test abort'), 40);
  await assert.rejects(
    captureBrowserTake({
      out: join(dir, 'aborted'),
      captureMode: 'quality',
      playwright: abortPlaywright,
      focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
      signal: ac.signal,
      recipe: { url: 'http://127.0.0.1:6021/', viewport: [641, 361], deviceScaleFactor: 1, duration: 2, steps: [{ type: 'pause', duration: 1 }] },
    }),
    (err) => err?.name === 'AbortError',
  );

  assert.ok(!probedCodecs.includes('avc1.420034'), 'odd dimensions must skip avc1.420034');
  assert.equal(chosenCodec, 'vp09.00.10.08');
  assert.equal(abortedEncoderClosed, true);
  assert.equal(abortedTrackStopped, true);
  assert.equal(abortedReaderCancelled, true);
});

test('tab-capture WebCodecs Matroska Colour and uniform spill color space keep AVC, VP9 P3, and VP8 pixels accurate in live Chromium (#30)', async (t) => {
  const { chromium } = await import('playwright-core');
  const { existsSync } = await import('node:fs');
  const execPath = chromium.executablePath();
  if (!execPath || !existsSync(execPath)) {
    t.skip('Chromium binary not installed');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-live-color-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close().catch(() => {}));

  const runLiveScenario = async ({ scenarioName, colorSpace = 'srgb', setupPage }) => {
    const context = await browser.newContext({ viewport: { width: 64, height: 64 }, deviceScaleFactor: 1 });
    try {
      const page = await context.newPage();
      await page.route('https://localhost/**', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>live-color</title>' }),
      );
      await page.goto('https://localhost/live-color');
      await page.evaluate(setupPage);

      let savedMkv = null;
      const wrappedPlaywright = {
        chromium: {
          async launch() {
            return {
              async newContext() {
                return {
                  async newPage() {
                    return {
                      goto: async () => {},
                      exposeFunction: (name, fn) => page.exposeFunction(name, fn),
                      evaluate: (fn, arg) => {
                        if (arg && typeof arg === 'object' && 'sel' in arg && 'limit' in arg) return true;
                        return page.evaluate(fn, arg);
                      },
                      mouse: { async move() {}, async down() {}, async up() {}, async wheel() {} },
                      keyboard: { async press() {}, async down() {}, async up() {}, async type() {} },
                    };
                  },
                  async newCDPSession() {
                    return { on() {}, off() {}, async send() { return {}; }, async detach() {} };
                  },
                  async close() {},
                };
              },
              async close() {},
            };
          },
        },
      };

      await captureBrowserTake({
        out: join(dir, scenarioName),
        captureMode: 'quality',
        playwright: wrappedPlaywright,
        focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
        transcodeStream: async ({ inputFile, outputFile }) => {
          savedMkv = join(dir, `${scenarioName}.mkv`);
          await writeFile(savedMkv, await readFile(inputFile));
          await writeFile(outputFile, Buffer.from('mock-mp4'));
          return { width: 64, height: 64, fps: 60, duration: 0.1, frames: 2, codec: 'h264', audio: false, truncated: false };
        },
        recipe: {
          url: 'https://localhost/live-color',
          viewport: [64, 64],
          deviceScaleFactor: 1,
          colorSpace,
          duration: 0.08,
          steps: [{ type: 'pause', duration: 0.04 }],
        },
      });
      return savedMkv;
    } finally {
      await context.close();
    }
  };

  // F1: Live Chromium avc1.420034 mixing TV-range I420 #121212 Frame 0 with spilled GPU/RGBA #121212 frames.
  const avcMkv = await runLiveScenario({
    scenarioName: 'f1-avc-mixed',
    colorSpace: 'srgb',
    setupPage: () => {
      const w = 64;
      const h = 64;
      const NativeVideoEncoder = window.VideoEncoder;
      const NativeVideoFrame = window.VideoFrame;

      // Wrap encode() to report encodeQueueSize === 3 briefly after Frame 0 so Frame 1 & Frame 2 take the spill path.
      let encodeCalls = 0;
      let forceBusyReads = 2;
      window.VideoEncoder = class ForceSpillVideoEncoder extends NativeVideoEncoder {
        get encodeQueueSize() {
          if (encodeCalls >= 1 && forceBusyReads > 0) {
            forceBusyReads -= 1;
            return 3;
          }
          return super.encodeQueueSize;
        }
        encode(vf, opts) {
          encodeCalls += 1;
          return super.encode(vf, opts);
        }
      };

      const makeI420 = (ts) => {
        const buf = new Uint8Array(w * h * 1.5);
        buf.fill(31, 0, w * h); // TV-range Y for #121212 (16 + 18 * 219/255 = 31.46)
        buf.fill(128, w * h);
        return new NativeVideoFrame(buf, {
          format: 'I420',
          codedWidth: w,
          codedHeight: h,
          timestamp: ts,
          colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
        });
      };
      const makeRgbaBuf = () => {
        const buf = new Uint8Array(w * h * 4);
        for (let i = 0; i < w * h; i += 1) {
          buf[i * 4] = 18;
          buf[i * 4 + 1] = 18;
          buf[i * 4 + 2] = 18;
          buf[i * 4 + 3] = 255;
        }
        return buf;
      };
      const makeGpuNullFrame = (ts) => {
        const inner = new NativeVideoFrame(makeRgbaBuf(), {
          format: 'RGBA',
          codedWidth: w,
          codedHeight: h,
          timestamp: ts,
          colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true },
        });
        return {
          format: null,
          codedWidth: w,
          codedHeight: h,
          displayWidth: w,
          displayHeight: h,
          visibleRect: { x: 0, y: 0, width: w, height: h },
          colorSpace: null,
          timestamp: ts,
          allocationSize: (opts) => inner.allocationSize(opts),
          copyTo: (dest, opts) => inner.copyTo(dest, opts),
          close: () => inner.close(),
        };
      };
      const makeRgbaFrame = (ts) =>
        new NativeVideoFrame(makeRgbaBuf(), {
          format: 'RGBA',
          codedWidth: w,
          codedHeight: h,
          timestamp: ts,
          colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true },
        });

      let controllerRef = null;
      const stats = { totalFrames: 0, discardedFrames: 0, deliveredFrames: 0 };
      const track = {
        stats,
        stop() { try { controllerRef?.close(); } catch {} },
      };
      window.MediaStreamTrackProcessor = class MockProcessor {
        constructor() {
          this.readable = new ReadableStream({
            start(controller) {
              controllerRef = controller;
              const frames = [makeI420(0), makeGpuNullFrame(16_667), makeRgbaFrame(33_333)];
              for (const f of frames) {
                stats.totalFrames += 1;
                stats.deliveredFrames += 1;
                controller.enqueue(f);
              }
            },
          });
        }
      };
      navigator.mediaDevices.getDisplayMedia = async () => ({
        getVideoTracks: () => [track],
        getTracks: () => [track],
      });
    },
  });

  const avcProbe = await probeVideo(avcMkv);
  assert.equal(avcProbe.codec, 'h264');
  assert.equal(avcProbe.frames, 3);
  assert.equal(avcProbe.colorRange, 'tv');
  assert.equal(avcProbe.colorSpace, 'bt709');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', avcMkv, '-fps_mode', 'passthrough', '-c:v', 'png', join(dir, 'avc-%d.png')]);
  for (let i = 1; i <= 3; i += 1) {
    const px = await sharp(join(dir, `avc-${i}.png`)).raw().toBuffer();
    const [r, g, b] = [px[0], px[1], px[2]];
    assert.ok(
      Math.abs(r - 18) <= 1 && Math.abs(g - 18) <= 1 && Math.abs(b - 18) <= 1,
      `F1 frame ${i} expected RGB within +-1 of [18,18,18], got [${r},${g},${b}]`,
    );
  }

  // F2a: Live Chromium V_VP9 Display P3 red [255, 0, 0] must write Matroska Colour (0x55B0) so ffmpeg does not decode as BT.601 [232,0,2].
  const vp9Mkv = await runLiveScenario({
    scenarioName: 'f2-vp9-p3',
    colorSpace: 'p3',
    setupPage: () => {
      const w = 64;
      const h = 64;
      const origSupported = VideoEncoder.isConfigSupported.bind(VideoEncoder);
      VideoEncoder.isConfigSupported = async (cfg) => {
        if (!String(cfg.codec).startsWith('vp09')) return { supported: false, config: cfg };
        return origSupported(cfg);
      };
      const rgbaRed = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        rgbaRed[i * 4] = 255;
        rgbaRed[i * 4 + 1] = 0;
        rgbaRed[i * 4 + 2] = 0;
        rgbaRed[i * 4 + 3] = 255;
      }
      let controllerRef = null;
      const stats = { totalFrames: 0, discardedFrames: 0, deliveredFrames: 0 };
      const track = { stats, stop() { try { controllerRef?.close(); } catch {} } };
      window.MediaStreamTrackProcessor = class MockProcessor {
        constructor() {
          this.readable = new ReadableStream({
            start(controller) {
              controllerRef = controller;
              stats.totalFrames += 1;
              stats.deliveredFrames += 1;
              controller.enqueue(new VideoFrame(rgbaRed, {
                format: 'RGBA',
                codedWidth: w,
                codedHeight: h,
                timestamp: 0,
                colorSpace: { primaries: 'smpte432', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true },
              }));
            },
          });
        }
      };
      navigator.mediaDevices.getDisplayMedia = async () => ({
        getVideoTracks: () => [track],
        getTracks: () => [track],
      });
    },
  });

  const vp9Probe = await probeVideo(vp9Mkv);
  assert.equal(vp9Probe.codec, 'vp9');
  assert.equal(vp9Probe.colorPrimaries, 'smpte432');
  assert.equal(vp9Probe.colorTransfer, 'iec61966-2-1');
  assert.equal(vp9Probe.colorSpace, 'bt709');
  assert.ok(vp9Probe.colorRange === 'pc' || vp9Probe.colorRange === 'tv', `expected explicit range, got ${vp9Probe.colorRange}`);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', vp9Mkv, '-frames:v', '1', '-c:v', 'png', join(dir, 'vp9-1.png')]);
  const vp9Px = await sharp(join(dir, 'vp9-1.png')).raw().toBuffer();
  assert.ok(
    Math.abs(vp9Px[0] - 255) <= 3 && Math.abs(vp9Px[1] - 0) <= 3 && Math.abs(vp9Px[2] - 0) <= 3,
    `F2a VP9 P3 red expected within +-3 of [255,0,0], got [${vp9Px[0]},${vp9Px[1]},${vp9Px[2]}]`,
  );

  // F2b: Live Chromium V_VP8 #121212 must write Matroska Colour (0x55B0) so full-range VP8 does not crush to [2,2,2].
  const vp8Mkv = await runLiveScenario({
    scenarioName: 'f2-vp8-dark',
    colorSpace: 'srgb',
    setupPage: () => {
      const w = 64;
      const h = 64;
      const origSupported = VideoEncoder.isConfigSupported.bind(VideoEncoder);
      VideoEncoder.isConfigSupported = async (cfg) => {
        if (cfg.codec !== 'vp8') return { supported: false, config: cfg };
        return origSupported(cfg);
      };
      const rgba18 = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        rgba18[i * 4] = 18;
        rgba18[i * 4 + 1] = 18;
        rgba18[i * 4 + 2] = 18;
        rgba18[i * 4 + 3] = 255;
      }
      let controllerRef = null;
      const stats = { totalFrames: 0, discardedFrames: 0, deliveredFrames: 0 };
      const track = { stats, stop() { try { controllerRef?.close(); } catch {} } };
      window.MediaStreamTrackProcessor = class MockProcessor {
        constructor() {
          this.readable = new ReadableStream({
            start(controller) {
              controllerRef = controller;
              stats.totalFrames += 1;
              stats.deliveredFrames += 1;
              controller.enqueue(new VideoFrame(rgba18, {
                format: 'RGBA',
                codedWidth: w,
                codedHeight: h,
                timestamp: 0,
                colorSpace: { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true },
              }));
            },
          });
        }
      };
      navigator.mediaDevices.getDisplayMedia = async () => ({
        getVideoTracks: () => [track],
        getTracks: () => [track],
      });
    },
  });

  const vp8Probe = await probeVideo(vp8Mkv);
  assert.equal(vp8Probe.codec, 'vp8');
  assert.equal(vp8Probe.colorPrimaries, 'bt709');
  assert.equal(vp8Probe.colorTransfer, 'iec61966-2-1');
  assert.equal(vp8Probe.colorSpace, 'bt470bg');
  assert.equal(vp8Probe.colorRange, 'tv');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', vp8Mkv, '-frames:v', '1', '-c:v', 'png', join(dir, 'vp8-1.png')]);
  const vp8Px = await sharp(join(dir, 'vp8-1.png')).raw().toBuffer();
  assert.ok(
    Math.abs(vp8Px[0] - 18) <= 3 && Math.abs(vp8Px[1] - 18) <= 3 && Math.abs(vp8Px[2] - 18) <= 3,
    `F2b VP8 #121212 expected within +-3 of [18,18,18], got [${vp8Px[0]},${vp8Px[1]},${vp8Px[2]}]`,
  );
});

test('tab-capture WebCodecs drains queued processor frames with slow copyTo before track.stop so deliveredFrames equals encodedFrames (#28/#30)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-f3-drain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stats = { totalFrames: 0, discardedFrames: 0, deliveredFrames: 0 };
  const frameQueue = [];
  let streamController = null;
  let trackStopped = false;
  let encodedCount = 0;

  const { playwright: mockPlaywright } = createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      class SlowCopyFrame {
        constructor(src, init = {}) {
          this.format = src.format ?? init.format ?? 'I420';
          this.codedWidth = 32;
          this.codedHeight = 32;
          this.displayWidth = 32;
          this.displayHeight = 32;
          this.visibleRect = { x: 0, y: 0, width: 32, height: 32 };
          this.colorSpace = { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false };
          this.timestamp = init.timestamp ?? src.timestamp ?? 0;
        }
        allocationSize() { return 32 * 32 * 1.5; }
        async copyTo() {
          await new Promise((r) => setTimeout(r, 15));
          return [
            { offset: 0, stride: 32 },
            { offset: 32 * 32, stride: 16 },
            { offset: 32 * 32 + 16 * 16, stride: 16 },
          ];
        }
        close() {}
      }

      class BusyThenDrainEncoder {
        constructor({ output }) {
          this._output = output;
          this.state = 'unconfigured';
          this.encodeQueueSize = 0;
          this.ondequeue = null;
          this._first = true;
          this._queued = [];
        }
        static async isConfigSupported(cfg) {
          await new Promise((r) => setTimeout(r, 15));
          return { supported: cfg.codec === 'avc1.420034', config: cfg };
        }
        configure() { this.state = 'configured'; }
        encode(vf) {
          this.encodeQueueSize += 1;
          this._queued.push(vf.timestamp);
          setTimeout(() => {
            if (this.state === 'closed') return;
            const ts = this._queued.shift();
            if (ts === undefined) return;
            this.encodeQueueSize = Math.max(0, this.encodeQueueSize - 1);
            encodedCount += 1;
            const payload = new Uint8Array(SAMPLE_H264_IDR);
            const isFirst = this._first;
            this._first = false;
            this._output(
              {
                type: 'key',
                timestamp: ts,
                byteLength: payload.byteLength,
                copyTo(dest) { new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength).set(payload); },
              },
              isFirst ? { decoderConfig: { codec: 'avc1.420034', codedWidth: 32, codedHeight: 32, description: new Uint8Array(SAMPLE_H264_AVCC) } } : undefined,
            );
            this.ondequeue?.();
          }, 55);
        }
        async flush() {
          while (this._queued.length > 0 && this.state !== 'closed') {
            await new Promise((r) => setTimeout(r, 10));
          }
        }
        close() { this.state = 'closed'; }
      }

      class FrameQueueProcessor {
        constructor() {
          const enqueueBatch = (count, baseTs) => {
            for (let i = 0; i < count; i += 1) {
              stats.totalFrames += 1;
              stats.deliveredFrames += 1;
              frameQueue.push(new SlowCopyFrame({ timestamp: baseTs + i * 16_000 }));
            }
          };
          // Frame 0 arrives immediately so start completes.
          enqueueBatch(1, 0);
          // Right before stopTabCaptureInPage begins (~75ms), 3 direct frames + 6 spill frames (6 * 15ms = 90ms copyTo)
          // are queued in Chromium's FrameQueue. Unpatched stopTabCaptureInPage's 50ms cap calls track.stop() early
          // and purges unread frames from frameQueue.
          setTimeout(() => {
            if (trackStopped) return;
            enqueueBatch(9, 16_000);
            if (pendingPullResolve) {
              const fn = pendingPullResolve;
              pendingPullResolve = null;
              fn();
            }
          }, 75);

          let pendingPullResolve = null;
          this.readable = new ReadableStream({
            start(controller) {
              streamController = controller;
            },
            async pull(controller) {
              if (frameQueue.length === 0) {
                if (trackStopped) {
                  try { controller.close(); } catch {}
                  return;
                }
                await new Promise((r) => { pendingPullResolve = r; });
              }
              if (frameQueue.length > 0) {
                controller.enqueue(frameQueue.shift());
              } else if (trackStopped) {
                try { controller.close(); } catch {}
              }
            },
          }, { highWaterMark: 0 });
          this._wakePull = () => {
            if (pendingPullResolve) {
              const fn = pendingPullResolve;
              pendingPullResolve = null;
              fn();
            }
          };
        }
      }

      let procRef = null;
      const origProc = FrameQueueProcessor;
      sb.MediaStreamTrackProcessor = class extends origProc {
        constructor(args) {
          super(args);
          procRef = this;
        }
      };

      const track = {
        stats,
        stop() {
          trackStopped = true;
          // Simulate Chromium MediaStreamTrackProcessor C++ FrameQueue purge on track.stop()!
          frameQueue.length = 0;
          procRef?._wakePull();
          try { streamController?.close(); } catch {}
        },
      };
      sb.VideoFrame = SlowCopyFrame;
      sb.VideoEncoder = BusyThenDrainEncoder;
      sb.navigator = {
        mediaDevices: {
          async getDisplayMedia() {
            return { getVideoTracks: () => [track], getTracks: () => [track] };
          },
        },
      };
    },
  });

  const result = await captureBrowserTake({
    out: join(dir, 'f3-take'),
    captureMode: 'quality',
    playwright: mockPlaywright,
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    transcodeStream: async ({ outputFile }) => {
      await writeFile(outputFile, Buffer.from('mp4'));
      return { width: 32, height: 32, fps: 60, duration: 0.2, frames: encodedCount, codec: 'h264', audio: false, truncated: false };
    },
    recipe: { url: 'http://127.0.0.1:6021/', viewport: [16, 16], duration: 0.04, steps: [{ type: 'pause', duration: 0.01 }] },
  });

  assert.equal(result.rawCapture.deliveredFrames, 10);
  assert.equal(result.rawCapture.encodedFrames, 10);
  assert.equal(result.rawCapture.droppedFrames, 0);
});

test('tab-capture WebCodecs propagates encoder flush rejections instead of silently succeeding with null frameStats (#30)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-f4-flush-err-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let streamController = null;
  const stats = { totalFrames: 0, discardedFrames: 0, deliveredFrames: 0 };

  const { playwright: mockPlaywright } = createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      class SimpleFrame {
        constructor(src, init = {}) {
          this.format = 'I420';
          this.codedWidth = 32;
          this.codedHeight = 32;
          this.displayWidth = 32;
          this.displayHeight = 32;
          this.visibleRect = { x: 0, y: 0, width: 32, height: 32 };
          this.colorSpace = { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false };
          this.timestamp = init.timestamp ?? src.timestamp ?? 0;
        }
        allocationSize() { return 32 * 32 * 1.5; }
        async copyTo() { return [{ offset: 0, stride: 32 }]; }
        close() {}
      }
      class FailingFlushEncoder {
        constructor({ output }) {
          this._output = output;
          this.state = 'unconfigured';
          this.encodeQueueSize = 0;
          this.ondequeue = null;
          this._first = true;
        }
        static async isConfigSupported(cfg) { return { supported: cfg.codec === 'avc1.420034', config: cfg }; }
        configure() { this.state = 'configured'; }
        encode(vf) {
          const payload = new Uint8Array(SAMPLE_H264_IDR);
          const isFirst = this._first;
          this._first = false;
          this._output(
            {
              type: 'key',
              timestamp: vf.timestamp,
              byteLength: payload.byteLength,
              copyTo(dest) { new Uint8Array(dest.buffer, dest.byteOffset, dest.byteLength).set(payload); },
            },
            isFirst ? { decoderConfig: { codec: 'avc1.420034', codedWidth: 32, codedHeight: 32, description: new Uint8Array(SAMPLE_H264_AVCC) } } : undefined,
          );
        }
        async flush() {
          throw new Error('simulated flush encoding error');
        }
        close() { this.state = 'closed'; }
      }
      class SimpleProcessor {
        constructor() {
          this.readable = new ReadableStream({
            start(controller) {
              streamController = controller;
              for (let i = 0; i < 3; i += 1) {
                stats.totalFrames += 1;
                stats.deliveredFrames += 1;
                controller.enqueue(new SimpleFrame({ timestamp: i * 16_000 }));
              }
            },
          });
        }
      }
      const track = { stats, stop() { try { streamController?.close(); } catch {} } };
      sb.VideoFrame = SimpleFrame;
      sb.VideoEncoder = FailingFlushEncoder;
      sb.MediaStreamTrackProcessor = SimpleProcessor;
      sb.navigator = {
        mediaDevices: {
          async getDisplayMedia() { return { getVideoTracks: () => [track], getTracks: () => [track] }; },
        },
      };
    },
  });

  await assert.rejects(
    captureBrowserTake({
      out: join(dir, 'f4-take'),
      captureMode: 'quality',
      playwright: mockPlaywright,
      focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
      transcodeStream: async ({ outputFile }) => {
        await writeFile(outputFile, Buffer.from('mp4'));
        return { width: 32, height: 32, fps: 60, duration: 0.1, frames: 3, codec: 'h264', audio: false, truncated: false };
      },
      recipe: { url: 'http://127.0.0.1:6021/', viewport: [16, 16], duration: 0.04, steps: [{ type: 'pause', duration: 0.01 }] },
    }),
    /Tab capture encoder failed.*simulated flush encoding error/,
  );

  // Subcase B: page.evaluate(stopTabCaptureInPage) itself rejecting must also propagate when checkErrors is true.
  const exposed = new Map();
  const crashingStopPlaywright = {
    chromium: {
      async launch() {
        return {
          async newContext() {
            return {
              async newPage() {
                return {
                  async goto() {},
                  async exposeFunction(name, fn) { exposed.set(name, fn); },
                  async evaluate(fn, arg) {
                    if (arg && typeof arg === 'object' && typeof arg.token === 'string' && arg.bps) {
                      exposed.get('__screenKitTabCaptureStart')?.('video/x-matroska');
                      exposed.get('__screenKitTabCaptureChunk')?.(Buffer.from('partial-mkv').toString('base64'));
                      return;
                    }
                    if (typeof fn === 'function' && String(fn).includes('__screenKitTabCapture')) {
                      throw new Error('renderer detached during stop');
                    }
                    return null;
                  },
                  mouse: { async move() {}, async down() {}, async up() {}, async wheel() {} },
                  keyboard: { async press() {}, async down() {}, async up() {}, async type() {} },
                };
              },
              async newCDPSession() { return { on() {}, off() {}, async send() { return {}; }, async detach() {} }; },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };
  await assert.rejects(
    captureBrowserTake({
      out: join(dir, 'f4-eval-reject'),
      captureMode: 'quality',
      playwright: crashingStopPlaywright,
      focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
      transcodeStream: async ({ outputFile }) => {
        await writeFile(outputFile, Buffer.from('mp4'));
        return { width: 32, height: 32, fps: 60, duration: 0.1, frames: 1, codec: 'h264', audio: false, truncated: false };
      },
      recipe: { url: 'http://127.0.0.1:6021/', viewport: [16, 16], duration: 0.02, steps: [] },
    }),
    /Tab capture encoder failed.*renderer detached during stop/,
  );
});

test('tab-capture MediaRecorder fallback snapshots statsAtStart synchronously before recorder.start so Frame 0 before start event is counted (#28)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-tabcap-f5-mr-start-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const mrStats = { totalFrames: 5, discardedFrames: 0, deliveredFrames: 5 };
  const { playwright: mrPlaywright } = createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      class MockBlob {
        constructor(buf) { this._buf = buf; this.size = buf.byteLength; }
        async arrayBuffer() { return this._buf.buffer.slice(this._buf.byteOffset, this._buf.byteOffset + this._buf.byteLength); }
      }
      class EarlyFrameMediaRecorder {
        constructor(stream) {
          this.stream = stream;
          this.state = 'inactive';
          this._listeners = new Map();
          this.ondataavailable = null;
        }
        static isTypeSupported(mime) { return mime === 'video/webm'; }
        addEventListener(ev, fn) {
          const list = this._listeners.get(ev) ?? [];
          list.push(fn);
          this._listeners.set(ev, list);
        }
        _emit(ev, payload) {
          for (const fn of this._listeners.get(ev) ?? []) fn(payload);
        }
        start() {
          this.state = 'recording';
          // Frame 0 arrives after recorder.start() begins consuming the track, BEFORE async 'start' fires.
          mrStats.totalFrames += 1;
          mrStats.deliveredFrames += 1;
          setTimeout(() => {
            this._emit('start');
            // 9 more frames delivered during recording (10 total delivered, 1 dropped -> 9 encoded).
            mrStats.totalFrames += 9;
            mrStats.deliveredFrames += 9;
            this.ondataavailable?.({ data: new MockBlob(Buffer.from('chunk-early')) });
          }, 5);
        }
        stop() {
          this.state = 'inactive';
          setTimeout(() => {
            this._emit('stop');
          }, 5);
        }
      }
      const track = { stats: mrStats, stop() {} };
      sb.MediaRecorder = EarlyFrameMediaRecorder;
      sb.navigator = {
        mediaDevices: {
          async getDisplayMedia() {
            return { getVideoTracks: () => [track], getTracks: () => [track] };
          },
        },
      };
    },
  });

  const mrResult = await captureBrowserTake({
    out: join(dir, 'f5-mr-take'),
    captureMode: 'quality',
    playwright: mrPlaywright,
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    probePacketTimes: async () => Array.from({ length: 9 }, (_, i) => Number((i * 0.016).toFixed(4))),
    transcodeStream: async ({ outputFile }) => {
      await writeFile(outputFile, Buffer.from('mp4'));
      return { width: 640, height: 360, fps: 60, duration: 0.2, frames: 9, codec: 'h264', audio: false, truncated: false };
    },
    recipe: { url: 'http://127.0.0.1:6021/', viewport: [640, 360], deviceScaleFactor: 1, duration: 0.04, steps: [{ type: 'pause', duration: 0.02 }] },
  });

  assert.equal(mrResult.rawCapture.sourceFrames, 10);
  assert.equal(mrResult.rawCapture.deliveredFrames, 10);
  assert.equal(mrResult.rawCapture.encodedFrames, 9);
  assert.equal(mrResult.rawCapture.droppedFrames, 1);
});

/**
 * A clock for page code: its timers fire in order as soon as the event loop is free, and `now` jumps to each one. The
 * page's waits then take no real time, and which of two timers fires first never depends on how busy the machine is.
 */
function createVirtualClock() {
  let now = 1_000_000;
  let lastId = 0;
  let running = false;
  const timers = [];
  const runNext = () => {
    timers.sort((a, b) => a.at - b.at || a.id - b.id);
    const next = timers.shift();
    running = Boolean(next);
    if (!next) return;
    now = next.at;
    next.fn();
    setImmediate(runNext);
  };
  return {
    Date: { now: () => now },
    setTimeout(fn, ms = 0) {
      lastId += 1;
      timers.push({ id: lastId, at: now + ms, fn });
      if (!running) {
        running = true;
        setImmediate(runNext);
      }
      return lastId;
    },
    clearTimeout(id) {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
  };
}

/**
 * A fake Chrome window around a captured tab: its bars take height from the tab, and the sharing bar arrives only
 * `sharingBarDelay` ms of the page's virtual time after the capture starts. Frames keep the tab's proportions inside the requested size, as
 * Chrome's do. `sizeDelay` keeps the track without any size at first, `resizes` ([ms, bar height]) moves the bars while
 * the take records, `windowHeight` is what the browser reports instead of the real height, `growError` and `popupError`
 * make those calls fail.
 */
function createFakeChromeWindow({
  toolbar = 80, sharingBar = 63, sharingBarDelay = 150, firstFrameDelay = 0, minWidth = 0, maxHeight = Infinity,
  sizeDelay = 0, resizes = [], windowHeight = null, growError = null, popupError = null,
} = {}) {
  const state = { bounds: null, tabs: 0, popups: 0, closed: 0, stopped: 0, browserClosed: false, capturing: false, barShown: false, sizeAtStart: null };
  const makePlaywright = () => {
    const exposed = {};
    const openPage = (viewport, scale, kind) => {
      state.bounds = {
        width: Math.max(kind === 'popup' ? 0 : minWidth, viewport.width),
        height: Math.min(maxHeight, viewport.height + 80),
      };
      const frameSize = () => {
        const tabHeight = state.bounds.height - toolbar - (state.barShown ? sharingBar : 0) - movedBar;
        const [w, h] = [viewport.width * scale, viewport.height * scale];
        const fit = Math.min(w / state.bounds.width, h / tabHeight);
        return { width: Math.round(state.bounds.width * fit), height: Math.round(tabHeight * fit) };
      };
      const stats = { totalFrames: 0, discardedFrames: 0, deliveredFrames: 0 };
      let sized = sizeDelay === 0;
      let movedBar = 0;
      // Before its first frame a real track reports the requested size.
      const requested = { width: viewport.width * scale, height: viewport.height * scale };
      const track = { stats, getSettings: () => {
        if (!sized) return {};
        return stats.totalFrames === 0 ? requested : frameSize();
      }, stop() { state.stopped += 1; } };
      const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
      class Recorder {
        static isTypeSupported() { return true; }
        constructor() { this.state = 'inactive'; this.on = {}; }
        addEventListener(name, fn) { this.on[name] = fn; }
        start() {
          state.sizeAtStart = frameSize();
          for (const [ms, bar] of resizes) clock.setTimeout(() => { movedBar = bar; }, ms);
          this.state = 'recording';
          this.ondataavailable({ data: { size: 1, arrayBuffer: async () => new Uint8Array([1]).buffer } });
          this.on.start();
        }
        stop() { this.state = 'inactive'; this.on.stop(); }
      }
      const clock = createVirtualClock();
      const sandbox = vm.createContext({
        Promise, Error, Math, Number, Uint8Array, String, ...clock, MediaRecorder: Recorder,
        btoa: (binary) => Buffer.from(binary, 'binary').toString('base64'),
        document: { title: 'page' },
        navigator: { mediaDevices: { async getDisplayMedia() {
          state.capturing = true;
          clock.setTimeout(() => { state.barShown = true; }, sharingBarDelay);
          clock.setTimeout(() => { sized = true; }, sizeDelay);
          clock.setTimeout(() => { stats.totalFrames = 1; }, firstFrameDelay);
          return stream;
        } } },
      });
      sandbox.window = sandbox;
      return {
        kind,
        async goto() {},
        async close() { state.closed += 1; },
        async exposeFunction(name, fn) { exposed[name] = fn; sandbox[name] = fn; },
        async evaluate(fn, arg) {
          if (arg && 'sel' in arg) return true;
          if (String(fn).includes('window.open')) {
            if (popupError) throw popupError;
            state.openPopup();
            return undefined;
          }
          return vm.runInContext(`(${fn})`, sandbox)(arg);
        },
        mouse: { async move() {} },
        keyboard: {},
      };
    };
    return { chromium: { async launch(options) {
      state.launch = options;
      return {
        async newContext({ viewport, deviceScaleFactor }) {
          return {
            async newPage() { state.tabs += 1; return openPage(viewport, deviceScaleFactor, 'tab'); },
            waitForEvent: () => new Promise((done, fail) => {
              state.failWaiting = fail;
              state.openPopup = () => { state.popups += 1; done(openPage(viewport, deviceScaleFactor, 'popup')); };
            }),
            async newCDPSession() {
              return {
                async send(method, params) {
                  if (method === 'Browser.getWindowForTarget') {
                    return { windowId: 7, bounds: { ...state.bounds, ...(windowHeight ? { height: windowHeight } : {}) } };
                  }
                  if (method === 'Browser.setWindowBounds') {
                    if (growError) throw growError;
                    assert.equal(params.windowId, 7);
                    state.bounds = { ...params.bounds, height: Math.min(maxHeight, params.bounds.height) };
                  }
                  return {};
                },
                async detach() {},
              };
            },
            // Playwright rejects a pending wait when its context closes.
            async close() { state.failWaiting?.(Error('Target page, context or browser has been closed')); },
          };
        },
        async close() { state.browserClosed = true; },
      };
    } } };
  };
  return { state, playwright: makePlaywright() };
}

async function takeInFakeWindow(t, window, recipe, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sk-take-size-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const exports = [];
  const result = captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'quality',
    playwright: window.playwright,
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    probePacketTimes: async () => [0],
    transcodeStream: async ({ outputFile }) => {
      exports.push(outputFile);
      await writeFile(outputFile, 'mp4');
      return { ...window.state.sizeAtStart, fps: 60, duration: 0.1, frames: 6, codec: 'h264', audio: false, truncated: false };
    },
    recipe: { url: 'http://127.0.0.1:6021/', duration: 0.03, steps: [], ...recipe },
    ...options,
  });
  return { result, exports };
}

test('tab-capture grows the window by the measured height of Chrome bars, once the late sharing bar has settled (#35)', async (t) => {
  // Two bar heights: a constant for one Chromium build would fail the other.
  // The second window paints its first frame late, as on a loaded machine.
  await Promise.all([[80, 63, 0], [101, 37, 900]].map(async ([toolbar, sharingBar, firstFrameDelay]) => {
    const window = createFakeChromeWindow({ toolbar, sharingBar, firstFrameDelay });
    const { result } = await takeInFakeWindow(t, window, { viewport: [1440, 810], deviceScaleFactor: 2 });
    const take = await result;
    assert.deepEqual([take.width, take.height], [2880, 1620]);
    assert.deepEqual(window.state.bounds, { width: 1440, height: 810 + toolbar + sharingBar });
    assert.equal(window.state.popups, 0);
  }));
});

test('tab-capture leaves a window alone when its frames already have the exact size (#35)', async (t) => {
  const window = createFakeChromeWindow({ toolbar: 80, sharingBar: 0 });
  const { result } = await takeInFakeWindow(t, window, { viewport: [1000, 600], deviceScaleFactor: 3 });
  const take = await result;
  assert.deepEqual([take.width, take.height], [3000, 1800]);
  assert.deepEqual(window.state.bounds, { width: 1000, height: 680 });
});

test('tab-capture records a phone viewport in a popup when Chrome refuses so narrow a window (#35)', async (t) => {
  const window = createFakeChromeWindow({ minWidth: 500 });
  const { result } = await takeInFakeWindow(t, window, { viewport: [390, 844], deviceScaleFactor: 2 });
  const take = await result;
  assert.deepEqual([take.width, take.height], [780, 1688]);
  assert.deepEqual([window.state.popups, window.state.closed], [1, 1]);
});

test('tab-capture waits for a track that has no size yet (#35)', async (t) => {
  const window = createFakeChromeWindow({ toolbar: 101, sizeDelay: 900 });
  const { result } = await takeInFakeWindow(t, window, { viewport: [1440, 810], deviceScaleFactor: 2 });
  await result;
  assert.deepEqual(window.state.sizeAtStart, { width: 2880, height: 1620 });
});

test('a failed popup or window resize fails the take cleanly (#35)', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const popup = createFakeChromeWindow({ minWidth: 500, popupError: Error('popup refused') });
  await assert.rejects((await takeInFakeWindow(t, popup, { viewport: [390, 844] })).result, /popup refused/);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(unhandled, []);

  const stuck = createFakeChromeWindow({ growError: Error('window is gone') });
  await assert.rejects((await takeInFakeWindow(t, stuck, { viewport: [1440, 810] })).result, /window is gone/);
  assert.ok(stuck.state.stopped > 0, 'the captured tab is released');

  // The reported window is smaller than the height to take away from it.
  const tiny = createFakeChromeWindow({ toolbar: -120, sharingBar: 0, windowHeight: 100 });
  await assert.rejects((await takeInFakeWindow(t, tiny, { viewport: [1440, 810] })).result, /Cannot resize the capture window to 1440x-100/);
});

test('a take of the wrong size fails before the export and names both sizes (#35)', async (t) => {
  await Promise.all([
    (async () => {
      // The window cannot grow, as on a display too small for it: refused before anything is recorded.
      const small = createFakeChromeWindow({ maxHeight: 853 });
      const refused = await takeInFakeWindow(t, small, { viewport: [1440, 810], deviceScaleFactor: 2 });
      await assert.rejects(refused.result, /recorded 2880x1420, expected 2880x1620 \(viewport 1440x810 at scale 2\)/);
      assert.equal(small.state.sizeAtStart, null);
      assert.deepEqual(refused.exports, []);
    })(),
    (async () => {
      // The tab changes size for a moment in the middle of the take, recorded by MediaRecorder.
      const resized = createFakeChromeWindow({ resizes: [[300, 98], [600, 0]] });
      const stretched = await takeInFakeWindow(t, resized, { viewport: [1440, 810], deviceScaleFactor: 2, duration: 0.1 });
      await assert.rejects(stretched.result, /recorded 2880x1424, expected 2880x1620/);
      assert.deepEqual(stretched.exports, []);
    })(),
  ]);
});

test('a quality take launches Chrome without a window by default, at full scale, and never touches focus (#36)', async (t) => {
  const focusCalls = [];
  const focusController = {
    async captureFrontmost() { focusCalls.push('capture'); return 'com.example.Editor'; },
    async restoreFrontmost() { focusCalls.push('restore'); return true; },
  };
  const recipe = { viewport: [1000, 600], deviceScaleFactor: 3 };
  const [byDefault, fromOption, windowed] = [createFakeChromeWindow(), createFakeChromeWindow(), createFakeChromeWindow()];
  const takes = await Promise.all([
    takeInFakeWindow(t, byDefault, recipe, { focusController }),
    takeInFakeWindow(t, fromOption, { ...recipe, windowless: false }, { focusController, windowless: true }),
  ]);
  for (const { result } of takes) {
    const take = await result;
    assert.equal(take.captureMode, 'quality');
    assert.equal(take.captureBackend, 'tab-capture');
    assert.equal(take.eventTrackData.windowless, true);
    assert.equal(take.warnings, undefined);
  }
  assert.deepEqual(focusCalls, []);
  for (const { state } of [byDefault, fromOption]) {
    assert.ok(state.launch.args.includes('--headless=new'));
    assert.ok(state.launch.args.includes('--force-device-scale-factor=3'));
  }

  // A real window is still there to ask for, and hands focus back.
  const take = await (await takeInFakeWindow(t, windowed, { ...recipe, windowless: false }, { focusController })).result;
  assert.ok(!windowed.state.launch.args.some((arg) => /headless|force-device-scale-factor/.test(arg)));
  assert.equal(take.eventTrackData.windowless, undefined);
  assert.equal(focusCalls[0], 'capture');
  assert.equal(focusCalls.at(-1), 'restore');
});

test('a windowless take refuses a screencast and a value that is not a boolean (#36)', async (t) => {
  const take = async (recipe) => (await takeInFakeWindow(t, createFakeChromeWindow(), recipe)).result;
  await assert.rejects(take({ windowless: true, captureBackend: 'screencast' }), /windowless quality take needs captureBackend "tab-capture"/);
  await assert.rejects(take({ windowless: 'yes' }), /Invalid windowless: "yes"/);
  await assert.rejects(take({ windowless: null }), /Invalid windowless: null/);
});

test('a refused focus handback is reported once on stderr and in the take warnings (#36)', async (t) => {
  const printed = t.mock.method(console, 'error', () => {});
  const focusController = createMacFocusController({ platform: 'darwin', runExec: async (_file, args) => (
    { stdout: args.some((arg) => arg.includes('frontmostApplication')) ? 'com.example.Editor\n' : 'false\n' }
  ) });
  const { result } = await takeInFakeWindow(t, createFakeChromeWindow(), { viewport: [1000, 600], windowless: false }, { focusController });
  const take = await result;
  assert.equal(take.warnings.length, 1);
  assert.deepEqual(take.eventTrackData.warnings, take.warnings);
  assert.match(take.warnings[0], /Focus was not returned to com\.example\.Editor/);
  assert.equal(printed.mock.callCount(), 1);
  assert.match(printed.mock.calls[0].arguments[0], /^screen-kit: Focus was not returned to com\.example\.Editor/);
});

test('capture and run open no window unless --windowless false or a screencast asks for one (#36)', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sk-windowless-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Stands in for Chrome: writes down its arguments and exits, so no browser starts.
  const browser = join(dir, 'fake-chrome.sh');
  await writeFile(browser, '#!/bin/sh\nprintf "%s\\n" "$@" > "$ARGV_FILE"\nexit 1\n', { mode: 0o755 });
  const config = join(dir, 'config.mjs');
  await writeFile(config, `export default { recipes: { demo: {
    source: 'browser', url: 'http://127.0.0.1:9/', captureMode: 'quality', format: 'mp4', scale: 3, steps: [],
  } } };`);
  const cli = join(import.meta.dirname, '..', 'src', 'cli.mjs');
  const cases = [
    { name: 'default', flags: [], backend: 'auto', windowless: true },
    { name: 'flag', flags: ['--windowless', 'false'], backend: 'auto', windowless: false },
    { name: 'screencast', flags: [], backend: 'screencast', windowless: false },
  ];
  await Promise.all(['capture', 'run'].flatMap((command) => cases.map((each) => [command, each])).map(async ([command, each]) => {
    const label = `${command}-${each.name}`;
    const argvFile = join(dir, `${label}.txt`);
    const env = {
      ...process.env, SCREEN_KIT_CHROMIUM_PATH: browser, SCREEN_KIT_CAPTURE_BACKEND: each.backend, ARGV_FILE: argvFile,
    };
    const args = [cli, command, '--config', config, '--out', join(dir, label), ...each.flags];
    await assert.rejects(promisify(execFile)(process.execPath, args, { env, timeout: 30_000 }));
    const argv = (await readFile(argvFile, 'utf8')).split('\n');
    assert.ok(argv.includes('--disable-backgrounding-occluded-windows'), `${label}: ${argv}`);
    assert.equal(argv.includes('--headless=new'), each.windowless, `${label}: ${argv}`);
    assert.equal(argv.includes('--force-device-scale-factor=3'), each.windowless, label);
  }));
});

/**
 * A page whose tab capture delivers `sizes` as WebCodecs frames to the real page code and its muxer. Each chunk is the
 * 32x32 H.264 sample, or the next of `vp9` (VP9 carries no frame rate, like the stream Chrome's own encoder writes).
 */
function createWebCodecsPage(sizes, vp9) {
  return createTabCaptureVmPlaywright({
    setupSandbox(sb) {
      let controller = null;
      const stats = { totalFrames: 0, discardedFrames: 0, deliveredFrames: 0 };
      class Frame {
        constructor(source, init) {
          Object.assign(this, { format: 'I420', visibleRect: source.visibleRect, timestamp: init.timestamp });
          this.codedWidth = source.codedWidth;
          this.codedHeight = source.codedHeight;
        }
        close() {}
      }
      sb.VideoFrame = Frame;
      sb.MediaStreamTrackProcessor = class {
        constructor() {
          this.readable = new ReadableStream({ start(c) {
            controller = c;
            sizes.forEach(([width, height], i) => {
              stats.totalFrames += 1;
              stats.deliveredFrames += 1;
              // Chrome pads the coded size to whole macroblocks; only the visible part is the picture.
              c.enqueue(new Frame({ visibleRect: { x: 0, y: 0, width, height }, codedWidth: width, codedHeight: height + 16 },
                { timestamp: 5_000_000 + i * 16_000 }));
            });
          } });
        }
      };
      sb.VideoEncoder = class {
        static async isConfigSupported({ codec }) { return { supported: codec.startsWith('vp09') === Boolean(vp9) }; }
        constructor({ output }) { this.output = output; this.state = 'unconfigured'; this.encodeQueueSize = 0; this.count = 0; }
        configure() { this.state = 'configured'; }
        encode(frame) {
          const index = this.count++;
          const data = vp9 ? vp9[index] : SAMPLE_H264_IDR;
          const description = vp9 ? {} : { description: new Uint8Array(SAMPLE_H264_AVCC) };
          this.output(
            { type: 'key', timestamp: frame.timestamp, byteLength: data.length, copyTo: (buf) => buf.set(data) },
            index === 0 ? { decoderConfig: { codedWidth: 32, codedHeight: 32, ...description } } : undefined,
          );
        }
        async flush() {}
        close() { this.state = 'closed'; }
      };
      const track = { stats, stop() { try { controller?.close(); } catch {} } };
      sb.navigator = { mediaDevices: { async getDisplayMedia() {
        return { getVideoTracks: () => [track], getTracks: () => [track] };
      } } };
    },
  }).playwright;
}

async function takeWebCodecsFrames(t, sizes, recipe, { vp9, ...options } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'sk-webcodecs-size-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'quality',
    playwright: createWebCodecsPage(sizes, vp9),
    focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
    recipe: { url: 'http://127.0.0.1:6021/', duration: 0.05, steps: [], ...recipe },
    ...options,
  });
}

/** One 32x32 VP9 key frame of a plain colour, taken out of the IVF file (32-byte header, 12 per frame) FFmpeg writes. */
function vp9Frame(color) {
  const ivf = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=32x32`, '-frames:v', '1',
    '-pix_fmt', 'yuv420p', '-c:v', 'libvpx-vp9', '-f', 'ivf', '-']);
  return ivf.subarray(44, 44 + ivf.readUInt32LE(32));
}

test('a page that paints one frame, or stops painting, becomes a take of the full duration that ends on its last frame (#35)', async (t) => {
  const [red, blue] = [vp9Frame('red'), vp9Frame('blue')];
  const recipe = { viewport: [16, 16], deviceScaleFactor: 2, duration: 0.4 };
  await Promise.all([[red], [red, blue]].map(async (vp9) => {
    const take = await takeWebCodecsFrames(t, vp9.map(() => [32, 32]), recipe, { vp9 });
    const probed = await probeVideo(take.file);
    assert.deepEqual([probed.width, probed.height, probed.frames], [32, 32, 24]);
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', take.file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    const [r, , b] = pixels.subarray(-3);
    assert.equal(b > r, vp9.length === 2, `last pixel ${r}, ${b} after ${vp9.length} frame(s)`);
  }));
});

test('WebCodecs frames that change size in the middle of a take fail it with the wrong size (#35)', async (t) => {
  const exported = [];
  const options = { transcodeStream: async ({ outputFile }) => {
    exported.push(outputFile);
    await writeFile(outputFile, 'mp4');
    return { width: 2880, height: 1620, fps: 60, duration: 0.1, frames: 6, codec: 'h264', audio: false, truncated: false };
  }, probePacketTimes: async () => [0] };
  const recipe = { viewport: [1440, 810], deviceScaleFactor: 2 };
  const sizes = (...heights) => heights.map((height) => [2880, height]);
  await takeWebCodecsFrames(t, sizes(1620, 1620), recipe, options);
  assert.equal(exported.length, 1, 'padding in the coded size is not a wrong size');
  await assert.rejects(takeWebCodecsFrames(t, sizes(1620, 1420, 1620), recipe, options), /recorded 2880x1420, expected 2880x1620/);
  // An even side has no rounding to forgive.
  await assert.rejects(takeWebCodecsFrames(t, [[2879, 1620]], recipe, options), /recorded 2879x1620, expected 2880x1620/);
  assert.equal(exported.length, 1);

  // An odd side may be one pixel off, and such a frame must not hide a worse one after it.
  const odd = { viewport: [641, 361], deviceScaleFactor: 1 };
  options.transcodeStream = async ({ outputFile }) => {
    await writeFile(outputFile, 'mp4');
    return { width: 642, height: 362, fps: 60, duration: 0.1, frames: 6, codec: 'h264', audio: false, truncated: false };
  };
  await takeWebCodecsFrames(t, [[640, 360], [642, 362]], odd, options);
  await assert.rejects(takeWebCodecsFrames(t, [[640, 360], [641, 360], [640, 300]], odd, options), /recorded 640x300, expected 641x361/);
});

test('a quality screencast with one frame of another size fails before the export (#35)', async (t) => {
  const jpeg = async (width, height) =>
    (await sharp({ create: { width, height, channels: 3, background: '#112233' } }).jpeg().toBuffer()).toString('base64');
  const [good, short] = await Promise.all([jpeg(640, 360), jpeg(640, 310)]);
  const exported = [];
  const take = async (captureMode, frames) => {
    const dir = await mkdtemp(join(tmpdir(), 'sk-screencast-size-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const listeners = {};
    const cdp = {
      on(name, fn) { listeners[name] = fn; },
      async send(method) {
        if (method === 'Page.captureScreenshot') return { data: good };
        if (method === 'Page.startScreencast') {
          frames.forEach((data, i) => listeners['Page.screencastFrame']({ data, metadata: { timestamp: 100 + i / 60 }, sessionId: i }));
        }
        return {};
      },
      async detach() {},
    };
    const page = { async goto() {}, async evaluate() { return true; }, mouse: { async move() {} }, keyboard: {} };
    const context = { newPage: async () => page, newCDPSession: async () => cdp, async close() {} };
    return captureBrowserTake({
      out: join(dir, 'take'),
      captureMode,
      captureBackend: 'screencast',
      playwright: { chromium: { launch: async () => ({ newContext: async () => context, async close() {} }) } },
      focusController: { async captureFrontmost() { return null; }, async restoreFrontmost() { return false; } },
      encodeFrames: async ({ outputFile }) => {
        exported.push(captureMode);
        await writeFile(outputFile, 'mp4');
        return { width: 640, height: 360, fps: 60, duration: 0.1, frames: 6, codec: 'h264', audio: false };
      },
      recipe: { url: 'http://127.0.0.1:6021/', viewport: [640, 360], deviceScaleFactor: 1, duration: 0.03, steps: [] },
    });
  };
  await take('quality', [good, good]);
  await assert.rejects(take('quality', [good, short, good]), /recorded 640x310, expected 640x360/);
  // A headless take is exempt: its frames may be smaller than the scale asks for.
  await take('headless', [good, short, good]);
  assert.deepEqual(exported, ['quality', 'headless']);
});

test('a handback refused after the browser closed does not warn about clicks in the take (#36)', async (t) => {
  const printed = t.mock.method(console, 'error', () => {});
  const window = createFakeChromeWindow();
  const focusController = {
    async captureFrontmost() { return 'com.example.Editor'; },
    async restoreFrontmost() { return !window.state.browserClosed; },
  };
  const take = await (await takeInFakeWindow(t, window, { viewport: [1000, 600], windowless: false }, { focusController })).result;
  assert.equal(take.warnings.length, 1);
  assert.match(take.warnings[0], /^Focus was not returned to com\.example\.Editor after the take/);
  assert.doesNotMatch(take.warnings[0], /in front|clicks/);
  assert.equal(printed.mock.callCount(), 1);
});
