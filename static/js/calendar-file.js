import { api } from './api.js';
import { notify } from './notifications.js';
import { localDateString } from './task-format.js';

const events = n => `${n} ${n === 1 ? 'event' : 'events'}`;

/** Calendar → Import / Export: .ics files, as used by Google Calendar, Outlook and Apple Calendar. */
export function initCalendarFile() {
  const input = document.querySelector('#calendar-file');
  if (!input) return;

  document.addEventListener('click', event => {
    if (event.target.closest('[data-action="import-calendar"]')) input.click();
    if (event.target.closest('[data-action="export-calendar"]')) window.location.href = '/api/calendar/export';
  });

  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    const body = new FormData();
    body.append('file', file);
    body.append('today', localDateString());
    input.value = ''; // so the same file can be chosen again
    try {
      const { added, known, past, once, missed, moved, unreadable } = await api('/api/calendar/import', { method: 'POST', body });
      const notes = [
        known && `${events(known)} already in Kairos`,
        past && `${events(past)} in the past skipped`,
        once && `${events(once)} with a repeat Kairos does not have, added once`,
        missed && `${events(missed)} with such a repeat not added, because the first day is over or cancelled`,
        moved && `${moved} ${moved === 1 ? 'change' : 'changes'} to a repeating event not followed (an extra day, or a change to all later days)`,
        unreadable && `${events(unreadable)} could not be read`,
      ].filter(Boolean);
      notify({ title: `${events(added)} added to your calendar`, body: notes.join(' · '), sound: false });
      document.dispatchEvent(new CustomEvent('routine:drilldown-changed'));
      document.dispatchEvent(new CustomEvent('routine:tasks-changed'));
    } catch (err) {
      notify({ title: 'The calendar was not imported', body: err.message, sound: false });
    }
  });
}
