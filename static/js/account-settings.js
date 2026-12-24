import { api, emit } from './api.js';

const NUMBER = 'number';
const PLAN = [
  ['mode', 'How times are chosen', [['manual', 'I choose every time'], ['assisted', 'Kairos suggests, I confirm'], ['auto', 'Kairos plans by itself']]],
  ['order', 'What comes first', [['deadline', 'The nearest deadline'], ['priority', 'The highest priority'], ['short', 'The shortest task']]],
  ['work_start', 'Working hours from', 'time'], ['work_end', 'until', 'time'],
  ['focus_start', 'Best focus from', 'time'], ['focus_end', 'until', 'time'],
  ['max_daily', 'Most task time a day (hours)', NUMBER, 0.5, 24, 60], ['session', 'Longest session (minutes)', NUMBER, 15, 480],
  ['break', 'Break after a task (minutes)', NUMBER, 0, 120], ['gap', 'Gap between long sessions (minutes)', NUMBER, 0, 240],
  ['weekends', 'Plan on weekends too', 'switch'], ['split', 'Split long tasks into several sessions', 'switch'],
];
const NOTIFY = [
  ['tasks', 'Reminders of tasks', 'switch'], ['events', 'Reminders of events', 'switch'], ['focus', 'Planned focus sessions', 'switch'],
  ['deadlines', 'Deadlines', 'switch'], ['milestones', 'Project milestones', 'switch'], ['overdue', 'Overdue tasks', 'switch'],
  ['habits', 'Habits with a time', 'switch'], ['conflicts', 'Overlaps in the calendar', 'switch'],
  ['planning', 'Morning overview', 'switch'], ['review', 'Evening review', 'switch'],
  ['digest_time', 'Morning overview at', 'time'], ['review_time', 'Evening review at', 'time'],
  ['deadline_days', 'Days before a deadline', NUMBER, 0, 14], ['snooze', 'Snooze for (minutes)', NUMBER, 1, 240],
  ['quiet_start', 'Quiet hours from', 'time'], ['quiet_end', 'until', 'time'],
  ['priority', 'Tasks to be told about', [['Low', 'All'], ['Medium', 'Medium and high priority'], ['High', 'High priority only']]],
  ['sound', 'Play a sound', 'switch'], ['stay', 'Keep notices until I close them', 'switch'],
];

function field([key, label, type, min, max]) {
  if (type === 'switch') {
    return `<label class="toggle-switch"><input type="checkbox" name="${key}"><span class="toggle-track" aria-hidden="true"><span class="toggle-thumb"></span></span><span class="toggle-label">${label}</span></label>`;
  }
  const control = Array.isArray(type)
    ? `<select name="${key}">${type.map(([value, text]) => `<option value="${value}">${text}</option>`).join('')}</select>`
    : `<input type="${type}" name="${key}" ${type === NUMBER ? `min="${min}" max="${max}" step="${min === 0.5 ? 0.5 : 1}" required` : key.startsWith('quiet_') ? '' : 'required'}>`;
  return `<label class="event-field"><span class="setting-field-label">${label}</span>${control}</label>`;
}

const card = (part, title, text, fields) => `
  <article class="surface setting-card" data-resize-tab="settings-${part}">
    <h3>${title}</h3>
    <p class="setting-copy">${text}</p>
    <form class="account-settings" data-account-settings="${part}">${fields.map(field).join('')}</form>
    <p class="backup-status" role="status"></p>
  </article>`;

export const accountSettingsMarkup = () => card('plan', 'Planning',
  'Used for suggested times and for repairing a day that slipped. Events, pinned times and deadlines are never moved.', PLAN)
  + card('notify', 'Notifications', 'What Kairos tells you while it is open or in the tray. Notices that fall into quiet hours wait until they end.', NOTIFY);

const formOf = part => document.querySelector(`[data-account-settings="${part}"]`);
const FIELDS = { plan: PLAN, notify: NOTIFY };

/** Show what the server has stored. */
export async function syncAccountSettings() {
  const settings = await api('/api/settings').catch(() => null);
  for (const [part, fields] of Object.entries(FIELDS)) {
    const form = formOf(part);
    if (!form) continue;
    form.nextElementSibling.textContent = settings ? '' : 'The settings could not be loaded. Open this page again.';
    for (const [key, , type, , , scale = 1] of fields) {
      const input = form.elements[key];
      input.disabled = !settings;
      if (!settings) continue;
      if (type === 'switch') input.checked = settings[part][key];
      else input.value = type === NUMBER ? settings[part][key] / scale : settings[part][key];
    }
  }
}

export function initAccountSettings() {
  document.addEventListener('submit', event => { if (event.target.dataset?.accountSettings) event.preventDefault(); });
  document.addEventListener('change', async event => {
    const form = event.target.closest?.('[data-account-settings]');
    if (!form) return;
    const status = form.nextElementSibling;
    status.textContent = ''; // "Saved." was about the change before
    if (!form.reportValidity()) return;
    // The whole card goes along: hours belong together, so one of them alone may not be valid.
    const values = Object.fromEntries(FIELDS[form.dataset.accountSettings].map(([key, , type, , , scale = 1]) => {
      const input = form.elements[key];
      return [key, type === 'switch' ? input.checked : type === NUMBER ? Math.round(Number(input.value) * scale) : input.value];
    }));
    try {
      await api('/api/settings', { method: 'PATCH', body: JSON.stringify({ [form.dataset.accountSettings]: values }) });
      status.textContent = 'Saved.';
      emit('settings-changed');
    } catch (err) {
      status.textContent = `Not saved yet: ${err.message}`;
    }
  });
}
