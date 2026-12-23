import { api, emit } from './api.js';
import { cssVars } from './analytics.js';
import { closeOpenModal, openModal } from './modal.js';
import { isMotionEnabled } from './prefs.js';
import { addDaysToKey, localDateString } from './task-format.js';
import { chartReady } from './vendor-loader.js';
import { escapeHtml } from './text.js';

const DAYS_SHOWN = 7;
const CHART_DAYS = 30;

/** A habit counts from when it was added, or from an earlier day ticked by hand. */
function startOf(habit) {
  return habit.days[0] && habit.days[0] < habit.created_at ? habit.days[0] : habit.created_at;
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
      const day = addDaysToKey(end, -i);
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

  let projects = [];
  const linkText = h => [
    h.at_time && `at ${h.at_time}${h.minutes ? ` for ${h.minutes} min` : ''}`, h.focus_goal && `ticked after ${h.focus_goal} min of focus`,
    projects.find(p => p.id === h.project_id)?.title,
  ].filter(Boolean).join(' · ');

  const render = () => {
    const end = today();
    const days = Array.from({ length: DAYS_SHOWN }, (_, i) => addDaysToKey(end, i - DAYS_SHOWN + 1));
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
            const since = addDaysToKey(end, -29);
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
                  ${linkText(h) ? `<small>${escapeHtml(linkText(h))}</small>` : ''}
                </div>
                <div class="habit-days">${cells}</div>
                <span class="habit-actions"><button type="button" class="text-button" data-edit-habit="${h.id}" aria-label="Edit ${escapeHtml(h.name)}">Edit</button>
                  <button type="button" class="icon-button" data-delete-habit="${h.id}" aria-label="Delete ${escapeHtml(h.name)}">×</button></span>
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
      if (options) emit('habits-changed');
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    }
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const input = form.querySelector('input');
    const name = input.value.trim();
    if (!name) return;
    if (await load('/api/habits', { method: 'POST', body: JSON.stringify({ name }) })) form.reset();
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
    const edit = event.target.closest('[data-edit-habit]');
    if (edit) {
      openEditor(habits.find(h => h.id === Number(edit.dataset.editHabit)));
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

  const editForm = document.querySelector('#habit-edit-form');
  const editError = editForm.querySelector('.event-form-error');
  const openEditor = habit => {
    editForm.dataset.id = habit.id;
    editForm.elements.project_id.innerHTML = `<option value="">No project</option>${projects.map(p => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join('')}`;
    for (const key of ['name', 'at_time', 'minutes', 'focus_goal', 'project_id']) editForm.elements[key].value = habit[key] ?? '';
    editError.hidden = true;
    openModal('habit-modal');
  };
  editForm.addEventListener('submit', async event => {
    event.preventDefault();
    const raw = Object.fromEntries(new FormData(editForm));
    const number = key => Number(raw[key]) || null;
    const body = { name: raw.name, at_time: raw.at_time || null, minutes: number('minutes'), focus_goal: number('focus_goal'), project_id: number('project_id') };
    if (await load(`/api/habits/${editForm.dataset.id}`, { method: 'PATCH', body: JSON.stringify(body) })) closeOpenModal();
    else {
      editError.textContent = errorEl.textContent;
      editError.hidden = false;
    }
  });

  document.addEventListener('routine:view-changed', async event => {
    if (event.detail?.view !== 'habits') return;
    projects = await api('/api/projects').catch(() => projects);
    load();
  });
}
