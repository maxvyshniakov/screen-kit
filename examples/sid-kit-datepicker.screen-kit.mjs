/**
 * Showcase film of the real sid-kit DatePicker (story "Range with presets"): one continuous take in which
 * the camera travels trigger -> presets -> date range -> Done and settles on the new value, moving in for
 * each input and back out to show what it changed. The lens axis follows the tilted rows
 * (`camera.lens.angle: 'auto'`), so the range in focus stays sharp from its first day to its last.
 *
 * Serve a static sid-kit Storybook (`apps/storybook/storybook-static`) on port 6031, or point
 * SID_KIT_STORYBOOK_URL at one, and pass `--config examples/sid-kit-datepicker.screen-kit.mjs`.
 */
const base = process.env.SID_KIT_STORYBOOK_URL ?? 'http://127.0.0.1:6031';
const captureMode = process.env.SCREEN_KIT_CAPTURE_MODE ?? 'quality';

// The story's presets count from today, so the film picks its range in the current month: two weeks from
// the first Friday to a Friday, wherever the month puts them.
const now = new Date();
const firstWeekday = new Date(now.getFullYear(), now.getMonth(), 1).getDay();
const startDay = 1 + ((5 - firstWeekday + 7) % 7);
const isoDay = (day) =>
  [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
// The pointer rests beside the text it picks, here and on the other targets, so it never covers it.
const dayButton = (day) => ({ selector: `button[data-value="${isoDay(day)}"]`, offset: [5, 8] });

// What the camera and the lens look at, in viewport px. Calendar rows are 36 px apart.
const startRow = Math.floor((firstWeekday + startDay - 1) / 7);
const TRIGGER = [560, 206];
const POPOVER = [714, 392];
const PRESET = [475, 413];
const RANGE = [653, 369 + 36 * startRow];
const DONE = [978, 560];

const look = (t, [viewportX, viewportY], zoom, pitch, yaw, easing, extra) => ({
  t,
  viewportX,
  viewportY,
  zoom,
  pitch,
  yaw,
  easing,
  ...extra,
});

export const timelinePresentation = {
  stage: {
    width: 2400,
    height: 1600,
    padding: 0,
    // The white of a decoded take, one shade under #fff: the page has no edge against the stage.
    background: { type: 'solid', color: '#fdfdfd' },
    color: 'source',
  },
  window: { frame: 'none', shadow: false, borderRadius: 0, x: 640, y: 485, width: 1120, height: 630 },
  camera: {
    outputWidth: 1920,
    outputHeight: 1080,
    // Every move starts and ends at rest. Close-ups tilt, wide views level out, and the lens follows.
    keyframes: [
      // The closed field, flat.
      look(0, [560, 212], 2.4, 0, 0, 'linear', { fadeIn: 0.5 }),
      // In to the trigger, then back out while the popover opens.
      look(1.5, TRIGGER, 3.4, 32, -10, 'ease-in-out'),
      look(1.75, TRIGGER, 3.4, 32, -10, 'linear'),
      look(2.9, POPOVER, 2.15, 5, -2, 'ease-in-out'),
      look(3.05, POPOVER, 2.15, 5, -2, 'linear'),
      // In to the presets, and out to see the month fill.
      look(3.95, [520, 405], 3.4, 34, -14, 'ease-in-out'),
      look(4.3, [520, 405], 3.4, 34, -14, 'linear'),
      look(5.3, [690, 388], 2.3, 5, 2, 'ease-in-out'),
      look(5.45, [690, 388], 2.3, 5, 2, 'linear'),
      // In to the first day, out as the preview grows, and in again on the finished range.
      look(6.45, [690, RANGE[1] - 20], 3.75, 36, 12, 'ease-in-out'),
      look(6.8, [690, RANGE[1] - 20], 3.75, 36, 12, 'linear'),
      look(8.5, RANGE, 3.0, 32, 7, 'sine-in-out'),
      look(9.9, RANGE, 3.75, 36, 13, 'ease-in-out'),
      look(10.2, RANGE, 3.75, 36, 13, 'linear'),
      // Down to Done, then away to the new value. The popover leaves an empty page behind, so this one starts
      // fast: 21% of the way in 0.3 s of `ease-in`, the rest in 1.1 s of `ease-out`, at one speed where they meet.
      look(10.95, [930, 540], 3.1, 30, -9, 'ease-in-out'),
      look(11.05, [930, 540], 3.1, 30, -9, 'linear'),
      look(11.35, [851, 470], 2.96, 23.6, -7.1, 'ease-in'),
      look(12.45, [560, 212], 2.5, 0, 0, 'ease-out'),
      look(15.0, [560, 212], 2.35, 0, 0, 'sine-in-out', { fadeOut: 0.5 }),
    ],
    lens: {
      blur: 0.05,
      band: 150,
      focus: [
        { t: 0, target: TRIGGER },
        { t: 1.75, target: TRIGGER },
        { t: 2.9, target: POPOVER, easing: 'ease-in-out' },
        { t: 3.05, target: POPOVER },
        { t: 3.95, target: PRESET, easing: 'ease-in-out' },
        { t: 4.3, target: PRESET },
        { t: 5.3, target: RANGE, easing: 'ease-in-out' },
        { t: 10.2, target: RANGE },
        { t: 10.95, target: DONE, easing: 'ease-in-out' },
        { t: 11.25, target: DONE },
        { t: 11.55, target: TRIGGER, easing: 'ease-in-out' },
      ],
    },
  },
  overlays: {
    cursor: { enabled: true, style: 'macos', scale: 2.2 },
    ripples: { enabled: true },
    gestures: { enabled: false },
    keystrokes: { enabled: false },
  },
  audio: { timbre: 'wood', cues: true },
  outputs: [{ id: 'sid-kit-datepicker', format: 'mp4', codec: 'h264', width: 1920, height: 1080, fps: 60 }],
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
    'sid-kit-datepicker': {
      presentation: timelinePresentation,
      url: '/iframe.html?id=sid-kit-components-datepicker--range-with-presets&viewMode=story',
      ready: '[data-slot="popover-trigger"]',
      // The story's own usage note is not part of the component; hidden, it keeps its place in the layout.
      // Opening the picker once before the take keeps the cost of its first mount out of the film.
      prepare: [
        `document.querySelector('[data-slot="alert"]').style.visibility = 'hidden';`,
        ['click', '[data-slot="popover-trigger"]'],
        { pause: 0.8 },
        ['click', '[data-slot="popover-trigger"]'],
        { pause: 0.6 },
      ],
      initialPointer: [690, 300],
      tail: 0.6,
      steps: [
        { type: 'pause', duration: 0.8, label: 'Report period: last 7 days' },
        {
          type: 'click',
          target: '[data-slot="popover-trigger"]',
          moveDuration: 0.8,
          hold: 0.08,
          sound: 'open',
          label: 'Open the picker',
        },
        { type: 'pause', duration: 1.4 },
        {
          type: 'click',
          target: { role: 'option', name: 'This month', offset: [38, 5] },
          moveDuration: 0.8,
          hold: 0.08,
          sound: 'select',
          label: 'Choose this month',
        },
        { type: 'pause', duration: 1.4 },
        {
          type: 'click',
          target: dayButton(startDay),
          moveDuration: 0.9,
          hold: 0.08,
          settle: 0.4,
          sound: 'tap',
          label: 'Start a custom range',
        },
        // Both days share a weekday: crossing the week between them shows the preview growing.
        { type: 'move', target: dayButton(startDay + 6), duration: 0.6, label: 'Preview the span' },
        { type: 'move', target: dayButton(startDay + 14), duration: 0.6 },
        { type: 'pause', duration: 0.35 },
        {
          type: 'click',
          target: dayButton(startDay + 14),
          moveDuration: 0.1,
          hold: 0.08,
          sound: 'select',
          label: 'Finish the range',
        },
        { type: 'pause', duration: 1.6 },
        {
          type: 'click',
          target: { role: 'button', name: 'Done', offset: [15, 8] },
          moveDuration: 0.9,
          hold: 0.08,
          sound: { cue: 'success', volume: 0.6 },
          label: 'Apply the range',
        },
        { type: 'pause', duration: 3.2 },
        {
          type: 'eval',
          eval: `
            const value = document.querySelector('[data-slot="popover-trigger"]').textContent;
            const day = (n) => new Date(${now.getFullYear()}, ${now.getMonth()}, n)
              .toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
            const expected = day(${startDay}) + ' – ' + day(${startDay + 14});
            if (value !== expected) throw Error('Expected ' + expected + ', got ' + value);
          `,
        },
      ],
    },
  },
};
