import { accountKey } from './account-storage.js';
import { api } from './api.js';
import { playAlarmChime } from './clock.js';
import { localDateString } from './task-format.js';
import { escapeHtml } from './text.js';

const MAX_ITEMS = 60;
const MAX_REMINDERS = 5;
const TOAST_MS = 7000;
const CHECK_MS = 15000;
// Reminders missed while the app was closed still show if they are less than this late.
const LATE_LIMIT_MS = 12 * 3600 * 1000;
const FETCH_DAYS_AHEAD = 29; // reminders can be up to 4 weeks before a task
export const MORNING_HOUR = 5; // someone still working after midnight is not asked or told about the new day yet

export const TIMED_PRESETS = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];
export const ALL_DAY_PRESETS = [0, 1440, 2880, 10080];
export { MAX_REMINDERS };

const storeKey = () => accountKey('routine.notifications');
const firedKey = () => accountKey('routine.notify.fired');
const digestKey = () => accountKey('routine.notify.digest');

let items = readJson(storeKey(), []);
let tasks = [];
let tasksLoaded = false;
let panel = null;
let list = null;
let toasts = null;

function readJson(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || 'null');
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
}

function save() {
  localStorage.setItem(storeKey(), JSON.stringify(items.slice(0, MAX_ITEMS)));
}

/** Human label for "minutes before"; all-day tasks are reminded relative to 09:00 on the day. */
export function reminderLabel(minutes, allDay) {
  if (!minutes) return allDay ? 'On the day at 09:00' : 'At time of task';
  const [n, unit] = minutes % 10080 === 0 ? [minutes / 10080, 'week']
    : minutes % 1440 === 0 ? [minutes / 1440, 'day']
    : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  const phrase = `${n} ${unit}${n === 1 ? '' : 's'} before`;
  return allDay ? `${phrase}${minutes % 1440 === 0 ? ' at 09:00' : ' 09:00'}` : phrase;
}

