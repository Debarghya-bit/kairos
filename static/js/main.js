import { applyPrefs, defaults, getPrefs } from './prefs.js';
import { bindPrefs, settingsMarkup } from './settings.js';
import { initModals } from './modal.js';
import { initNotes } from './notes.js';
import { initTasks } from './tasks.js';
import { recolorChart, showAnalytics } from './analytics.js';
import { initClock } from './clock.js';
import { initCalculator } from './calculator.js';
import { initMusic } from './music.js';

const HEADERS = {
  home: ['TODAY', 'Welcome back.'],
  notes: ['NOTES', 'Your notebook'],
  tasks: ['CALENDAR', 'Plan the work ahead.'],
  analytics: ['ANALYTICS', 'Progress over the last seven days.'],
  settings: ['SETTINGS', 'Shape your workspace.'],
};

applyPrefs(getPrefs(), false);
initModals();
initNotes();
initTasks();
initClock();
initCalculator();
initMusic();

const username = document.querySelector('.user-menu span')?.textContent || '';

function showView(name) {
  if (!HEADERS[name]) return;
  document.querySelectorAll('.view').forEach(view => {
    view.classList.toggle('is-active', view.id === `view-${name}`);
  });
  document.querySelectorAll('[data-view]').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.view === name);
  });
  const [kicker, title] = HEADERS[name];
  const kickerEl = document.querySelector('#view-kicker');
  const titleEl = document.querySelector('#view-title');
  if (kickerEl) kickerEl.textContent = kicker;
  if (titleEl) titleEl.textContent = name === 'home' ? `Welcome back, ${username}.` : title;
  document.dispatchEvent(new CustomEvent('routine:view-changed', { detail: { view: name } }));
  if (name === 'analytics') showAnalytics(true);
}

function mountSettings(prefs = getPrefs()) {
  const root = document.querySelector('#settings-root');
  if (!root) return;
  root.innerHTML = settingsMarkup(prefs, { username });
  bindPrefs(root, () => recolorChart(), { username });
}

document.addEventListener('click', event => {
  const viewTrigger = event.target.closest('[data-view]');
  if (viewTrigger) {
    showView(viewTrigger.dataset.view);
    return;
  }
  if (event.target.closest('[data-action="reset-prefs"]')) {
    const prefs = applyPrefs(defaults, true);
    mountSettings(prefs);
    recolorChart();
    return;
  }
  if (event.target.closest('[data-action="trigger-logout"]')) {
    document.querySelector('#logout-form')?.submit();
  }
});

mountSettings();
showAnalytics(false);
document.addEventListener('routine:tasks-changed', () => showAnalytics(false));
document.addEventListener('routine:open-calendar-date', () => showView('tasks'));