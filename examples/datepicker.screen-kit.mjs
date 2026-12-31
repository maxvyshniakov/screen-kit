/**
 * Consumer recipe example for a datepicker with presets and date ranges.
 * Targets the self-contained benchmark fixture; from the repository root, serve it on port 6012 with
 * `node -e "import('./test/fixtures/benchmarks/datepicker-fixture.mjs').then((m) => m.startDatepickerFixtureServer({ port: 6012 }))"`
 * and pass `--config examples/datepicker.screen-kit.mjs`, or point DATEPICKER_URL at another server of the same page.
 */
const base = process.env.DATEPICKER_URL ?? 'http://127.0.0.1:6012';
const captureMode = process.env.SCREEN_KIT_CAPTURE_MODE ?? 'quality';

export const timelinePresentation = {
  stage: {
    width: 1920,
    height: 1140,
    padding: 140,
    background: {
      type: 'gradient',
      angle: 135,
      stops: [
        { color: '#ffffff', offset: 0 },
        { color: '#f1f5f9', offset: 1 },
      ],
    },
  },
  window: {
    frame: 'browser',
    title: 'Datepicker · Presets and ranges',
    width: 1440,
    height: 810,
  },
  camera: {
    outputWidth: 1680,
    outputHeight: 945,
    keyframes: [
      { t: 0, x: 960, y: 570, zoom: 1.0, easing: 'linear' },
      { t: 1.8, x: 890, y: 575, zoom: 1.16, easing: 'ease-in-out' },
      { t: 5.6, x: 1030, y: 575, zoom: 1.24, easing: 'ease-in-out' },
      { t: 10.0, x: 1030, y: 625, zoom: 1.24, easing: 'ease-in-out' },
      { t: 12.6, x: 960, y: 570, zoom: 1.0, easing: 'ease-in-out' },
    ],
  },
  overlays: {
    cursor: { enabled: true, style: 'macos' },
    ripples: { enabled: true },
    gestures: { enabled: true },
    keystrokes: { enabled: true },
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
    fps: 60,
    themes: ['light'],
  },
  recipes: {
    'datepicker-custom-range': {
      url: '/',
      ready: '[data-date="2026-11-24"]',
      initialPointer: [560, 580],
      tail: 0.6,
      steps: [
        { type: 'pause', duration: 1.6, label: 'Start from the last 7 days' },
        {
          type: 'click',
          target: '[data-preset="last-30"]',
          moveDuration: 0.7,
          hold: 0.08,
          label: 'Choose the last 30 days',
        },
        { type: 'pause', duration: 2.2 },
        {
          type: 'click',
          target: '[data-date="2026-11-04"]',
          moveDuration: 0.8,
          hold: 0.08,
          settle: 0.4,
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
          label: 'Finish the range',
        },
        { type: 'pause', duration: 1.6 },
        {
          type: 'click',
          target: '[data-action="apply"]',
          moveDuration: 0.7,
          hold: 0.08,
          label: 'Apply the range',
        },
        { type: 'pause', duration: 2.2 },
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
