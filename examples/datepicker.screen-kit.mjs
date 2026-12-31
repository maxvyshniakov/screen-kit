/**
 * Cinematic showcase recipe for a datepicker with presets and date ranges.
 * Demonstrates Increment 3: orthographic tilt, hard cuts with ground fades, 12-layer DoF lens,
 * semantic `ruido` UI sound, and flat wide finale.
 *
 * From the repository root, serve the fixture on port 6012 with:
 *   node -e "import('./test/fixtures/benchmarks/datepicker-fixture.mjs').then((m) => m.startDatepickerFixtureServer({ port: 6012 }))"
 * and pass `--config examples/datepicker.screen-kit.mjs`, or point DATEPICKER_URL at another server.
 */
const base = process.env.DATEPICKER_URL ?? 'http://127.0.0.1:6012';
const captureMode = process.env.SCREEN_KIT_CAPTURE_MODE ?? 'quality';

const ISO = { pitch: 46, yaw: -21 };
const OPENING = { pitch: 36, yaw: -8 };

export const timelinePresentation = {
  stage: {
    width: 2400,
    height: 1500,
    padding: 0,
    background: {
      type: 'solid',
      color: '#ffffff',
    },
    color: 'source',
  },
  window: {
    frame: 'none',
    shadow: false,
    borderRadius: 0,
    x: 640,
    y: 435,
    width: 1120,
    height: 630,
  },
  camera: {
    outputWidth: 1680,
    outputHeight: 945,
    keyframes: [
      // Shot 1 (0..4.4s): Opening on the presets rail, gentle drift as "Last 30 days" is chosen.
      { t: 0, x: 1000, y: 720, zoom: 1.48, ...OPENING, easing: 'linear', fadeIn: 0.9 },
      { t: 4.4, x: 1015, y: 735, zoom: 1.60, ...OPENING, easing: 'linear' },
      // Shot 2 (4.4..9.8s): Hard cut to November calendar grid, ISO tilt, custom range pick.
      { t: 4.4, x: 1365, y: 735, zoom: 1.56, ...ISO, easing: 'linear', fadeIn: 0.45 },
      { t: 9.8, x: 1385, y: 760, zoom: 1.70, ...ISO, easing: 'linear' },
      // Shot 3 (9.8..12.2s): Hard cut to footer + Apply confirmation, ISO tilt.
      { t: 9.8, x: 1350, y: 900, zoom: 1.60, ...ISO, easing: 'linear', fadeIn: 0.45 },
      { t: 12.2, x: 1370, y: 905, zoom: 1.74, ...ISO, easing: 'linear' },
      // Shot 4 (12.2..end): Flat wide finale (lens auto-disables on flat shot in a tilted film).
      { t: 12.2, x: 1200, y: 750, zoom: 1.48, pitch: 0, yaw: 0, easing: 'linear', fadeIn: 0.6 },
      { t: 14.8, x: 1200, y: 750, zoom: 1.28, pitch: 0, yaw: 0, easing: 'ease-out', fadeOut: 0.6 },
    ],
    lens: {
      blur: 0.05,
      band: 130,
      focus: [
        { t: 0, target: 'pointer' },
        { t: 9.8, target: [810, 468], easing: 'ease-in-out' },
      ],
    },
  },
  overlays: {
    cursor: { enabled: true, style: 'macos' },
    ripples: { enabled: true },
    gestures: { enabled: false },
    keystrokes: { enabled: true },
  },
  audio: {
    timbre: 'wood',
    cues: true,
  },
  outputs: ['web-loop'],
};

export default {
  cwd: '.',
  defaults: {
    source: 'browser',
    base,
    captureMode,
    format: 'mp4',
    viewport: [1120, 630],
    deviceScaleFactor: 3,
    fps: 60,
    themes: ['light'],
  },
  recipes: {
    'datepicker-custom-range': {
      url: '/',
      ready: '[data-date="2026-11-24"]',
      initialPointer: [315, 215],
      tail: 0.6,
      steps: [
        { type: 'pause', duration: 1.5, label: 'Start from the last 7 days' },
        {
          type: 'click',
          target: '[data-preset="last-30"]',
          moveDuration: 0.7,
          hold: 0.08,
          sound: 'select',
          label: 'Choose the last 30 days',
        },
        { type: 'pause', duration: 2.2 },
        {
          type: 'click',
          target: '[data-date="2026-11-04"]',
          moveDuration: 0.8,
          hold: 0.08,
          settle: 0.4,
          sound: 'tap',
          label: 'Start a custom range',
        },
        // Nov 4 and Nov 18 share a weekday: crossing the week first shows the preview growing day by day.
        { type: 'move', target: '[data-date="2026-11-12"]', duration: 0.7, label: 'Preview the span' },
        { type: 'move', target: '[data-date="2026-11-18"]', duration: 0.7 },
        { type: 'pause', duration: 0.3 },
        {
          type: 'click',
          target: '[data-date="2026-11-18"]',
          moveDuration: 0.1,
          hold: 0.08,
          sound: 'select',
          label: 'Finish the range',
        },
        { type: 'pause', duration: 1.8 },
        {
          type: 'click',
          target: '[data-action="apply"]',
          moveDuration: 0.7,
          hold: 0.08,
          sound: { cue: 'success', volume: 0.6 },
          label: 'Apply the range',
        },
        { type: 'pause', duration: 4.0 },
        {
          type: 'eval',
          eval: `
            const s = window.__datepickerBenchmark;
            if (!s) throw Error('Datepicker benchmark state missing');
            const expected = {
              applied: true,
              activePreset: 'custom',
              startDate: '2026-11-04',
              endDate: '2026-11-18',
            };
            for (const [key, value] of Object.entries(expected)) {
              if (s[key] !== value) throw Error('Expected ' + key + ' ' + value + ', got ' + JSON.stringify(s));
            }
          `,
        },
      ],
    },
  },
};
