import { api } from './api.js';
import { localDateString } from './task-format.js';

const REPEAT_LABEL = {
  daily: 'every day', weekdays: 'every weekday', weekly: 'every week', monthly: 'every month', yearly: 'every year',
};

/** Create a task from typed text like "Gym fri 7am !high every week". */
export function quickAdd(text, { date, priority, project_id } = {}) {
  return api('/api/tasks/quick', {
    method: 'POST',
    body: JSON.stringify({ text, date, priority, project_id, today: localDateString() }),
  });
}

function describe(p) {
  const bits = [];
  if (p.date) {
    bits.push(new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
      .format(new Date(`${p.date}T12:00:00`)));
  }
  if (p.start_time) bits.push(`${p.start_time}–${p.end_time}`);
  if (p.priority) bits.push(`${p.priority} priority`);
  if (p.recurrence) bits.push(`repeats ${REPEAT_LABEL[p.recurrence]}`);
  return bits.length ? `“${p.content}” · ${bits.join(' · ')}` : '';
}

/** Show under an input what quick add will understand, as the user types. */
export function bindQuickPreview(input, previewEl) {
  if (!input || !previewEl) return;
  let timer = 0;
  let seq = 0;
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const mine = ++seq;
    const text = input.value.trim();
    if (!text) {
      previewEl.textContent = '';
      return;
    }
    timer = setTimeout(async () => {
      try {
        const parsed = await api(`/api/tasks/parse?text=${encodeURIComponent(text)}&today=${localDateString()}`);
        if (mine === seq) previewEl.textContent = describe(parsed);
      } catch {
        previewEl.textContent = '';
      }
    }, 220);
  });
  input.form?.addEventListener('reset', () => {
    clearTimeout(timer);
    seq += 1; // a preview still on its way back belongs to the task just added
    previewEl.textContent = '';
  });
}
