// Which reminders are due, worked out from data alone. notifications.js shows them.
import { addDaysToKey, localDateString } from './task-format.js';

// Reminders missed while the app was closed or quiet still show if they are less than this late.
const LATE_LIMIT_MS = 12 * 3600 * 1000;
const CONFLICT_DAYS = 7;
const RANK = { Low: 0, Medium: 1, High: 2 };

/** A clock time on a day, in this computer's time zone. */
const at = (day, time) => new Date(`${day}T${time}:00`).getTime();
const daysBetween = (from, to) => Math.round((at(to, '12:00') - at(from, '12:00')) / 86400000);
const inDays = days => (days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`);
const isTimed = task => !task.all_day && Boolean(task.start_time);

/** Human label for "minutes before"; all-day tasks are reminded relative to 09:00 on the day. */
export function reminderLabel(minutes, allDay) {
  if (!minutes) return allDay ? 'On the day at 09:00' : 'At time of task';
  const [n, unit] = minutes % 10080 === 0 ? [minutes / 10080, 'week']
    : minutes % 1440 === 0 ? [minutes / 1440, 'day']
    : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  const phrase = `${n} ${unit}${n === 1 ? '' : 's'} before`;
  return allDay ? `${phrase}${minutes % 1440 === 0 ? ' at 09:00' : ' 09:00'}` : phrase;
}

/** The reminders set on tasks and events themselves. */
export function dueReminders(taskList, now, fired) {
  const due = [];
  for (const task of taskList) {
    if (task.completed || !task.date || !Array.isArray(task.reminders) || !task.reminders.length) continue;
    const timed = isTimed(task);
    const time = timed ? task.start_time : '09:00';
    if (task.kind === 'event' && now >= (timed ? at(task.date, task.end_time) : at(addDaysToKey(task.date, 1), '00:00'))) continue; // over
    for (const minutes of task.reminders) {
      // Whole days before keep the clock time, also when the clocks change in between.
      const when = minutes % 1440 ? at(task.date, time) - minutes * 60000 : at(addDaysToKey(task.date, -minutes / 1440), time);
      const key = `${task.id}|${task.date}|${timed ? task.start_time : ''}|${minutes}`;
      if (when <= now && now - when < LATE_LIMIT_MS && !fired[key]) due.push({ task, minutes, key, at: when });
    }
  }
  return due;
}

function reminderText(task, minutes, today) {
  const days = daysBetween(today, task.date);
  const day = days === 0 ? 'Today' : days === 1 ? 'Tomorrow'
    : new Date(at(task.date, '12:00')).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const when = isTimed(task) ? `${day} at ${task.start_time}` : `${day} · all day`;
  return {
    title: minutes ? task.content : `Now: ${task.content}`,
    body: `${when}${task.priority === 'High' ? ' · High priority' : ''} (${reminderLabel(minutes, !isTimed(task)).toLowerCase()})`,
    kind: task.priority === 'High' ? 'urgent' : 'reminder',
  };
}

/** Timed items that overlap in the coming days. */
function overlaps(tasks, now, today) {
  const last = addDaysToKey(today, CONFLICT_DAYS);
  const open = tasks.filter(t => !t.completed && isTimed(t) && t.date >= today && t.date <= last && at(t.date, t.end_time) > now)
    .sort((a, b) => `${a.date}${a.start_time}`.localeCompare(`${b.date}${b.start_time}`) || a.id - b.id);
  const found = [];
  open.forEach((a, i) => {
    for (const b of open.slice(i + 1)) {
      if (b.date !== a.date || b.start_time >= a.end_time) break;
      if (a.id !== b.id) found.push({ a, b, key: `conflict|${a.id}|${b.id}|${a.date}|${a.start_time}|${b.start_time}` });
    }
  });
  return found;
}

/** Everything due now, oldest first: `{ keys, at, category, title, body, kind, task? }`. `data` is the answer of /api/reminders. */
export function dueNotices(data, now, fired = {}) {
  const s = data.settings;
  const today = localDateString(new Date(now));
  const found = [];
  const wanted = item => RANK[item.priority] >= RANK[s.priority];
  const add = (category, keys, when, notice) => {
    const fresh = [keys].flat().filter(key => !fired[key]);
    if (s[category] && fresh.length && when <= now && now - when < LATE_LIMIT_MS) found.push({ category, keys: fresh, at: when, ...notice });
  };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  for (const { task, minutes, key, at: when } of dueReminders(data.tasks, now, fired)) {
    if (wanted(task)) add(task.kind === 'event' ? 'events' : 'tasks', key, when, { task, ...reminderText(task, minutes, today) });
  }

  for (const task of data.tasks) {
    // A slot in the calendar without a reminder of its own is a planned focus session.
    if (task.kind !== 'task' || task.completed || task.date !== today || !isTimed(task) || task.reminders?.includes(0) || !wanted(task)) continue;
    if (now < at(today, task.end_time)) {
      add('focus', `focus|${task.id}|${today}|${task.start_time}`, at(today, task.start_time), {
        task, title: `Planned now: ${task.content}`, body: `Until ${task.end_time}`, kind: 'reminder', focus: true,
      });
    }
  }

  const morning = at(today, s.digest_time);
  const dates = [
    ...data.deadlines.filter(wanted).map(d => ['deadlines', `deadline|${d.id}`, d.deadline, d.content, 'Deadline']),
    ...data.milestones.map(m => ['milestones', `milestone|${m.id}`, m.due_date, m.title, 'Milestone due']),
  ];
  for (const [category, key, day, title, label] of dates) {
    const left = daysBetween(today, day);
    if (left < 0 || left > s.deadline_days) continue;
    // Once when it comes near, on the first day Kairos is open, and once more on the day itself.
    add(category, `${key}|${day}|${left ? 'near' : 'day'}`, morning, { title, body: `${label} ${inDays(left)}`, kind: left ? 'reminder' : 'urgent' });
  }

  for (const habit of data.habits) {
    if (!habit.done) add('habits', `habit|${habit.id}|${today}`, at(today, habit.at_time), { title: habit.name, body: 'Time for your habit', kind: 'reminder', habit: habit.id });
  }

  const work = data.tasks.filter(t => t.kind !== 'event' && t.date === today && !t.session);
  const todo = s.planning ? work.filter(t => !t.completed) : [];
  const late = s.overdue ? data.overdue : [];
  if (todo.length || late.length) {
    const high = todo.filter(t => t.priority === 'High');
    const names = (high.length ? high.map(t => t.content) : todo.length ? todo.map(t => t.content) : late).slice(0, 3).join(', ');
    const lines = [high.length ? `${high.length} high priority: ${names}` : names, todo.length && late.length ? `${late.length} overdue` : ''];
    add(todo.length ? 'planning' : 'overdue', `digest|${today}`, morning, {
      title: todo.length ? `Today: ${plural(todo.length, 'task')} to do` : `${plural(late.length, 'overdue task')}`,
      body: lines.filter(Boolean).join(' · '), kind: high.length ? 'urgent' : 'digest', silent: true,
    });
  }

  const done = work.filter(t => t.completed).length;
  add('review', `review|${today}`, at(today, s.review_time), {
    title: 'Look back on your day', kind: 'digest', review: true,
    body: [work.length ? `${done} of ${plural(work.length, 'task')} done` : 'No tasks were planned', data.focus_minutes ? `${data.focus_minutes} min of focus` : ''].filter(Boolean).join(' · '),
  });

  const clashes = overlaps(data.tasks, now, today).filter(clash => !fired[clash.key]);
  if (clashes.length) {
    const { a, b } = clashes[0];
    const day = new Date(at(a.date, '12:00')).toLocaleDateString(undefined, { weekday: 'long' });
    add('conflicts', clashes.map(clash => clash.key), now, {
      title: clashes.length === 1 ? 'Two things at the same time' : `${clashes.length} overlaps in the next ${CONFLICT_DAYS} days`,
      body: `${day} ${b.start_time}: ${a.content} and ${b.content}${clashes.length > 1 ? ', among others' : ''}`, kind: 'urgent', conflict: true,
    });
  }
  return found.sort((x, y) => x.at - y.at);
}

/** Quiet hours may run past midnight. What falls into them waits for their end. */
export function isQuiet(settings, now) {
  const { quiet_start: start, quiet_end: end } = settings;
  if (!start || !end) return false;
  const time = new Date(now).toTimeString().slice(0, 5);
  return start <= end ? time >= start && time < end : time >= start || time < end;
}

/** Keys that an edit made due although their time had passed: planning this morning in the afternoon should not ring. */
export function lateNewNotices(before, after, now) {
  const known = new Set(dueNotices(before, now).flatMap(n => n.keys));
  return dueNotices(after, now).filter(n => now - n.at > 60000).flatMap(n => n.keys).filter(key => !known.has(key));
}

/** The same for the reminders of tasks alone. */
export function lateNewReminders(before, after, now) {
  const known = new Set(dueReminders(before, now, {}).map(r => r.key));
  return dueReminders(after, now, {}).filter(r => !known.has(r.key) && now - r.at > 60000).map(r => r.key);
}