function relativeTime(ts) {
  const diff = Math.round((Date.now() - ts) / 60000);
  if (diff < 1) return 'just now';
  if (diff < 60) return `${diff} min ago`;
  if (diff < 1440) return `${Math.floor(diff / 60)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function bellButton() {
  return [...document.querySelectorAll('[data-action="toggle-notifications"]')].find(b => b.offsetParent !== null) || null;
}

function render() {
  const unread = items.filter(i => !i.read).length;
  document.querySelectorAll('[data-notify-badge]').forEach(badge => {
    badge.hidden = unread === 0;
    badge.textContent = unread > 9 ? '9+' : String(unread);
  });
  if (!list) return;
  list.innerHTML = items.length
    ? items.map(item => `
        <li class="notify-item kind-${escapeHtml(item.kind)} ${item.read ? '' : 'is-unread'}">
          <span class="notify-dot" aria-hidden="true"></span>
          <div class="notify-text">
            <strong>${escapeHtml(item.title)}</strong>
            ${item.body ? `<p>${escapeHtml(item.body)}</p>` : ''}
            <small>${relativeTime(item.at)}</small>
          </div>
          <button type="button" class="icon-button notify-dismiss" data-notify-dismiss="${escapeHtml(item.id)}" aria-label="Dismiss notification">×</button>
        </li>`).join('')
    : '<li class="notify-empty">You\'re all caught up. Task reminders, your daily summary and timer alerts appear here.</li>';
}

function positionToastHost() {
  if (!toasts) return;
  const bell = bellButton();
  const inSidebar = bell?.closest('#app-sidebar');
  if (bell && inSidebar) {
    const rect = bell.getBoundingClientRect();
    toasts.style.left = `${Math.round(inSidebar.getBoundingClientRect().right + 12)}px`;
    toasts.style.right = 'auto';
    toasts.style.top = 'auto';
    toasts.style.bottom = `${Math.max(12, Math.round(window.innerHeight - rect.bottom))}px`;
    toasts.dataset.from = 'sidebar';
  } else {
    toasts.style.left = 'auto';
    toasts.style.right = '16px';
    toasts.style.top = '16px';
    toasts.style.bottom = 'auto';
    toasts.dataset.from = 'top';
  }
}

function toast(item) {
  if (!toasts) return;
  positionToastHost();
  const el = document.createElement('div');
  el.className = `notify-toast kind-${item.kind}`;
  el.setAttribute('role', 'status');
  el.innerHTML = `
    <span class="notify-dot" aria-hidden="true"></span>
    <div class="notify-text">
      <strong>${escapeHtml(item.title)}</strong>
      ${item.body ? `<p>${escapeHtml(item.body)}</p>` : ''}
    </div>
    <button type="button" class="icon-button notify-dismiss" aria-label="Close">×</button>`;
  const remove = () => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 220);
  };
  el.querySelector('button').addEventListener('click', event => {
    event.stopPropagation();
    remove();
  });
  el.addEventListener('click', () => {
    remove();
    openPanel();
  });
  toasts.prepend(el);
  while (toasts.children.length > 3) toasts.lastElementChild.remove();
  setTimeout(remove, TOAST_MS);
  const bell = bellButton();
  bell?.classList.remove('is-ringing');
  void bell?.offsetWidth; // restart the ring animation
  bell?.classList.add('is-ringing');
}

/** A browser has to ask before notifySystem() may show anything; the app's own window does not. */
export function allowNotifications() {
  if (!window.pywebview && window.Notification?.permission === 'default') Notification.requestPermission().catch(() => {});
}

/** Tell Windows too. Nobody sees the page while its window is hidden, minimised or covered. */
function notifySystem(title, body) {
  const desktop = window.pywebview?.api;
  if (desktop?.notify) desktop.notify(title, body); // knows whether the window is in front
  else if (!document.hasFocus() && window.Notification?.permission === 'granted') new Notification(title, { body });
}

/** Push a notification into the panel and pop it out as a toast. */
export function notify({ title, body = '', kind = 'info', sound = true }) {
  const item = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, title, body, kind, at: Date.now(), read: false };
  items = [item, ...items].slice(0, MAX_ITEMS);
  save();
  render();
  if (panel?.hidden !== false) toast(item); // an open panel already shows it
  notifySystem(title, body);
  if (sound) playAlarmChime();
  return item;
}

function positionPanel() {
  if (!panel || panel.hidden) return;
  const bell = bellButton();
  const sidebar = bell?.closest('#app-sidebar');
  const width = panel.offsetWidth || 340;
  const height = panel.offsetHeight || 400;
  let left;
  let top;
  if (bell && sidebar) {
    const rect = bell.getBoundingClientRect();
    left = sidebar.getBoundingClientRect().right + 10;
    top = rect.bottom - height;
  } else {
    const rect = bell?.getBoundingClientRect();
    left = window.innerWidth - width - 12;
    top = rect ? rect.bottom + 8 : 12;
  }
  panel.style.left = `${Math.round(Math.max(12, Math.min(window.innerWidth - width - 12, left)))}px`;
  panel.style.top = `${Math.round(Math.max(12, Math.min(window.innerHeight - height - 12, top)))}px`;
}

function setExpanded(open) {
  document.querySelectorAll('[data-action="toggle-notifications"]').forEach(b => b.setAttribute('aria-expanded', String(open)));
}

function openPanel() {
  if (!panel) return;
  panel.hidden = false;
  toasts?.replaceChildren();
  setExpanded(true);
  render();
  positionPanel();
  requestAnimationFrame(positionPanel);
  // Opening the panel counts as reading; the highlight stays until it closes.
  items = items.map(i => ({ ...i, read: true }));
  save();
  document.querySelectorAll('[data-notify-badge]').forEach(b => { b.hidden = true; });
}

function closePanel() {
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  setExpanded(false);
  render();
}

function reminderText(task, minutes) {
  const today = localDateString();
  const tomorrow = localDateString(new Date(Date.now() + 86400000));
  const day = task.date === today ? 'Today' : task.date === tomorrow ? 'Tomorrow'
    : new Date(`${task.date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const when = task.all_day || !task.start_time ? `${day} · all day` : `${day} at ${task.start_time}`;
  const prio = task.priority === 'High' ? ' · High priority' : '';
  return {
    title: minutes ? task.content : `Now: ${task.content}`,
    body: `${when}${prio} (${reminderLabel(minutes, task.all_day || !task.start_time).toLowerCase()})`,
    kind: task.priority === 'High' ? 'urgent' : 'reminder',
  };
}

/** Fire due task reminders. Exported for tests. */
export function dueReminders(taskList, now, fired) {
  const due = [];
  for (const task of taskList) {
    if (task.completed || !task.date || !Array.isArray(task.reminders) || !task.reminders.length) continue;
    const timed = !task.all_day && task.start_time;
    const base = new Date(`${task.date}T${timed ? task.start_time : '09:00'}:00`).getTime();
    for (const minutes of task.reminders) {
      const at = base - minutes * 60000;
      const key = `${task.id}|${task.date}|${timed ? task.start_time : ''}|${minutes}`;
      if (at <= now && now - at < LATE_LIMIT_MS && !fired[key]) due.push({ task, minutes, key, at });
    }
  }
  return due;
}

function checkReminders() {
  if (!tasksLoaded) return;
  const now = Date.now();
  const fired = readJson(firedKey(), {});
  for (const { task, minutes, key } of dueReminders(tasks, now, fired)) {
    fired[key] = now;
    notify(reminderText(task, minutes));
  }
  for (const [key, ts] of Object.entries(fired)) {
    if (now - ts > 40 * 86400000) delete fired[key];
  }
  localStorage.setItem(firedKey(), JSON.stringify(fired));
  checkDigest();
}

function checkDigest() {
  const today = localDateString();
  if (localStorage.getItem(digestKey()) === today || new Date().getHours() < MORNING_HOUR) return;
  const todays = tasks.filter(t => t.date === today && !t.completed);
  if (!todays.length) return; // try again once today has tasks
  localStorage.setItem(digestKey(), today);
  const high = todays.filter(t => t.priority === 'High');
  const names = (high.length ? high : todays).slice(0, 3).map(t => t.content).join(', ');
  notify({
    title: `Today: ${todays.length} task${todays.length === 1 ? '' : 's'} to do`,
    body: high.length ? `${high.length} high priority: ${names}` : names,
    kind: high.length ? 'urgent' : 'digest',
    sound: false,
  });
}

/** Keys of due reminders that did not exist before an edit and were already past when it was made. */
export function lateNewReminders(before, after, now) {
  const known = new Set(dueReminders(before, now, {}).map(r => r.key));
  return dueReminders(after, now, {}).filter(r => !known.has(r.key) && now - r.at > 60000).map(r => r.key);
}

async function refreshTasks({ edited = false } = {}) {
  const start = localDateString(new Date(Date.now() - 86400000));
  const end = localDateString(new Date(Date.now() + FETCH_DAYS_AHEAD * 86400000));
  try {
    const previous = tasks;
    tasks = await api(`/api/tasks?start=${start}&end=${end}`);
    if (edited && tasksLoaded) {
      // Planning something for this morning in the afternoon should not ring right away.
      const now = Date.now();
      const fired = readJson(firedKey(), {});
      for (const key of lateNewReminders(previous, tasks, now)) fired[key] ??= now;
      localStorage.setItem(firedKey(), JSON.stringify(fired));
    }
    tasksLoaded = Array.isArray(tasks);
  } catch {
    return;
  }
  checkReminders();
}

export function initNotifications() {
  panel = document.querySelector('#notify-panel');
  list = document.querySelector('#notify-list');
  toasts = document.querySelector('#notify-toasts');
  if (!panel) return;
  render();

  document.addEventListener('click', event => {
    if (event.target.closest('[data-action="toggle-notifications"]')) {
      if (panel.hidden) openPanel();
      else closePanel();
      return;
    }
    const dismiss = event.target.closest('[data-notify-dismiss]');
    if (dismiss && panel.contains(dismiss)) {
      items = items.filter(i => i.id !== dismiss.dataset.notifyDismiss);
      save();
      render();
      return;
    }
    const action = event.target.closest('[data-notify-action]')?.dataset.notifyAction;
    if (action === 'clear') {
      items = [];
    } else if (action === 'read-all') {
      items = items.map(i => ({ ...i, read: true }));
    }
    if (action) {
      save();
      render();
    }
  });
  document.addEventListener('pointerdown', event => {
    if (!panel.hidden && !panel.contains(event.target) && !event.target.closest('[data-action="toggle-notifications"]')
      && !event.target.closest('#notify-toasts')) {
      closePanel();
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !panel.hidden) closePanel();
  });
  window.addEventListener('resize', () => {
    positionPanel();
    positionToastHost();
  });
  // Another tab of the same account added or cleared notifications.
  window.addEventListener('storage', event => {
    if (event.key === storeKey()) {
      items = readJson(storeKey(), []);
      render();
    }
  });

  document.addEventListener('routine:tasks-changed', () => refreshTasks({ edited: true }));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkReminders(); });
  setInterval(checkReminders, CHECK_MS);
  setInterval(refreshTasks, 5 * 60000);
  setInterval(render, 60000); // keep "x min ago" fresh
  refreshTasks();
}
