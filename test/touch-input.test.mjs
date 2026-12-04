import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { encodePcm16Wav } from '../src/audio-mix.mjs';
import { narrateTimeline } from '../src/narration.mjs';
import {
  PATH_EASINGS,
  buildBrowserLaunchArgs,
  captureBrowserTake,
  minimumJerkTrajectory,
  validateEventTrack,
  validateTakeInput,
} from '../src/take-browser.mjs';
import { computeOverlaysAtTime } from '../src/timeline-scene.mjs';
import { TOUCH_LIFT_DURATION, compileCursorSamples, compileTimeline, sampleCursor } from '../src/timeline.mjs';

const dummyFrame = (
  await sharp({ create: { width: 39, height: 84, channels: 3, background: '#0f172a' } }).png().toBuffer()
).toString('base64');

/** A Playwright stand-in that records the context options, mouse use and CDP touch dispatches. */
function mockPlaywright({ coarse = true } = {}) {
  const trace = { contextOptions: null, launchArgs: null, mouse: [], touches: [] };
  const playwright = {
    chromium: {
      async launch(opts) {
        trace.launchArgs = opts.args;
        return {
          async newContext(contextOptions) {
            trace.contextOptions = contextOptions;
            return {
              async newPage() {
                return {
                  async goto() {},
                  async evaluate(fn) {
                    if (typeof fn === 'function' && String(fn).includes('pointer: coarse')) return coarse;
                    return true;
                  },
                  mouse: {
                    async move(x, y) { trace.mouse.push(['move', x, y]); },
                    async down() { trace.mouse.push(['down']); },
                    async up() { trace.mouse.push(['up']); },
                    async wheel() { trace.mouse.push(['wheel']); },
                  },
                  keyboard: { async press() {}, async down() {}, async up() {}, async type() {} },
                };
              },
              async newCDPSession() {
                let listener = null;
                return {
                  on(event, fn) { if (event === 'Page.screencastFrame') listener = fn; },
                  async send(method, params) {
                    if (method === 'Input.dispatchTouchEvent') trace.touches.push(params);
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
  return { playwright, trace };
}

const fakeEncode = async ({ outputFile, targetDuration }) => {
  await writeFile(outputFile, Buffer.from('mp4'));
  return {
    width: 1170,
    height: 2532,
    fps: 60,
    duration: Math.max(0.5, targetDuration),
    frames: Math.max(30, Math.round(targetDuration * 60)),
    codec: 'h264',
    audio: false,
  };
};

test('validateTakeInput accepts mouse and touch only', () => {
  assert.equal(validateTakeInput('mouse'), 'mouse');
  assert.equal(validateTakeInput('touch'), 'touch');
  for (const bad of ['phone', '', null, undefined, true]) {
    assert.throws(() => validateTakeInput(bad), /Invalid browser take input/);
  }
});

const touchPathSamples = (options) => minimumJerkTrajectory({ arc: 0, includeStart: false, ...options });

test('a straight eased trajectory spans the path at the sample rate, ends exactly at its target, and follows the easing', () => {
  const linear = touchPathSamples({ from: [10, 400], to: [310, 400], duration: 0.5, easing: 'linear', sampleRate: 60 });
  assert.equal(linear.length, 30);
  assert.deepEqual(linear.at(-1), { t: 0.5, x: 310, y: 400 });
  assert.equal(linear[14].x, 160, 'linear progress is proportional to time');
  for (let i = 1; i < linear.length; i += 1) assert.ok(linear[i].t > linear[i - 1].t);

  const jerk = touchPathSamples({ from: [0, 0], to: [0, 300], duration: 0.5 });
  const firstStep = jerk[0].y;
  const middleStep = jerk[15].y - jerk[14].y;
  assert.ok(middleStep > firstStep * 5, 'minimum-jerk starts gently and peaks mid-path');

  const easeIn = touchPathSamples({ from: [0, 0], to: [300, 0], duration: 0.5, easing: 'ease-in' });
  assert.ok(easeIn.at(-1).x - easeIn.at(-2).x > 20, 'ease-in keeps the finger fast at release (a flick)');

  assert.deepEqual(touchPathSamples({ from: [0, 0], to: [5, 5], duration: 0 }), [{ t: 0, x: 5, y: 5 }]);
  assert.throws(() => touchPathSamples({ from: [0, 0], to: [5, 5], duration: 0.2, easing: 'bounce' }), /Unsupported path easing/);
  assert.ok(PATH_EASINGS.includes('minimum-jerk'));
});

test('buildBrowserLaunchArgs enables the Touch Events API only for touch input', () => {
  assert.ok(buildBrowserLaunchArgs({ input: 'touch' }).includes('--touch-events=enabled'));
  assert.ok(!buildBrowserLaunchArgs({ input: 'mouse' }).includes('--touch-events=enabled'));
  assert.ok(!buildBrowserLaunchArgs({}).includes('--touch-events=enabled'));
});

test('a touch take emulates a phone, drives every touch step through CDP touch events, and never moves the mouse', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-touch-mock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { playwright, trace } = mockPlaywright();

  const captured = await captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'headless',
    playwright,
    encodeFrames: fakeEncode,
    recipe: {
      url: 'https://example.test/picker',
      input: 'touch',
      viewport: [390, 844],
      deviceScaleFactor: 3,
      fps: 60,
      tail: 0.01,
      steps: [
        { type: 'tap', target: [195, 300], label: 'open picker' },
        { type: 'swipe', from: [195, 500], deltaX: -150, duration: 0.1, easing: 'ease-in', label: 'next month' },
        {
          type: 'longPress',
          target: [60, 400],
          hold: 0.05,
          path: [[200, 400], { to: [380, 420], duration: 0.05, hold: 0.05 }],
          releaseHold: 0,
          label: 'select range',
        },
        { type: 'touchdown', x: 100, y: 700 },
        { type: 'touchmove', deltaY: 120, duration: 0.05 },
        { type: 'touchup' },
      ],
    },
  });

  assert.equal(trace.contextOptions.hasTouch, true);
  assert.equal(trace.contextOptions.isMobile, true);
  assert.equal(trace.contextOptions.deviceScaleFactor, 3);
  assert.ok(trace.launchArgs.includes('--touch-events=enabled'));
  assert.deepEqual(trace.mouse, [], 'a touch take never moves or presses the mouse');

  const types = trace.touches.map((entry) => entry.type);
  assert.equal(types.filter((type) => type === 'touchStart').length, 4);
  assert.equal(types.filter((type) => type === 'touchEnd').length, 4);
  assert.ok(types.filter((type) => type === 'touchMove').length >= 6);
  assert.deepEqual(trace.touches[0].touchPoints.map(({ x, y }) => [x, y]), [[195, 300]]);
  assert.deepEqual(trace.touches[1], { type: 'touchEnd', touchPoints: [] });
  // The swipe ends exactly at its delta; the long press visits its waypoints in order.
  const swipeEnd = trace.touches[types.indexOf('touchEnd', 2) - 1].touchPoints[0];
  assert.deepEqual([swipeEnd.x, swipeEnd.y], [45, 500]);
  const moves = trace.touches.filter((entry) => entry.type === 'touchMove').map((entry) => entry.touchPoints[0]);
  assert.ok(moves.some((point) => point.x === 200 && point.y === 400));
  assert.ok(moves.some((point) => point.x === 380 && point.y === 420));
  assert.deepEqual([moves.at(-1).x, moves.at(-1).y], [100, 820]);

  const track = captured.eventTrackData;
  validateEventTrack(track);
  assert.equal(track.input, 'touch');
  assert.equal(captured.source.input, 'touch');
  const pointerEvents = track.events.filter((event) => event.type.startsWith('pointer'));
  assert.ok(pointerEvents.length > 0);
  assert.ok(pointerEvents.every((event) => event.pointerType === 'touch'));
  assert.equal(track.events[0].type, 'step', 'no initial hover position is recorded for a finger');
  const gestures = track.events.filter((event) => event.type === 'gesture');
  assert.deepEqual(gestures.map((event) => event.kind), ['swipe', 'drag']);
  assert.deepEqual([gestures[0].deltaX, gestures[0].deltaY], [-150, 0]);
  assert.deepEqual([gestures[1].x, gestures[1].y, gestures[1].deltaX, gestures[1].deltaY], [60, 400, 320, 20]);
  for (let i = 1; i < track.events.length; i += 1) assert.ok(track.events[i].t >= track.events[i - 1].t);
  assert.deepEqual(
    track.events.filter((event) => event.type === 'step').map((event) => event.label),
    ['open picker', 'next month', 'select range'],
  );
});

test('touch and mouse steps refuse the other input, and a page without (pointer: coarse) fails the take', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-touch-reject-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = (recipe, options = {}) => captureBrowserTake({
    out: join(dir, String(Math.random()).slice(2)),
    captureMode: 'headless',
    playwright: mockPlaywright(options).playwright,
    encodeFrames: fakeEncode,
    recipe: { url: 'https://example.test/', viewport: [390, 844], tail: 0.01, ...recipe },
  });

  await assert.rejects(run({ input: 'touch', steps: [{ type: 'click', target: [10, 10] }] }), /drives a mouse; use tap/);
  await assert.rejects(run({ input: 'touch', steps: [['click', [10, 10]]] }), /use \{ type: "tap" \}/);
  await assert.rejects(run({ steps: [{ type: 'tap', target: [10, 10] }] }), /set input: "touch"/);
  await assert.rejects(run({ input: 'phone', steps: [] }), /Invalid browser take input/);
  await assert.rejects(run({ input: 'touch', steps: [{ type: 'touchup' }] }), /touchup while no finger is down/);
  await assert.rejects(run({ input: 'touch', steps: [{ type: 'touchmove', to: [5, 5] }] }), /needs a finger down/);
  await assert.rejects(
    run({ input: 'touch', steps: [{ type: 'touchdown', x: 1, y: 1 }, { type: 'touchdown', x: 2, y: 2 }] }),
    /already down/,
  );
  await assert.rejects(run({ input: 'touch', steps: [] }, { coarse: false }), /does not match \(pointer: coarse\)/);
});

/** A touch event track: tap, then a swipe whose finger lifts at 1.5 s. */
function touchTrack() {
  return {
    version: 1,
    captureMode: 'headless',
    input: 'touch',
    viewport: { width: 390, height: 844, deviceScaleFactor: 3 },
    video: { file: 'take.mp4', width: 1170, height: 2532, fps: 60, duration: 3, frames: 180 },
    startedAt: '2026-12-04T00:00:00.000Z',
    events: [
      { t: 0.5, type: 'pointerdown', x: 100, y: 200, button: 'left', pointerType: 'touch' },
      { t: 0.56, type: 'pointerup', x: 100, y: 200, button: 'left', pointerType: 'touch' },
      { t: 1, type: 'pointerdown', x: 300, y: 500, button: 'left', pointerType: 'touch' },
      { t: 1, type: 'gesture', kind: 'swipe', x: 300, y: 500, deltaX: -200, deltaY: 0, duration: 0.5, pointerType: 'touch' },
      ...Array.from({ length: 30 }, (_, i) => ({
        t: Number((1 + (i + 1) / 60).toFixed(4)),
        type: 'pointermove',
        x: Number((300 - ((i + 1) / 30) * 200).toFixed(2)),
        y: 500,
        pointerType: 'touch',
      })),
      { t: 1.5, type: 'pointerup', x: 100, y: 500, button: 'left', pointerType: 'touch' },
      { t: 1.6, type: 'gesture', kind: 'drag', x: 50, y: 50, deltaX: 10, deltaY: 0, duration: 0.2, pointerType: 'touch' },
    ],
  };
}

test('touch events compile into a finger that shows only while touching and fades after lift', () => {
  const samples = compileCursorSamples(touchTrack().events, 3);
  const cursor = { enabled: true, style: 'finger', samples };
  assert.deepEqual(sampleCursor(cursor, 0.2), { x: 100, y: 200, pressed: false, visible: false });
  assert.equal(sampleCursor(cursor, 0.52).visible, true);
  assert.equal(sampleCursor(cursor, 0.52).pressed, true);
  assert.deepEqual(
    [sampleCursor(cursor, 0.6).pressed, sampleCursor(cursor, 0.6).visible],
    [false, true],
    'the lifted finger lingers while it fades',
  );
  assert.equal(sampleCursor(cursor, 0.56 + TOUCH_LIFT_DURATION + 0.01).visible, false);
  assert.equal(sampleCursor(cursor, 1.25).pressed, true);
  assert.equal(sampleCursor(cursor, 2).visible, false);
  // The touch gesture summaries add no cursor positions of their own.
  assert.ok(!samples.some((sample) => sample.x === 50 && sample.y === 50));
});

test('a touch timeline defaults to the finger cursor, keeps tap ripples and the swipe pill, and gates the drag pill', () => {
  const timeline = compileTimeline({ eventTrack: touchTrack(), recipe: {} });
  assert.equal(timeline.overlays.cursor.style, 'finger');
  assert.equal(timeline.overlays.ripples.length, 2);
  assert.deepEqual(timeline.overlays.gestures.map((gesture) => gesture.kind), ['swipe']);

  const withDrag = compileTimeline({ eventTrack: touchTrack(), recipe: { overlays: { gestures: { includeDrag: true } } } });
  assert.deepEqual(withDrag.overlays.gestures.map((gesture) => gesture.kind), ['swipe', 'drag']);

  const explicit = compileTimeline({ eventTrack: touchTrack(), recipe: { overlays: { cursor: { style: 'dot' } } } });
  assert.equal(explicit.overlays.cursor.style, 'dot');

  const mouseTrack = { ...touchTrack(), input: undefined, events: [{ t: 0, type: 'pointermove', x: 1, y: 1 }] };
  assert.equal(compileTimeline({ eventTrack: mouseTrack, recipe: {} }).overlays.cursor.style, 'macos');

  assert.throws(
    () => compileTimeline({ eventTrack: mouseTrack, recipe: { overlays: { cursor: { style: 'finger' } } } }),
    /"finger" needs a touch take/,
  );
  // An explicit mouse gesture of kind drag keeps its pill; only touch drags are gated.
  const mouseDrag = { ...mouseTrack, events: [{ t: 0, type: 'gesture', kind: 'drag', x: 1, y: 1, deltaX: 5, deltaY: 0, duration: 0.3 }] };
  assert.deepEqual(compileTimeline({ eventTrack: mouseDrag, recipe: {} }).overlays.gestures.map((g) => g.kind), ['drag']);

  assert.throws(() => validateEventTrack({ ...touchTrack(), input: 'pen' }), /input must be one of mouse, touch/);
  const penEvent = { ...touchTrack(), events: [{ t: 0, type: 'pointerdown', x: 1, y: 1, button: 'left', pointerType: 'pen' }] };
  assert.throws(() => validateEventTrack(penEvent), /pointerType must be one of mouse, touch/);
});

test('the finger trails while it moves, has no hold ring, and swells and fades after lift', () => {
  const timeline = compileTimeline({ eventTrack: touchTrack(), recipe: {} });
  const moving = computeOverlaysAtTime(timeline, 1.25, 390, 844);
  assert.equal(moving.cursor.style, 'finger');
  assert.equal(moving.cursor.opacity, 1);
  assert.equal(moving.cursor.pressScale, 1);
  assert.equal(moving.cursor.viewportScale, 1, 'the finger is sized in viewport CSS px');
  assert.ok(moving.cursor.trail.length >= 3, `expected a trail, got ${moving.cursor.trail.length}`);
  assert.ok(moving.cursor.trail.every((point, i, all) => i === 0 || point.opacity < all[i - 1].opacity));
  assert.ok(!moving.ripples.some((ripple) => String(ripple.key).startsWith('hold-ring')));

  const holding = computeOverlaysAtTime(timeline, 0.52, 390, 844);
  assert.deepEqual(holding.cursor.trail, [], 'a still finger has no trail');

  const lifting = computeOverlaysAtTime(timeline, 1.6, 390, 844);
  assert.ok(lifting.cursor.opacity > 0 && lifting.cursor.opacity < 1);
  assert.ok(lifting.cursor.pressScale > 1);
  assert.equal(computeOverlaysAtTime(timeline, 2.2, 390, 844).cursor, null);
});

test('narration holds keep a lifted finger hidden and add no mouse moves to a touch track', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-touch-narrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pcm = Buffer.alloc(24000 * 2 * 2);
  for (let i = 0; i < pcm.length / 2; i += 1) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * 8000), i * 2);
  await writeFile(join(dir, 'step-0.wav'), encodePcm16Wav(pcm, { sampleRate: 24000, channels: 1 }));

  const track = touchTrack();
  track.events.unshift({ t: 0, type: 'step', index: 0, label: 'tap' });
  track.events.splice(3, 0, { t: 0.9, type: 'step', index: 1, label: 'swipe' });
  const timeline = compileTimeline({ eventTrack: track, recipe: {} });
  timeline.steps[0] = { ...timeline.steps[0], narration: 'Tap the date field.', audioFile: 'step-0.wav' };

  const narrated = await narrateTimeline({
    timeline,
    eventTrack: track,
    cwd: dir,
    outDir: join(dir, 'narrated'),
    aligner: 'proportional',
    padVideo: false,
    writeSubtitles: false,
  });
  assert.ok(narrated.paddedSeconds > 0.5, `expected a narration hold, got ${narrated.paddedSeconds}`);
  const holdStart = narrated.steps[0].origEnd + narrated.steps[0].shiftBefore;
  const holdEnd = holdStart + narrated.steps[0].padDuration;
  const cursor = narrated.timeline.overlays.cursor;
  for (let at = holdStart; at <= holdEnd; at += 0.05) {
    assert.equal(sampleCursor(cursor, at).visible, false, `finger visible during the hold at ${at}`);
  }
  const retimed = JSON.parse(await readFile(narrated.eventTrackFile, 'utf8'));
  const pointerEvents = retimed.events.filter((event) => event.type.startsWith('pointer'));
  assert.ok(pointerEvents.every((event) => event.pointerType === 'touch'), 'no mouse pointermoves in a touch track');
});

test('real headless Chromium matches (pointer: coarse) and receives real touch events from tap, swipe and long-press drag', {
  skip: !process.env.SCREEN_KIT_BROWSER_TESTS,
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'screen-kit-touch-real-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  html, body { margin: 0; background: rgb(18, 28, 45); font: 16px system-ui; }
  #tap { position: absolute; left: 20px; top: 20px; width: 150px; height: 60px; }
  #rail { position: absolute; left: 0; top: 120px; width: 390px; height: 160px; overflow-x: auto; display: flex; scroll-snap-type: x mandatory; }
  #rail div { flex: 0 0 390px; height: 160px; scroll-snap-align: start; }
  #pad { position: absolute; left: 20px; top: 320px; width: 350px; height: 300px; background: rgb(40, 60, 90); touch-action: none; }
</style></head>
<body>
  <button id="tap">Open</button>
  <div id="rail"><div style="background:#345">A</div><div style="background:#543">B</div><div style="background:#354">C</div></div>
  <div id="pad"></div>
  <script>
    const s = window.__touch = {
      coarse: matchMedia('(pointer: coarse)').matches,
      hoverNone: matchMedia('(hover: none)').matches,
      touchApi: 'ontouchstart' in window,
      maxTouchPoints: navigator.maxTouchPoints,
      counts: {}, pointerTypes: [], tapped: false, mouseEvents: 0, padStart: null, padMoves: [], padEnd: null,
    };
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
      document.addEventListener(type, (e) => { s.counts[type] = (s.counts[type] ?? 0) + 1; }, { passive: true, capture: true });
    }
    document.addEventListener('pointerdown', (e) => s.pointerTypes.push(e.pointerType), true);
    // A tap fires compatibility mouse events, as on a phone; only a moved mouse would lack firesTouchEvents.
    for (const type of ['mousemove', 'mouseover']) {
      document.addEventListener(type, (e) => { if (!e.sourceCapabilities?.firesTouchEvents) s.mouseEvents++; }, true);
    }
    document.getElementById('tap').addEventListener('click', () => { s.tapped = true; });
    const pad = document.getElementById('pad');
    pad.addEventListener('touchstart', (e) => { s.padStart = performance.now(); });
    pad.addEventListener('touchmove', (e) => {
      const p = e.touches[0];
      s.padMoves.push([Math.round(p.clientX), Math.round(p.clientY), Math.round(performance.now() - s.padStart)]);
    });
    pad.addEventListener('touchend', () => { s.padEnd = performance.now() - s.padStart; });
  </script>
</body></html>`;

  const server = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  const { port } = server.address();

  const captured = await captureBrowserTake({
    out: join(dir, 'take'),
    captureMode: 'headless',
    recipe: {
      url: `http://127.0.0.1:${port}/`,
      input: 'touch',
      viewport: [390, 844],
      deviceScaleFactor: 3,
      fps: 30,
      tail: 0.1,
      steps: [
        { type: 'tap', target: '#tap', label: 'tap' },
        { type: 'swipe', from: [330, 200], to: [40, 200], duration: 0.3, label: 'swipe rail', settle: 0.6 },
        { type: 'longPress', target: [60, 400], hold: 0.5, path: [[200, 420], { to: [340, 560], hold: 0.2 }], label: 'press and drag' },
        {
          type: 'eval',
          eval: `
            const s = window.__touch;
            if (!s.coarse || !s.hoverNone) throw Error('media queries: ' + JSON.stringify(s));
            if (!s.touchApi || s.maxTouchPoints < 1) throw Error('touch API: ' + JSON.stringify(s));
            if (devicePixelRatio !== 3) throw Error('devicePixelRatio: ' + devicePixelRatio);
            if (innerWidth !== 390) throw Error('layout width: ' + innerWidth);
            if (!s.tapped) throw Error('tap did not click');
            if (s.mouseEvents !== 0) throw Error('mouse events reached the page: ' + s.mouseEvents);
            if (s.pointerTypes.some((type) => type !== 'touch')) throw Error('pointer types: ' + s.pointerTypes);
            const rail = document.getElementById('rail');
            if (rail.scrollLeft < 300) throw Error('swipe did not scroll the rail: ' + rail.scrollLeft);
            if ((s.counts.touchstart ?? 0) !== 3 || (s.counts.touchend ?? 0) !== 3) throw Error('touch counts: ' + JSON.stringify(s.counts));
            if ((s.counts.touchmove ?? 0) < 10) throw Error('too few touchmoves: ' + JSON.stringify(s.counts));
            if (!s.padMoves.length || s.padMoves[0][2] < 450) throw Error('long press moved before its hold: ' + JSON.stringify(s.padMoves[0]));
            const last = s.padMoves.at(-1);
            if (last[0] !== 340 || last[1] !== 560) throw Error('drag did not reach its end: ' + JSON.stringify(last));
            if (s.padEnd - last[2] < 150) throw Error('finger lifted before its hold at the end: ' + (s.padEnd - last[2]));
          `,
        },
      ],
    },
  });

  const track = validateEventTrack(JSON.parse(await readFile(captured.eventTrack, 'utf8')));
  assert.equal(track.input, 'touch');
  assert.deepEqual(track.viewport, { width: 390, height: 844, deviceScaleFactor: 3 });
  assert.deepEqual(track.events.filter((event) => event.type === 'gesture').map((event) => event.kind), ['swipe', 'drag']);
  const timeline = compileTimeline({ eventTrack: track, recipe: {} });
  assert.equal(timeline.overlays.cursor.style, 'finger');
});
