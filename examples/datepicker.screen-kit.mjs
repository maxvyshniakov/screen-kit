/**
 * Cinematic ROI showcase recipe for a datepicker with presets and date ranges.
 * Demonstrates dynamic camera zoom into each Region of Interest (presets rail → November calendar
 * range → footer & Apply button → flat wide pullback), shifting orthographic tilt angles,
 * pointer-tracking DoF optical lens with smooth tilt-coupled bloom/dissolve, and semantic `ruido` SFX.
 *
 * From the repository root, serve the fixture on port 6012 with:
 *   node -e "import('./test/fixtures/benchmarks/datepicker-fixture.mjs').then((m) => m.startDatepickerFixtureServer({ port: 6012 }))"
 * and pass `--config examples/datepicker.screen-kit.mjs`, or point DATEPICKER_URL at another server.
 */
const base = process.env.DATEPICKER_URL ?? 'http://127.0.0.1:6012';
const captureMode = process.env.SCREEN_KIT_CAPTURE_MODE ?? 'quality';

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
      // 0..1.0s: Establishing flat wide view so the viewer reads the full datepicker.
      { t: 0, x: 1200, y: 750, zoom: 1.38, pitch: 0, yaw: 0, easing: 'linear', fadeIn: 0.6 },
      { t: 0.9, x: 1200, y: 750, zoom: 1.40, pitch: 0, yaw: 0, easing: 'linear' },

      // 0.9..3.6s: Smooth cinematic push-in to ROI 1 (left presets rail) with right-leaning tilt.
      { t: 1.9, x: 965, y: 695, zoom: 2.35, pitch: 28, yaw: 12, easing: 'quint-in-out' },
      { t: 3.7, x: 980, y: 710, zoom: 2.48, pitch: 30, yaw: 14, easing: 'linear' },

      // 3.7..8.8s: Smooth sweep & angle shift to ROI 2 (November calendar grid) as custom range is picked.
      { t: 4.8, x: 1385, y: 720, zoom: 2.45, pitch: 36, yaw: -16, easing: 'quint-in-out' },
      { t: 8.6, x: 1405, y: 755, zoom: 2.62, pitch: 38, yaw: -18, easing: 'linear' },

      // 8.6..11.6s: Smooth glide & angle ease to ROI 3 (footer summary + blue Apply button).
      { t: 9.6, x: 1345, y: 890, zoom: 2.60, pitch: 24, yaw: -8, easing: 'quint-in-out' },
      { t: 11.6, x: 1365, y: 895, zoom: 2.72, pitch: 22, yaw: -6, easing: 'linear' },

      // 11.6..end: Smooth leveling pullback to flat wide finale (DoF dissolves smoothly to 0°/0°).
      { t: 13.0, x: 1200, y: 750, zoom: 1.38, pitch: 0, yaw: 0, easing: 'quint-in-out' },
      { t: 14.8, x: 1200, y: 750, zoom: 1.35, pitch: 0, yaw: 0, easing: 'linear', fadeOut: 0.6 },
    ],
    lens: {
      blur: 0.048,
      band: 125,
      focus: [
        { t: 0, target: 'pointer' },
        { t: 8.6, target: 'pointer', easing: 'linear' },
        { t: 9.4, target: [760, 468], easing: 'ease-in-out' },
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
        { type: 'pause', duration: 1.6, label: 'Start from the last 7 days' },
        {
          type: 'click',
          target: '[data-preset="last-30"]',
          moveDuration: 0.7,
          hold: 0.08,
          sound: 'select',
          label: 'Choose the last 30 days',
        },
        { type: 'pause', duration: 2.1 },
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
