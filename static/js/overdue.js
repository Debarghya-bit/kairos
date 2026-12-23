import { accountKey } from './account-storage.js';
import { api } from './api.js';
import { closeOpenModal, openModal } from './modal.js';
import { localDateString } from './tasks.js';
import { escapeHtml } from './text.js';

const ASKED_KEY = accountKey('routine.overdue.asked'); // the last day the morning question was shown
const OFF_KEY = accountKey('routine.overdue.off');
const MORNING_HOUR = 5; // someone still working after midnight is not asked yet

/** Move or drop several overdue tasks at once: asked once each morning, or from the overview. */
export function initOverdue() {
  const form = document.querySelector('#overdue-form');
  if (!form) return;
  const list = form.querySelector('#overdue-list');
  const all = form.querySelector('#overdue-all');
  const day = form.querySelector('#overdue-date');
  const ask = form.querySelector('#overdue-ask');
  const errorEl = form.querySelector('#overdue-error');
  const boxes = () => [...list.querySelectorAll('input')];

  const syncAll = () => {
    const picked = boxes().filter(box => box.checked).length;
    all.checked = picked > 0 && picked === boxes().length;
    all.indeterminate = picked > 0 && !all.checked;
    form.querySelectorAll('[data-overdue]').forEach(btn => { btn.disabled = !picked; });
  };

  const showError = message => {
    errorEl.textContent = message;
    errorEl.hidden = !message;
  };

  const load = async () => {
    const today = localDateString();
    const tasks = await api(`/api/tasks/overdue?today=${today}`);
    const format = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    list.innerHTML = tasks.map(task => `
      <li><label>
        <input type="checkbox" value="${task.id}" checked>
        <span>${escapeHtml(task.content)}</span>
        <small>${format.format(new Date(`${task.date}T12:00:00`))}${task.recurrence ? ' · repeats' : ''}</small>
      </label></li>`).join('');
    day.min = today;
    if (!day.value || day.value < today) day.value = today;
    syncAll();
    showError('');
    return tasks.length;
  };

  const open = async () => {
    ask.checked = localStorage.getItem(OFF_KEY) === null;
    if (await load()) openModal('overdue-modal');
  };

  const askThisMorning = async () => {
    const today = localDateString();
    if (localStorage.getItem(OFF_KEY) !== null || localStorage.getItem(ASKED_KEY) === today) return;
    if (document.hidden || new Date().getHours() < MORNING_HOUR || document.querySelector('dialog[open]')) return;
    localStorage.setItem(ASKED_KEY, today);
    await open().catch(() => localStorage.removeItem(ASKED_KEY)); // asks again the next time Kairos is in front
  };

  form.addEventListener('change', event => {
    if (event.target === all) boxes().forEach(box => { box.checked = all.checked; });
    if (event.target === ask) {
      if (ask.checked) localStorage.removeItem(OFF_KEY);
      else localStorage.setItem(OFF_KEY, '1');
    }
    syncAll();
  });

  form.addEventListener('submit', event => event.preventDefault());

  form.addEventListener('click', async event => {
    const action = event.target.closest('[data-overdue]')?.dataset.overdue;
    if (!action) return;
    const ids = boxes().filter(box => box.checked).map(box => Number(box.value));
    if (action === 'date' && !day.value) {
      showError('Pick a date first.');
      return;
    }
    if (action === 'drop' && !window.confirm(
      `Delete ${ids.length === 1 ? 'this task' : `these ${ids.length} tasks`}? This cannot be undone. `
      + 'Repeating tasks only skip the missed days, and tasks written in a note stay there as a plain checkbox.',
    )) return;
    const today = localDateString();
    const date = { today, date: day.value, drop: null }[action];
    try {
      await api('/api/tasks/overdue', { method: 'POST', body: JSON.stringify({ ids, date, today }) });
      document.dispatchEvent(new CustomEvent('routine:drilldown-changed'));
      document.dispatchEvent(new CustomEvent('routine:tasks-changed'));
      if (!(await load())) closeOpenModal();
    } catch (err) {
      showError(err.message);
    }
  });

  document.addEventListener('click', event => {
    if (event.target.closest('[data-action="reschedule-overdue"]')) open().catch(() => {});
  });

  window.addEventListener('focus', askThisMorning);
  document.addEventListener('visibilitychange', askThisMorning);
  askThisMorning();
}
