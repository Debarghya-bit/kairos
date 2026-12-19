import { api } from './api.js';
import { cssVars } from './analytics.js';
import { isMotionEnabled } from './prefs.js';
import { localDateString } from './tasks.js';
import { chartReady } from './vendor-loader.js';

const DAYS_SHOWN = 7;
const CHART_DAYS = 30;

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = value == null ? '' : String(value);
  return span.innerHTML.replace(/"/g, '&quot;');
}

/** A habit counts from when it was added, or from an earlier day ticked by hand. */
function startOf(habit) {
  return habit.days[0] && habit.days[0] < habit.created_at ? habit.days[0] : habit.created_at;
}

function shift(iso, delta) {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + delta);
  return localDateString(d);
}

export function initHabits() {
  const root = document.querySelector('#habits-root');
  const form = document.querySelector('#habit-form');
  const errorEl = document.querySelector('#habit-error');
  if (!root || !form) return;
  let habits = [];
  let chart = null;

  const today = () => localDateString();
  const withToday = path => `${path}${path.includes('?') ? '&' : '?'}today=${today()}`;

  const setError = message => {
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  };

  const renderChart = () => {
    const canvas = document.querySelector('#habits-chart');
    // Only draw while the Habits view is showing; opening it reloads and draws.
    if (!canvas || !document.querySelector('#view-habits.is-active') || !chartReady(renderChart)) return;
    const end = today();
    const labels = [];
    const values = [];
    for (let i = CHART_DAYS - 1; i >= 0; i--) {
      const day = shift(end, -i);
      // Only habits that existed on that day count towards it.
      const active = habits.filter(h => startOf(h) <= day);
      const done = active.filter(h => h.days.includes(day)).length;
      labels.push(new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
      values.push(active.length ? Math.round((100 * done) / active.length) : null);
    }
    const v = cssVars();
    chart?.destroy();
    chart = new window.Chart(canvas, {
      type: 'line',
      data: {
        labels,
        datasets: [{
          label: 'Habits done',
          data: values,
          borderColor: v.accent,
          backgroundColor: `${v.accent}22`,
          fill: true,
          tension: 0.3,
          pointRadius: 2,
          spanGaps: true,
        }],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: isMotionEnabled() ? { duration: 500 } : false,
        scales: {
          x: { grid: { display: false }, ticks: { color: v.muted, maxTicksLimit: 8 } },
          y: { min: 0, max: 100, ticks: { color: v.muted, callback: value => `${value}%` }, grid: { color: v.line } },
        },
        plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => `${c.parsed.y}% of habits done` } } },
      },
    });
  };

  const render = () => {
    const end = today();
    const days = Array.from({ length: DAYS_SHOWN }, (_, i) => shift(end, i - DAYS_SHOWN + 1));
    const head = days
      .map(d => {
        const date = new Date(`${d}T12:00:00`);
        return `<span class="habit-day-head ${d === end ? 'is-today' : ''}">${date.toLocaleDateString(undefined, { weekday: 'narrow' })}<small>${date.getDate()}</small></span>`;
      })
      .join('');
    const doneToday = habits.filter(h => h.days.includes(end)).length;
    document.querySelector('#habits-summary').textContent = habits.length
      ? `${doneToday} of ${habits.length} done today`
      : '';

    root.innerHTML = habits.length
      ? `<div class="habit-row habit-row-head"><span></span><div class="habit-days">${head}</div><span></span></div>${habits
          .map(h => {
            const since = shift(end, -29);
            const first = startOf(h);
            const counted = h.days.filter(d => d >= since && d <= end).length;
            const possible = Math.min(30, Math.round((new Date(`${end}T12:00:00`) - new Date(`${first}T12:00:00`)) / 864e5) + 1);
            const cells = days
              .map(d => {
                const done = h.days.includes(d);
                return `<button type="button" class="habit-cell ${done ? 'is-done' : ''}" data-habit="${h.id}" data-day="${d}" aria-pressed="${done}" aria-label="${escapeHtml(h.name)} on ${d}"></button>`;
              })
              .join('');
            return `<div class="habit-row">
                <div class="habit-name">
                  <strong>${escapeHtml(h.name)}</strong>
                  <small>${h.streak}-day streak · best ${h.best} · ${Math.round((100 * counted) / Math.max(1, possible))}% last 30 days</small>
                </div>
                <div class="habit-days">${cells}</div>
                <button type="button" class="icon-button" data-delete-habit="${h.id}" aria-label="Delete ${escapeHtml(h.name)}">×</button>
              </div>`;
          })
          .join('')}`
      : '<p class="habit-empty">No habits yet. Add one above, then tick it off each day.</p>';
    renderChart();
  };

  const load = async (path = '/api/habits', options) => {
    try {
      habits = await api(withToday(path), options);
      setError('');
      render();
    } catch (err) {
      setError(err.message);
    }
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const input = form.querySelector('input');
    const name = input.value.trim();
    if (!name) return;
    await load('/api/habits', { method: 'POST', body: JSON.stringify({ name }) });
    form.reset();
  });

  root.addEventListener('click', async event => {
    const cell = event.target.closest('[data-habit]');
    if (cell) {
      const done = cell.getAttribute('aria-pressed') !== 'true';
      await load(`/api/habits/${cell.dataset.habit}/days/${cell.dataset.day}`, {
        method: 'PUT',
        body: JSON.stringify({ done }),
      });
      return;
    }
    const del = event.target.closest('[data-delete-habit]');
    if (del) {
      const habit = habits.find(h => h.id === Number(del.dataset.deleteHabit));
      if (habit && window.confirm(`Delete “${habit.name}” and its history?`)) {
        await load(`/api/habits/${habit.id}`, { method: 'DELETE' });
      }
    }
  });

  document.addEventListener('routine:view-changed', event => {
    if (event.detail?.view === 'habits') load();
  });
  load();
}
