import { accountKey } from './account-storage.js';
import { api } from './api.js';
import { playAlarmChime } from './clock.js';
import { dueNotices, isQuiet, lateNewNotices } from './reminders.js';
import { localDateString } from './task-format.js';
import { escapeHtml } from './text.js';

const MAX_ITEMS = 60;
const MAX_REMINDERS = 5;
const TOAST_MS = 7000;
const TOAST_ACTION_MS = 14000; // long enough to reach its buttons
const CHECK_MS = 15000;
export const MORNING_HOUR = 5; // someone still working after midnight is not asked or told about the new day yet

export const TIMED_PRESETS = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];
export const ALL_DAY_PRESETS = [0, 1440, 2880, 10080];
export { MAX_REMINDERS };
export { reminderLabel } from './reminders.js';

const storeKey = () => accountKey('routine.notifications');
const firedKey = () => accountKey('routine.notify.fired');
const snoozedKey = () => accountKey('routine.notify.snoozed');

let items = readJson(storeKey(), []);
let data = null; // the last answer of /api/reminders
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

/** `actions` are buttons: [{ label, run }]. With `stay` the toast waits until it is closed. */
function toast(item, actions = [], stay = false) {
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
      ${actions.length ? `<div class="notify-actions">${actions.map((a, i) => `<button type="button" class="keycap mini-keycap" data-toast-action="${i}">${escapeHtml(a.label)}</button>`).join('')}</div>` : ''}
    </div>
    <button type="button" class="icon-button notify-dismiss" aria-label="Close">×</button>`;
  const remove = () => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 220);
  };
  el.querySelector('.notify-dismiss').addEventListener('click', event => {
    event.stopPropagation();
    remove();
  });
  el.querySelector('.notify-actions')?.addEventListener('click', event => {
    event.stopPropagation();
    const button = event.target.closest('[data-toast-action]');
    if (!button) return;
    remove();
    actions[Number(button.dataset.toastAction)].run();
  });
  el.addEventListener('click', () => {
    remove();
    openPanel();
  });
  toasts.prepend(el);
  while (toasts.children.length > 3) toasts.lastElementChild.remove();
  if (!stay) setTimeout(remove, actions.length ? TOAST_ACTION_MS : TOAST_MS);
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
function notifySystem(title, body, stay) {
  const desktop = window.pywebview?.api;
  if (desktop?.notify) desktop.notify(title, body); // knows whether the window is in front
  else if (!document.hasFocus() && window.Notification?.permission === 'granted') new Notification(title, { body, requireInteraction: stay });
}

/** Push a notification into the panel and pop it out as a toast. */
export function notify({ title, body = '', kind = 'info', sound = true, actions = [], stay = false }) {
  const item = { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, title, body, kind, at: Date.now(), read: false };
  items = [item, ...items].slice(0, MAX_ITEMS);
  save();
  render();
  if (panel?.hidden !== false) toast(item, actions, stay); // an open panel already shows it
  notifySystem(title, body, stay);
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

/** Snoozed notices are kept in storage, so they survive a restart. */
function snooze(notice) {
  const { title, body, kind, task, focus, conflict, review, habit } = notice;
  const later = { at: Date.now() + data.settings.snooze * 60000, title, body, kind, focus, conflict, review, habit, task: task && { id: task.id, date: task.date } };
  localStorage.setItem(snoozedKey(), JSON.stringify([...Object.values(readJson(snoozedKey(), [])), later]));
}

/** Snoozed notices whose time has come. Those of a task that was finished, moved or deleted are dropped, and of a habit that is done. */
function takeSnoozed(now) {
  const all = Object.values(readJson(snoozedKey(), []));
  const due = all.filter(n => n.at <= now);
  if (due.length) localStorage.setItem(snoozedKey(), JSON.stringify(all.filter(n => n.at > now)));
  return due.filter(n => (!n.task || data.tasks.some(t => t.id === n.task.id && t.date === n.task.date && !t.completed))
    && (!n.habit || data.habits.some(h => h.id === n.habit && !h.done)));
}

const send = (name, detail) => document.dispatchEvent(new CustomEvent(name, { detail }));

function show(notice, sound) {
  const { settings } = data;
  const actions = [{ label: `Snooze ${settings.snooze} min`, run: () => snooze(notice) }];
  if (notice.focus) actions.unshift({ label: 'Focus timer', run: () => send('routine:open-pomo', { task_id: notice.task.id }) });
  if (notice.conflict) actions.unshift({ label: 'View', run: () => send('routine:open-planner') });
  if (notice.review) actions.unshift({ label: 'Daily note', run: () => send('routine:open-daily-note') });
  notify({ title: notice.title, body: notice.body, kind: notice.kind, sound, actions, stay: settings.stay });
}

function checkReminders() {
  if (!data) return;
  const now = Date.now();
  if (data.today !== localDateString()) {
    refreshReminders(); // the day changed since the data was read
    return;
  }
  if (isQuiet(data.settings, now)) return;
  const fired = readJson(firedKey(), {});
  const due = [...takeSnoozed(now), ...dueNotices(data, now, fired)];
  // Several at once, as after a start, ring once.
  let ring = data.settings.sound;
  for (const notice of due) {
    for (const key of notice.keys || []) fired[key] = now;
    show(notice, ring && !notice.silent);
    if (!notice.silent) ring = false;
  }
  for (const [key, ts] of Object.entries(fired)) {
    if (now - ts > 40 * 86400000) delete fired[key];
  }
  localStorage.setItem(firedKey(), JSON.stringify(fired));
}

let readSeq = 0;
async function refreshReminders({ edited = false } = {}) {
  const seq = ++readSeq;
  let next;
  try {
    next = await api(`/api/reminders?today=${localDateString()}`);
  } catch {
    return; // read again in five minutes
  }
  if (seq !== readSeq) return;
  if (edited && data) {
    // Planning something for this morning in the afternoon should not ring right away.
    const now = Date.now();
    const fired = readJson(firedKey(), {});
    for (const key of lateNewNotices(data, next, now)) fired[key] ??= now;
    localStorage.setItem(firedKey(), JSON.stringify(fired));
  }
  data = next;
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

  for (const name of ['tasks-changed', 'habits-changed', 'projects-changed', 'settings-changed']) {
    document.addEventListener(`routine:${name}`, () => refreshReminders({ edited: true }));
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkReminders(); });
  setInterval(checkReminders, CHECK_MS);
  setInterval(refreshReminders, 5 * 60000);
  setInterval(render, 60000); // keep "x min ago" fresh
  refreshReminders();
}
