// Dates, times and colours of tasks, as every view shows them.

export const HOUR_HEIGHT = 56;
export const SNAP_MINS = 15;

export function localDateString(date = new Date()) {
  const offset = date.getTimezoneOffset();
  return new Date(date.getTime() - offset * 60000).toISOString().slice(0, 10);
}

export function parseLocalDate(key) {
  return new Date(`${key}T12:00:00`);
}

export function addDaysToKey(key, delta) {
  const d = parseLocalDate(key);
  d.setDate(d.getDate() + delta);
  return localDateString(d);
}

export function timeToMinutes(hhmm) {
  if (!hhmm || !hhmm.includes(':')) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

export function minutesToTime(total) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(total)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function snapMinutes(mins, step = SNAP_MINS) {
  return Math.round(mins / step) * step;
}

export function formatShortTime(hhmm) {
  const mins = timeToMinutes(hhmm);
  if (mins === null) return '';
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const suffix = h24 >= 12 ? 'p' : 'a';
  const h12 = h24 % 12 || 12;
  return m === 0 ? `${h12}${suffix}` : `${h12}:${String(m).padStart(2, '0')}${suffix}`;
}

export function formatRangeTime(start, end) {
  const s = formatShortTime(start);
  const e = formatShortTime(end);
  return e ? `${s} – ${e}` : s;
}

/** "45 min" or "2 h 30 min". */
export function formatDuration(minutes) {
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
}

/** An event is attended, not done, and a later day of a repeating task can't be done yet: neither has a tick box. */
export const canTick = task => task.kind !== 'event' && !task.occurrence;

export function colorTokenClass(task) {
  if (task.color) return `gcal-color-${task.color}`;
  return `gcal-prio-${(task.priority || 'Medium').toLowerCase()}`;
}
