import { once } from 'node:events';
import { createServer } from 'node:http';

const PRESETS = [
  ['last-7', 'Last 7 days'],
  ['last-14', 'Last 14 days'],
  ['last-30', 'Last 30 days'],
  ['this-quarter', 'This quarter'],
  ['custom', 'Custom range'],
];

const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

const chevron = (path) =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;

/**
 * Datepicker with presets and a dual-month range calendar. "Today" is fixed at 2026-11-24, so every take of it
 * shows the same dates.
 */
export function renderDatepickerFixtureHtml() {
  const presetButtons = PRESETS.map(
    ([id, label]) => `<button type="button" class="preset" data-preset="${id}" aria-pressed="false">${label}</button>`
  ).join('');
  const weekdayCells = WEEKDAYS.map((day) => `<span>${day}</span>`).join('');
  const months = ['left', 'right'].map((side) => `
        <section class="month" data-month-side="${side}">
          <header class="month-header">
            ${side === 'left'
              ? `<button type="button" class="nav nav-prev" data-nav="prev" aria-label="Previous month">${chevron('M10 3.5 5.5 8l4.5 4.5')}</button>`
              : `<button type="button" class="nav nav-next" data-nav="next" aria-label="Next month">${chevron('M6 3.5 10.5 8 6 12.5')}</button>`}
            <h2 data-role="month-title"></h2>
          </header>
          <div class="weekdays" aria-hidden="true">${weekdayCells}</div>
          <div class="days" data-role="days"></div>
        </section>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Datepicker — Presets and Date Ranges</title>
<style>
  :root {
    color-scheme: light;
    --ink: #0f172a;
    --text: #1e293b;
    --muted: #64748b;
    --border: #e2e8f0;
    --hairline: #eef2f6;
    --hover: #f1f5f9;
    --range: #e0f2fe;
    --range-ink: #0369a1;
    --ok: #16a34a;
    --ease: cubic-bezier(0.2, 0, 0, 1);
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; background: #ffffff; }
  body {
    min-height: 100vh;
    display: grid;
    place-items: center;
    color: var(--text);
    font: 400 13px/20px -apple-system, BlinkMacSystemFont, "Inter", "SF Pro Text", system-ui, sans-serif;
    font-variant-numeric: tabular-nums;
    -webkit-font-smoothing: antialiased;
    user-select: none;
    -webkit-user-select: none;
  }
  button {
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    font-variant-numeric: inherit;
    cursor: pointer;
  }
  button:focus { outline: none; }
  /* Chrome also matches :focus-visible when a key follows a click; the ring is for moving by keyboard only. */
  [data-input="keyboard"] button:focus-visible { outline: 2px solid #0ea5e9; outline-offset: 2px; }

  .datepicker {
    width: 680px;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: #ffffff;
    box-shadow: 0 1px 2px rgba(15, 23, 42, 0.05), 0 12px 32px -8px rgba(15, 23, 42, 0.14);
  }
  .body { display: flex; }

  .presets {
    width: 176px;
    flex: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 16px 12px;
    border-right: 1px solid var(--hairline);
  }
  .preset {
    height: 34px;
    padding: 0 12px;
    border-radius: 8px;
    color: #475569;
    font-weight: 500;
    text-align: left;
    transition: background-color 140ms var(--ease), color 140ms var(--ease);
  }
  .preset:hover { background: #f8fafc; color: var(--ink); }
  .preset.is-active { background: #eff6ff; color: #1d4ed8; font-weight: 600; }

  .calendar {
    flex: 1;
    display: flex;
    justify-content: space-between;
    padding: 16px;
  }
  .month { width: 224px; }
  .month-header {
    position: relative;
    height: 32px;
    display: grid;
    place-items: center;
    margin-bottom: 8px;
  }
  .month-header h2 {
    margin: 0;
    color: var(--ink);
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.005em;
  }
  .nav {
    position: absolute;
    top: 0;
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    border-radius: 8px;
    color: var(--muted);
    transition: background-color 140ms var(--ease), color 140ms var(--ease);
  }
  .nav:hover { background: var(--hover); color: var(--ink); }
  .nav-prev { left: 0; }
  .nav-next { right: 0; }
  .weekdays, .days { display: grid; grid-template-columns: repeat(7, 32px); }
  .weekdays {
    margin-bottom: 4px;
    color: var(--muted);
    font-size: 11px;
    line-height: 24px;
    text-align: center;
  }
  /* Six rows always, so changing the month never moves the card. */
  .days { grid-template-rows: repeat(6, 32px); row-gap: 4px; }

  /* A day is a band (::before), a pill (::after) and its number, bottom to top. */
  .day {
    position: relative;
    isolation: isolate;
    width: 32px;
    height: 32px;
    border-radius: 9px;
    font-weight: 500;
    text-align: center;
    transition: color 140ms var(--ease);
  }
  .day::before, .day::after {
    content: "";
    position: absolute;
    inset: 0;
    transition: background-color 140ms var(--ease);
  }
  .day:focus-visible { z-index: 1; }
  .day::before { z-index: -2; }
  .day::after { z-index: -1; border-radius: 9px; }
  .day:hover::after { background: var(--hover); }
  .day.is-in-range { color: var(--range-ink); }
  .day.is-in-range::before { background: var(--range); }
  .day.is-in-range:hover::after { background: #bae6fd; }
  .day.is-range-start, .day.is-range-end { color: #ffffff; }
  .day.is-range-start::after, .day.is-range-end::after { background: #2563eb; }
  .day.is-range-start:not(.is-range-end)::before { left: 50%; background: var(--range); }
  .day.is-range-end:not(.is-range-start)::before { right: 50%; background: var(--range); }
  .is-picking .day.is-preview-edge::after { background: #3b82f6; }
  .day.is-band-first::before { border-top-left-radius: 9px; border-bottom-left-radius: 9px; }
  .day.is-band-last::before { border-top-right-radius: 9px; border-bottom-right-radius: 9px; }
  .day.is-today > i {
    position: absolute;
    left: 14px;
    bottom: 4px;
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: currentColor;
  }

  .footer {
    height: 64px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 16px 0 24px;
    border-top: 1px solid var(--hairline);
  }
  .summary { display: flex; align-items: center; gap: 10px; color: var(--ink); font-weight: 500; }
  .days-pill {
    padding: 0 8px;
    border-radius: 999px;
    background: var(--hover);
    color: #475569;
    font-size: 12px;
  }
  .days-pill:empty { visibility: hidden; }
  .actions { display: flex; gap: 8px; }
  .reset, .apply { height: 36px; border-radius: 9px; font-weight: 500; }
  .reset {
    padding: 0 14px;
    color: #475569;
    transition: background-color 140ms var(--ease), color 140ms var(--ease);
  }
  .reset:hover { background: var(--hover); color: var(--ink); }
  .apply {
    width: 108px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    background: #2563eb;
    color: #ffffff;
    transition: background-color 180ms var(--ease), color 180ms var(--ease), box-shadow 180ms var(--ease),
      opacity 140ms var(--ease);
  }
  .apply:hover { background: #1d4ed8; }
  .apply:disabled { opacity: 0.4; cursor: default; }
  .apply.is-applied { background: #f0fdf4; color: #166534; box-shadow: inset 0 0 0 1px #bbf7d0; }
  .apply.is-applied .keycap { display: none; }
  .keycap {
    width: 20px;
    height: 20px;
    display: grid;
    place-items: center;
    border-radius: 5px;
    background: rgba(255, 255, 255, 0.16);
    font: inherit;
    font-size: 12px;
  }
  .status { display: flex; align-items: center; gap: 6px; }
  .check { color: var(--ok); animation: check-pop 260ms var(--ease) both; }
  .check path { stroke-dasharray: 1; animation: check-draw 320ms 80ms var(--ease) both; }
  @keyframes check-pop { from { opacity: 0; transform: scale(0.6); } }
  @keyframes check-draw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation: none !important; transition: none !important; }
  }
</style>
</head>
<body>
  <main class="datepicker" id="datepicker" role="group" aria-label="Date range">
    <div class="body">
      <nav class="presets" aria-label="Presets">${presetButtons}</nav>
      <div class="calendar" data-role="calendar">${months}
      </div>
    </div>
    <footer class="footer">
      <div class="summary" data-role="range-summary">
        <span data-role="range-text"></span>
        <span class="days-pill" data-role="range-days"></span>
      </div>
      <div class="actions">
        <button type="button" class="reset" data-action="reset">Reset</button>
        <button type="button" class="apply" data-action="apply">
          <span class="status" data-role="apply-status" data-state="idle" aria-live="polite">Apply</span>
          <kbd class="keycap" aria-hidden="true">↵</kbd>
        </button>
      </div>
    </footer>
  </main>
  <script>
    const DAY_MS = 86400000;
    const TODAY = '2026-11-24';
    const DEFAULT_PRESET = 'last-7';
    const PRESET_STARTS = {
      'last-7': '2026-11-18',
      'last-14': '2026-11-11',
      'last-30': '2026-10-26',
      'this-quarter': '2026-10-01',
    };
    const CHECK = '<svg class="check" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"'
      + ' stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<path pathLength="1" d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>';

    const find = (selector) => document.querySelector(selector);
    const calendar = find('[data-role="calendar"]');
    const monthSections = [...document.querySelectorAll('.month')];
    const presetButtons = [...document.querySelectorAll('[data-preset]')];
    const rangeText = find('[data-role="range-text"]');
    const rangeDays = find('[data-role="range-days"]');
    const applyButton = find('[data-action="apply"]');
    const applyStatus = find('[data-role="apply-status"]');

    // ISO dates sort as strings; UTC keeps the arithmetic away from the machine's time zone.
    const toTime = (iso) => Date.parse(iso + 'T00:00:00Z');
    const toIso = (time) => new Date(time).toISOString().slice(0, 10);
    const formatter = (options) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options });
    const dayFormat = formatter({ month: 'short', day: 'numeric', year: 'numeric' });
    const labelFormat = formatter({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    const monthFormat = formatter({ month: 'long', year: 'numeric' });
    const formatDay = (iso) => dayFormat.format(toTime(iso));

    // While the second endpoint is being picked, startDate is the first click and endDate is null.
    const state = {
      activePreset: DEFAULT_PRESET,
      startDate: PRESET_STARTS[DEFAULT_PRESET],
      endDate: TODAY,
      applied: false,
      presetClicks: 0,
      customRangesCompleted: 0,
      monthNavs: 0,
    };
    window.__datepickerBenchmark = state;

    let hoverDate = null;
    let leftMonth = null;
    const root = document.documentElement;
    root.dataset.input = 'pointer';

    const isPicking = () => state.endDate === null;

    function shownRange() {
      const other = state.endDate ?? hoverDate ?? state.startDate;
      return state.startDate <= other ? [state.startDate, other] : [other, state.startDate];
    }

    function renderMonths() {
      monthSections.forEach((section, side) => {
        const first = Date.UTC(leftMonth.year, leftMonth.month + side, 1);
        const firstDate = new Date(first);
        const count = new Date(Date.UTC(firstDate.getUTCFullYear(), firstDate.getUTCMonth() + 1, 0)).getUTCDate();
        const lead = (firstDate.getUTCDay() + 6) % 7;
        section.querySelector('[data-role="month-title"]').textContent = monthFormat.format(first);
        section.querySelector('[data-role="days"]').replaceChildren(...Array.from({ length: count }, (_, index) => {
          const time = first + index * DAY_MS;
          const button = document.createElement('button');
          const column = (lead + index) % 7;
          button.type = 'button';
          button.className = 'day';
          button.dataset.date = toIso(time);
          button.setAttribute('aria-label', labelFormat.format(time));
          button.textContent = String(index + 1);
          if (index === 0) button.style.gridColumnStart = String(lead + 1);
          button.classList.toggle('is-band-first', column === 0 || index === 0);
          button.classList.toggle('is-band-last', column === 6 || index === count - 1);
          if (button.dataset.date === TODAY) {
            button.classList.add('is-today');
            button.setAttribute('aria-current', 'date');
            button.append(document.createElement('i'));
          }
          return button;
        }));
      });
    }

    // Changes classes on the existing cells, so the transitions run.
    function sync() {
      const picking = isPicking();
      const [start, end] = shownRange();
      calendar.classList.toggle('is-picking', picking);
      for (const cell of calendar.querySelectorAll('[data-date]')) {
        const date = cell.dataset.date;
        const isEdge = date === start || date === end;
        cell.classList.toggle('is-range-start', date === start);
        cell.classList.toggle('is-range-end', date === end);
        cell.classList.toggle('is-in-range', date > start && date < end);
        cell.classList.toggle('is-preview-edge', picking && isEdge && date !== state.startDate);
        cell.setAttribute('aria-pressed', String(isEdge));
      }
      for (const button of presetButtons) {
        const active = button.dataset.preset === state.activePreset;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
      }
      const openEnded = picking && hoverDate === null;
      const days = Math.round((toTime(end) - toTime(start)) / DAY_MS) + 1;
      rangeText.textContent = openEnded
        ? formatDay(start) + ' – Select end date'
        : formatDay(start) + ' – ' + formatDay(end);
      rangeDays.textContent = openEnded ? '' : days + (days === 1 ? ' day' : ' days');
      applyButton.disabled = picking;
      const status = state.applied ? 'applied' : 'idle';
      if (applyStatus.dataset.state !== status) {
        applyStatus.dataset.state = status;
        applyStatus.innerHTML = state.applied ? CHECK + '<span>Applied</span>' : 'Apply';
        applyButton.classList.toggle('is-applied', state.applied);
      }
    }

    function showMonth(year, month) {
      const first = new Date(Date.UTC(year, month, 1));
      leftMonth = { year: first.getUTCFullYear(), month: first.getUTCMonth() };
      renderMonths();
    }

    // Every preset ends today, so the pair of months ending with today's month shows its end.
    function showCurrentMonths() {
      const today = new Date(toTime(TODAY));
      const year = today.getUTCFullYear();
      const month = today.getUTCMonth() - 1;
      if (leftMonth?.year !== year || leftMonth?.month !== month) showMonth(year, month);
    }

    function selectPreset(preset) {
      state.activePreset = preset;
      if (preset !== 'custom') {
        state.startDate = PRESET_STARTS[preset];
        state.endDate = TODAY;
        state.applied = false;
        showCurrentMonths();
      }
      sync();
    }

    function pickDay(date) {
      if (isPicking()) {
        const [start, end] = [state.startDate, date].sort();
        state.startDate = start;
        state.endDate = end;
        state.customRangesCompleted += 1;
      } else {
        state.startDate = date;
        state.endDate = null;
        state.activePreset = 'custom';
        state.applied = false;
      }
      hoverDate = date;
      sync();
    }

    function apply() {
      if (isPicking()) return;
      state.applied = true;
      sync();
    }

    function setHover(date) {
      if (date === hoverDate) return;
      hoverDate = date;
      if (isPicking()) sync();
    }

    document.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      const { preset, date, nav, action } = button.dataset;
      if (preset) {
        state.presetClicks += 1;
        selectPreset(preset);
      } else if (date) {
        pickDay(date);
      } else if (nav) {
        state.monthNavs += 1;
        showMonth(leftMonth.year, leftMonth.month + (nav === 'next' ? 1 : -1));
        sync();
      } else if (action === 'reset') {
        selectPreset(DEFAULT_PRESET);
      } else if (action === 'apply') {
        apply();
      }
    });

    // The gaps between rows keep the last day, so the preview does not flicker.
    calendar.addEventListener('pointerover', (event) => {
      const cell = event.target.closest('[data-date]');
      if (cell) setHover(cell.dataset.date);
    });
    calendar.addEventListener('pointerleave', () => setHover(null));
    calendar.addEventListener('focusin', (event) => {
      if (root.dataset.input === 'keyboard' && event.target.dataset.date) setHover(event.target.dataset.date);
    });

    // Enter applies the range, except for someone moving by keyboard: there it presses the focused button.
    document.addEventListener('pointerdown', () => { root.dataset.input = 'pointer'; }, true);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Tab') root.dataset.input = 'keyboard';
      if (event.key !== 'Enter') return;
      if (root.dataset.input === 'keyboard' && document.activeElement?.closest('button')) return;
      event.preventDefault();
      apply();
    }, true);

    showCurrentMonths();
    sync();
  </script>
</body>
</html>`;
}

export async function startDatepickerFixtureServer({ host = '127.0.0.1', port = 0 } = {}) {
  const html = renderDatepickerFixtureHtml();
  const server = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  });
  server.listen(port, host);
  await once(server, 'listening');
  return {
    server,
    url: `http://${host}:${server.address().port}/`,
    close: () => new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}
