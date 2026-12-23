import { accountKey } from './account-storage.js';
import { api } from './api.js';
import { rafThrottle } from './frame.js';
import { closeOpenModal, openModal } from './modal.js';
import { ALL_DAY_PRESETS, MAX_REMINDERS, TIMED_PRESETS, notify, reminderLabel } from './notifications.js';
import { bindQuickPreview, quickAdd } from './quickadd.js';
import { reapplyFolderResize } from './resizable.js';
import { escapeHtml } from './text.js';

const HOUR_HEIGHT = 56;
const SNAP_MINS = 15;
const VALID_VIEWS = new Set(['day', 'week', 'month', 'schedule']);

export function localDateString(date = new Date()) {
  const offset = date.getTimezoneOffset();
  return new Date(date.getTime() - offset * 60000).toISOString().slice(0, 10);
}

function parseLocalDate(key) {
  return new Date(`${key}T12:00:00`);
}

function addDaysToKey(key, delta) {
  const d = parseLocalDate(key);
  d.setDate(d.getDate() + delta);
  return localDateString(d);
}

function startOfWeekDate(d) {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  copy.setDate(copy.getDate() - copy.getDay());
  return copy;
}

function timeToMinutes(hhmm) {
  if (!hhmm || !hhmm.includes(':')) return null;
  const [h, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

function minutesToTime(total) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(total)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function snapMinutes(mins, step = SNAP_MINS) {
  return Math.round(mins / step) * step;
}

function formatHourGutter(hour) {
  if (hour === 0) return '12 AM';
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return '12 PM';
  return `${hour - 12} PM`;
}

function formatShortTime(hhmm) {
  const mins = timeToMinutes(hhmm);
  if (mins === null) return '';
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const suffix = h24 >= 12 ? 'p' : 'a';
  const h12 = h24 % 12 || 12;
  return m === 0 ? `${h12}${suffix}` : `${h12}:${String(m).padStart(2, '0')}${suffix}`;
}

function formatRangeTime(start, end) {
  const s = formatShortTime(start);
  const e = formatShortTime(end);
  return e ? `${s} – ${e}` : s;
}

function colorTokenClass(task) {
  if (task.color) return `gcal-color-${task.color}`;
  return `gcal-prio-${(task.priority || 'Medium').toLowerCase()}`;
}

/** Small "↻" and "2/5" markers for repeating tasks and subtask progress. */
function taskBadges(task) {
  const subs = task.subtasks || [];
  const done = subs.filter(s => s.done).length;
  return `${task.recurrence ? '<span class="task-badge" title="Repeats">↻</span>' : ''}${
    subs.length ? `<span class="task-badge" title="Subtasks done">${done}/${subs.length}</span>` : ''}`;
}

function layoutTimedEvents(tasks) {
  const items = tasks
    .map(t => {
      const start = timeToMinutes(t.start_time);
      const end = Math.max((timeToMinutes(t.end_time) ?? (start + 60)), start + 15);
      return { task: t, start, end };
    })
    .filter(item => item.start !== null)
    .sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

  const placed = [];
  let cluster = [];
  let clusterEnd = -1;

  const flushCluster = () => {
    if (!cluster.length) return;
    const colEnds = [];
    for (const item of cluster) {
      let col = colEnds.findIndex(end => end <= item.start);
      if (col === -1) {
        col = colEnds.length;
        colEnds.push(item.end);
      } else {
        colEnds[col] = item.end;
      }
      item.col = col;
    }
    const cols = colEnds.length;
    for (const item of cluster) {
      placed.push({ ...item, cols });
    }
    cluster = [];
  };

  for (const item of items) {
    if (cluster.length && item.start >= clusterEnd) {
      flushCluster();
    }
    cluster.push(item);
    clusterEnd = Math.max(clusterEnd, item.end);
  }
  flushCluster();
  return placed;
}

export function initTasks() {
  const shell = document.querySelector('#gcal-shell');
  const grid = document.querySelector('#calendar-grid');
  const title = document.querySelector('#calendar-title');
  const miniGrid = document.querySelector('#mini-calendar-grid');
  const miniTitle = document.querySelector('#mini-calendar-title');
  const selectedEl = document.querySelector('#selected-date');
  const listEl = document.querySelector('#task-list');
  const form = document.querySelector('#task-form');
  const eventForm = document.querySelector('#event-form');
  if (!shell || !grid || !title || !selectedEl || !listEl || !form || !eventForm) return;

  const storedView = localStorage.getItem(accountKey('routine.calView'));
  let viewMode = VALID_VIEWS.has(storedView) ? storedView : 'month';
  let selectedDate = localDateString(new Date());
  let anchorDate = parseLocalDate(selectedDate);
  let miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
  let tasksCache = [];
  let needsScrollWorkHours = true;
  let activeDrag = null;

  const filters = {
    High: true,
    Medium: true,
    Low: true,
    completed: true,
  };

  const notifyTasksChanged = () => {
    document.dispatchEvent(new CustomEvent('routine:tasks-changed'));
  };

  const getVisibleRange = () => {
    let mainStart;
    let mainEnd;
    if (viewMode === 'day') {
      const k = localDateString(anchorDate);
      mainStart = k;
      mainEnd = k;
    } else if (viewMode === 'week') {
      const s = startOfWeekDate(anchorDate);
      mainStart = localDateString(s);
      mainEnd = addDaysToKey(mainStart, 6);
    } else if (viewMode === 'schedule') {
      mainStart = localDateString(anchorDate);
      mainEnd = addDaysToKey(mainStart, 30);
    } else {
      const firstOfMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
      const gridStart = startOfWeekDate(firstOfMonth);
      mainStart = localDateString(gridStart);
      mainEnd = addDaysToKey(mainStart, 41);
    }

    const miniFirst = new Date(miniMonth.getFullYear(), miniMonth.getMonth(), 1, 12);
    const miniLast = new Date(miniMonth.getFullYear(), miniMonth.getMonth() + 1, 0, 12);
    const miniStart = localDateString(miniFirst);
    const miniEnd = localDateString(miniLast);

    const fetchStart = mainStart < miniStart ? mainStart : miniStart;
    const fetchEnd = mainEnd > miniEnd ? mainEnd : miniEnd;
    return { mainStart, mainEnd, fetchStart, fetchEnd };
  };

  const visibleTasks = () =>
    tasksCache.filter(t => filters[t.priority] !== false && (filters.completed || !t.completed));

  const tasksByDateMap = list => {
    const map = new Map();
    for (const t of list) {
      if (!t.date) continue;
      if (!map.has(t.date)) map.set(t.date, []);
      map.get(t.date).push(t);
    }
    return map;
  };

  const renderSidebarTasks = () => {
    selectedEl.textContent = new Intl.DateTimeFormat(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    }).format(parseLocalDate(selectedDate));

    const dayTasks = tasksCache.filter(t => t.date === selectedDate);
    listEl.innerHTML =
      dayTasks
        .map(task => {
          const timeBadge = !task.all_day && task.start_time
            ? `<span class="task-time">${escapeHtml(formatShortTime(task.start_time))}</span>`
            : '';
          return `
            <li class="task-item ${task.completed ? 'is-complete' : ''}" data-task-id="${task.id}" title="Drag onto the Day or Week grid to schedule">
              <button type="button" class="task-content" data-toggle-task="${task.id}">${timeBadge}${escapeHtml(task.content)}${taskBadges(task)}</button>
              <span class="priority priority-${task.priority.toLowerCase()}">${task.priority}</span>
              <button type="button" class="icon-button" data-edit-task="${task.id}" aria-label="Edit ${escapeHtml(task.content)}">Edit</button>
              <button type="button" class="icon-button" data-delete-task="${task.id}" aria-label="Delete ${escapeHtml(task.content)}">Delete</button>
            </li>`;
        })
        .join('') || '<li class="task-empty">Nothing planned here yet.</li>';
  };

  const renderMiniCalendar = () => {
    if (!miniGrid || !miniTitle) return;
    const year = miniMonth.getFullYear();
    const mon = miniMonth.getMonth();
    miniTitle.textContent = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(miniMonth);

    const first = new Date(year, mon, 1, 12);
    const start = startOfWeekDate(first);
    const today = localDateString(new Date());
    const dateSet = new Set(tasksCache.map(t => t.date).filter(Boolean));

    let html = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
      .map(d => `<span class="gcal-mini-label">${d}</span>`)
      .join('');

    for (let i = 0; i < 42; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, 12);
      const key = localDateString(d);
      const isOutside = d.getMonth() !== mon;
      const hasEvents = dateSet.has(key);
      html += `<button type="button" class="gcal-mini-day ${isOutside ? 'is-outside' : ''} ${
        key === selectedDate ? 'is-selected' : ''
      } ${key === today ? 'is-today' : ''} ${hasEvents ? 'has-events' : ''}" data-mini-date="${key}">${d.getDate()}</button>`;
    }
    miniGrid.innerHTML = html;
  };

  const renderViewTitle = () => {
    if (viewMode === 'day') {
      title.textContent = new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
      }).format(anchorDate);
    } else if (viewMode === 'week') {
      const start = startOfWeekDate(anchorDate);
      const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 12);
      title.textContent = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
        .formatRange(start, end);
    } else if (viewMode === 'schedule') {
      const end = parseLocalDate(addDaysToKey(localDateString(anchorDate), 30));
      const sFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(anchorDate);
      const eFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).format(end);
      title.textContent = `${sFmt} – ${eFmt}`;
    } else {
      title.textContent = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(anchorDate);
    }

    shell.querySelectorAll('[data-cal-view]').forEach(btn => {
      const active = btn.dataset.calView === viewMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  };

  const renderChip = (task, compact = false) => {
    const timeText = !task.all_day && task.start_time ? `<span class="gcal-chip-time">${formatShortTime(task.start_time)}</span>` : '';
    return `
      <div class="gcal-chip ${colorTokenClass(task)} ${task.completed ? 'is-complete' : ''} ${
        task.all_day || !task.start_time ? 'is-allday' : 'is-timed'
      }" data-task-id="${task.id}" data-task-date="${task.date}">
        <button type="button" class="gcal-chip-check" data-toggle-task="${task.id}" aria-label="Toggle ${escapeHtml(task.content)}"></button>
        ${compact ? '' : timeText}
        <span class="gcal-chip-title">${escapeHtml(task.content)}</span>${compact ? '' : taskBadges(task)}
      </div>`;
  };

  const renderMonthView = byDate => {
    const year = anchorDate.getFullYear();
    const mon = anchorDate.getMonth();
    const first = new Date(year, mon, 1, 12);
    const last = new Date(year, mon + 1, 0, 12);
    const gridStart = startOfWeekDate(first);
    const totalDaysNeeded = first.getDay() + last.getDate();
    const rows = totalDaysNeeded > 35 ? 6 : 5;
    const totalCells = rows * 7;
    const today = localDateString(new Date());

    const headHtml = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
      .map(day => `<div class="gcal-month-head-cell">${day}</div>`)
      .join('');

    let cellsHtml = '';
    for (let i = 0; i < totalCells; i++) {
      const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i, 12);
      const key = localDateString(d);
      const isOutside = d.getMonth() !== mon;
      const dayItems = byDate.get(key) || [];
      const maxShown = rows === 6 ? 3 : 4;
      const shown = dayItems.slice(0, maxShown);
      const extra = dayItems.length - shown.length;
      const dayText = d.getDate() === 1
        ? `${new Intl.DateTimeFormat(undefined, { month: 'short' }).format(d)} 1`
        : String(d.getDate());

      cellsHtml += `
        <div class="gcal-month-cell ${isOutside ? 'is-outside' : ''} ${key === today ? 'is-today' : ''} ${
          key === selectedDate ? 'is-selected' : ''
        }" data-date="${key}">
          <div class="gcal-month-cell-top">
            <button type="button" class="gcal-day-num" data-select-date="${key}">${dayText}</button>
            <button type="button" class="gcal-cell-add" data-quick-add="${key}" aria-label="Add event on ${key}">+</button>
          </div>
          <div class="gcal-month-chips">
            ${shown.map(t => renderChip(t)).join('')}
            ${extra > 0 ? `<button type="button" class="gcal-more-btn" data-more-date="${key}">+${extra} more</button>` : ''}
          </div>
        </div>`;
    }

    grid.innerHTML = `
      <div class="gcal-month">
        <div class="gcal-month-head">${headHtml}</div>
        <div class="gcal-month-grid" style="--month-rows:${rows}">${cellsHtml}</div>
      </div>`;
  };

  const renderTimeGridView = (byDate, dayKeys) => {
    const today = localDateString(new Date());
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const nowTop = (nowMinutes / 60) * HOUR_HEIGHT;
    const isSingle = dayKeys.length === 1;

    const tzOffsetMins = -now.getTimezoneOffset();
    const tzSign = tzOffsetMins >= 0 ? '+' : '-';
    const absTz = Math.abs(tzOffsetMins);
    const tzH = Math.floor(absTz / 60);
    const tzM = absTz % 60;
    const tzLabel = `GMT${tzSign}${tzH}${tzM ? `:${String(tzM).padStart(2, '0')}` : ''}`;

    const headerCols = dayKeys
      .map(key => {
        const d = parseLocalDate(key);
        const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(d);
        return `
          <button type="button" class="gcal-col-head ${key === today ? 'is-today' : ''} ${
            key === selectedDate ? 'is-selected' : ''
          }" data-select-date="${key}">
            <span class="gcal-col-weekday">${weekday}</span>
            <span class="gcal-col-daynum">${d.getDate()}</span>
          </button>`;
      })
      .join('');

    const allDayCols = dayKeys
      .map(key => {
        const allDayItems = (byDate.get(key) || []).filter(t => t.all_day || !t.start_time);
        return `
          <div class="gcal-allday-cell" data-date="${key}">
            ${allDayItems.map(t => renderChip(t, true)).join('')}
          </div>`;
      })
      .join('');

    let gutterHtml = '';
    for (let h = 0; h < 24; h++) {
      gutterHtml += `<div class="gcal-gutter-hour">${h === 0 ? '' : formatHourGutter(h)}</div>`;
    }

    const dayColsHtml = dayKeys
      .map(key => {
        const timed = (byDate.get(key) || []).filter(t => !t.all_day && t.start_time);
        const laidOut = layoutTimedEvents(timed);
        const eventsHtml = laidOut
          .map(({ task, start, end, col, cols }) => {
            const top = (start / 60) * HOUR_HEIGHT;
            const height = Math.max(22, ((end - start) / 60) * HOUR_HEIGHT - 1);
            const left = (col / cols) * 100;
            const width = (1 / cols) * 100;
            const showDesc = height >= 56 && task.description;
            return `
              <div class="gcal-event ${colorTokenClass(task)} ${task.completed ? 'is-complete' : ''}"
                   data-task-id="${task.id}"
                   data-task-date="${task.date}"
                   data-start-min="${start}"
                   data-end-min="${end}"
                   style="top:${top}px;height:${height}px;left:calc(${left}% + 2px);width:calc(${width}% - 4px);">
                <div class="gcal-event-head">
                  <button type="button" class="gcal-chip-check" data-toggle-task="${task.id}" aria-label="Toggle ${escapeHtml(task.content)}"></button>
                  <span class="gcal-event-title">${escapeHtml(task.content)}</span>${taskBadges(task)}
                </div>
                <div class="gcal-event-time">${escapeHtml(formatRangeTime(task.start_time, task.end_time || minutesToTime(end)))}</div>
                ${showDesc ? `<div class="gcal-event-desc">${escapeHtml(task.description)}</div>` : ''}
                <div class="gcal-event-resize" data-resize-task="${task.id}" title="Drag to resize"></div>
              </div>`;
          })
          .join('');

        const hourLines = Array.from({ length: 24 }, () => '<div class="gcal-hour-slot"></div>').join('');
        const nowLine = key === today
          ? `<div class="gcal-now-line" style="top:${nowTop}px"><span class="gcal-now-dot"></span></div>`
          : '';

        return `
          <div class="gcal-day-col ${key === today ? 'is-today' : ''}" data-date="${key}">
            ${hourLines}
            ${eventsHtml}
            ${nowLine}
          </div>`;
      })
      .join('');

    const prevScroll = grid.querySelector('.gcal-time-scroll')?.scrollTop;
    grid.innerHTML = `
      <div class="gcal-timegrid ${isSingle ? 'is-day' : 'is-week'}" style="--col-count:${dayKeys.length};--hour-height:${HOUR_HEIGHT}px">
        <div class="gcal-time-header">
          <div class="gcal-time-corner">${tzLabel}</div>
          <div class="gcal-col-heads">${headerCols}</div>
        </div>
        <div class="gcal-allday-row">
          <div class="gcal-allday-label">All-day</div>
          <div class="gcal-allday-cells">${allDayCols}</div>
        </div>
        <div class="gcal-time-scroll">
          <div class="gcal-time-body">
            <div class="gcal-time-gutter">${gutterHtml}</div>
            <div class="gcal-day-cols">${dayColsHtml}</div>
          </div>
        </div>
      </div>`;

    const scroller = grid.querySelector('.gcal-time-scroll');
    if (scroller) {
      if (needsScrollWorkHours) {
        scroller.scrollTop = 7.5 * HOUR_HEIGHT;
        needsScrollWorkHours = false;
      } else if (typeof prevScroll === 'number') {
        scroller.scrollTop = prevScroll;
      }
    }
  };

  const renderScheduleView = byDate => {
    const startKey = localDateString(anchorDate);
    const today = localDateString(new Date());
    const rows = [];

    for (let i = 0; i <= 30; i++) {
      const key = addDaysToKey(startKey, i);
      const items = byDate.get(key) || [];
      if (!items.length) continue;
      const d = parseLocalDate(key);
      const monWeek = new Intl.DateTimeFormat(undefined, { month: 'short', weekday: 'short' })
        .format(d);
      rows.push(`
        <div class="gcal-agenda-day ${key === today ? 'is-today' : ''}">
          <button type="button" class="gcal-agenda-date" data-select-date="${key}">
            <span class="gcal-agenda-num">${d.getDate()}</span>
            <span class="gcal-agenda-label">${monWeek}</span>
          </button>
          <div class="gcal-agenda-items">
            ${items
              .map(task => {
                const when = task.all_day || !task.start_time
                  ? 'All day'
                  : formatRangeTime(task.start_time, task.end_time);
                return `
                  <div class="gcal-agenda-row ${task.completed ? 'is-complete' : ''}" data-task-id="${task.id}">
                    <span class="gcal-agenda-dot ${colorTokenClass(task)}"></span>
                    <span class="gcal-agenda-time">${escapeHtml(when)}</span>
                    <button type="button" class="gcal-chip-check" data-toggle-task="${task.id}" aria-label="Toggle ${escapeHtml(task.content)}"></button>
                    <button type="button" class="gcal-agenda-title" data-edit-task="${task.id}">${escapeHtml(task.content)}</button>
                    <span class="priority priority-${task.priority.toLowerCase()}">${task.priority}</span>
                  </div>`;
              })
              .join('')}
          </div>
        </div>`);
    }

    grid.innerHTML = rows.length
      ? `<div class="gcal-schedule">${rows.join('')}</div>`
      : `<div class="gcal-schedule-empty">
           <p>No tasks scheduled in the next 30 days.</p>
           <button type="button" class="keycap primary" data-action="new-event">+ Create event</button>
         </div>`;
  };

  const renderMainCalendar = () => {
    renderViewTitle();
    const byDate = tasksByDateMap(visibleTasks());
    if (viewMode === 'month') {
      renderMonthView(byDate);
    } else if (viewMode === 'day') {
      renderTimeGridView(byDate, [localDateString(anchorDate)]);
    } else if (viewMode === 'week') {
      const start = startOfWeekDate(anchorDate);
      const keys = Array.from({ length: 7 }, (_, i) =>
        localDateString(new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, 12))
      );
      renderTimeGridView(byDate, keys);
    } else {
      renderScheduleView(byDate);
    }
    reapplyFolderResize('calendar'); // the render above removed the resize handles
  };

  let loadSeq = 0;
  const isVisible = () => Boolean(document.querySelector('#view-tasks')?.classList.contains('is-active'));
  const loadAndRender = async () => {
    // Opening the Calendar (routine:view-changed) always loads, so a hidden one can wait.
    if (!isVisible()) return;
    const seq = ++loadSeq;
    const { fetchStart, fetchEnd } = getVisibleRange();
    let fetched;
    try {
      fetched = await api(`/api/tasks?start=${fetchStart}&end=${fetchEnd}`);
    } catch {
      return;
    }
    // Ignore responses that arrive after a newer navigation started (prevents stale weeks/months).
    if (seq !== loadSeq) return;
    tasksCache = fetched;
    renderMiniCalendar();
    renderMainCalendar();
    renderSidebarTasks();
  };

  // --- Event Create / Edit Modal ---
  const modalEl = document.querySelector('#event-modal');
  const modalTitleEl = document.querySelector('#event-modal-title');
  const idInput = document.querySelector('#event-id');
  const contentInput = document.querySelector('#event-content');
  const dateInput = document.querySelector('#event-date');
  const priorityInput = document.querySelector('#event-priority');
  const allDayInput = document.querySelector('#event-all-day');
  const timeRowEl = document.querySelector('#event-time-row');
  const startInput = document.querySelector('#event-start-time');
  const endInput = document.querySelector('#event-end-time');
  const descInput = document.querySelector('#event-description');
  const errEl = document.querySelector('#event-form-error');
  const completeBtn = document.querySelector('#event-toggle-complete');
  const deleteBtn = document.querySelector('#event-delete-btn');
  const recurrenceInput = document.querySelector('#event-recurrence');
  const noteLinkEl = document.querySelector('#event-note-link');
  const subtasksEl = document.querySelector('#event-subtasks');
  const subtaskCountEl = document.querySelector('#event-subtask-count');
  let selectedColor = '';
  let subtasks = [];
  let openNoteId = null;

  const renderSubtasks = () => {
    if (!subtasksEl) return;
    subtasksEl.innerHTML = subtasks
      .map((item, idx) => `<li class="event-subtask">
          <input type="checkbox" data-subtask-done="${idx}" ${item.done ? 'checked' : ''} aria-label="Done">
          <input type="text" data-subtask-text="${idx}" value="${escapeHtml(item.text)}" maxlength="200" placeholder="Subtask" aria-label="Subtask ${idx + 1}">
          <button type="button" class="icon-button" data-remove-subtask="${idx}" aria-label="Remove subtask ${idx + 1}">×</button>
        </li>`)
      .join('');
    const done = subtasks.filter(s => s.done).length;
    if (subtaskCountEl) subtaskCountEl.textContent = subtasks.length ? `${done}/${subtasks.length}` : '';
  };

  subtasksEl?.addEventListener('input', event => {
    const text = event.target.closest('[data-subtask-text]');
    if (text) subtasks[Number(text.dataset.subtaskText)].text = text.value;
  });
  subtasksEl?.addEventListener('change', event => {
    const box = event.target.closest('[data-subtask-done]');
    if (!box) return;
    subtasks[Number(box.dataset.subtaskDone)].done = box.checked;
    renderSubtasks();
  });
  subtasksEl?.addEventListener('keydown', event => {
    // Enter in a subtask adds the next one instead of submitting the form.
    if (event.key !== 'Enter' || !event.target.closest('[data-subtask-text]')) return;
    event.preventDefault();
    document.querySelector('#event-add-subtask')?.click();
  });
  subtasksEl?.addEventListener('click', event => {
    const btn = event.target.closest('[data-remove-subtask]');
    if (!btn) return;
    subtasks.splice(Number(btn.dataset.removeSubtask), 1);
    renderSubtasks();
  });
  document.querySelector('#event-add-subtask')?.addEventListener('click', () => {
    if (subtasks.length >= 30) return;
    subtasks.push({ text: '', done: false });
    renderSubtasks();
    subtasksEl?.querySelector(`[data-subtask-text="${subtasks.length - 1}"]`)?.focus();
  });
  document.querySelector('#event-open-note')?.addEventListener('click', () => {
    if (!openNoteId) return;
    closeOpenModal();
    document.dispatchEvent(new CustomEvent('routine:open-note', { detail: { id: openNoteId } }));
  });

  const setColorSelection = color => {
    selectedColor = color || '';
    modalEl?.querySelectorAll('[data-event-color]').forEach(btn => {
      btn.classList.toggle('is-selected', btn.dataset.eventColor === selectedColor);
    });
  };

  const remindersEl = document.querySelector('#event-reminders');
  const addReminderBtn = document.querySelector('#event-add-reminder');
  let reminders = [];

  const renderReminders = () => {
    if (!remindersEl) return;
    const allDay = allDayInput?.checked;
    const presets = allDay ? ALL_DAY_PRESETS : TIMED_PRESETS;
    remindersEl.innerHTML = reminders
      .map((minutes, idx) => {
        const options = [...new Set([...presets, minutes])].sort((a, b) => a - b);
        return `<li class="event-reminder">
          <select data-reminder-index="${idx}" aria-label="Notification ${idx + 1}">
            ${options.map(m => `<option value="${m}" ${m === minutes ? 'selected' : ''}>${escapeHtml(reminderLabel(m, allDay))}</option>`).join('')}
          </select>
          <button type="button" class="icon-button" data-remove-reminder="${idx}" aria-label="Remove notification ${idx + 1}">×</button>
        </li>`;
      })
      .join('');
    if (addReminderBtn) addReminderBtn.hidden = reminders.length >= MAX_REMINDERS;
  };

  remindersEl?.addEventListener('change', event => {
    const select = event.target.closest('[data-reminder-index]');
    if (select) reminders[Number(select.dataset.reminderIndex)] = Number(select.value);
  });
  remindersEl?.addEventListener('click', event => {
    const btn = event.target.closest('[data-remove-reminder]');
    if (!btn) return;
    reminders.splice(Number(btn.dataset.removeReminder), 1);
    renderReminders();
  });
  addReminderBtn?.addEventListener('click', () => {
    const presets = allDayInput?.checked ? ALL_DAY_PRESETS : TIMED_PRESETS;
    const next = presets.find(m => !reminders.includes(m)) ?? presets[presets.length - 1];
    if (reminders.length < MAX_REMINDERS) reminders.push(next);
    renderReminders();
  });

  const syncTimeVisibility = () => {
    if (timeRowEl && allDayInput) {
      timeRowEl.hidden = allDayInput.checked;
    }
    renderReminders();
  };

  allDayInput?.addEventListener('change', syncTimeVisibility);

  modalEl?.addEventListener('click', event => {
    const swatch = event.target.closest('[data-event-color]');
    if (swatch) setColorSelection(swatch.dataset.eventColor);
  });

  const openEventModal = (opts = {}) => {
    const task = opts.task || null;
    errEl.hidden = true;
    errEl.textContent = '';

    if (task) {
      modalTitleEl.textContent = 'Edit task';
      idInput.value = String(task.id);
      contentInput.value = task.content || '';
      dateInput.value = task.date || selectedDate;
      priorityInput.value = task.priority || 'Medium';
      const isAllDay = task.all_day || !task.start_time;
      allDayInput.checked = isAllDay;
      startInput.value = task.start_time || '09:00';
      endInput.value = task.end_time || '10:00';
      descInput.value = task.description || '';
      setColorSelection(task.color || '');
      reminders = Array.isArray(task.reminders) ? [...task.reminders] : [];
      subtasks = (task.subtasks || []).map(item => ({ ...item }));
      if (recurrenceInput) recurrenceInput.value = task.recurrence || '';
      openNoteId = task.note_id || null;
      completeBtn.hidden = false;
      completeBtn.textContent = task.completed ? 'Mark incomplete' : 'Mark complete';
      deleteBtn.hidden = false;
    } else {
      modalTitleEl.textContent = 'Create event / task';
      idInput.value = '';
      contentInput.value = '';
      dateInput.value = opts.date || selectedDate;
      priorityInput.value = 'Medium';
      const isAllDay = opts.all_day !== undefined ? opts.all_day : true;
      allDayInput.checked = isAllDay;
      startInput.value = opts.start_time || '09:00';
      endInput.value = opts.end_time || '10:00';
      descInput.value = '';
      setColorSelection('');
      // Like Google Calendar: one default notification that can be changed or removed.
      reminders = [isAllDay ? 0 : 10];
      subtasks = [];
      if (recurrenceInput) recurrenceInput.value = '';
      openNoteId = null;
      completeBtn.hidden = true;
      deleteBtn.hidden = true;
    }
    if (noteLinkEl) noteLinkEl.hidden = !openNoteId;
    renderSubtasks();
    syncTimeVisibility();
    openModal('event-modal');
    setTimeout(() => contentInput?.focus(), 20);
  };

  eventForm.addEventListener('submit', async event => {
    event.preventDefault();
    errEl.hidden = true;
    const payload = {
      content: contentInput.value.trim(),
      date: dateInput.value,
      priority: priorityInput.value,
      all_day: allDayInput.checked,
      description: descInput.value,
      color: selectedColor,
      reminders: [...new Set(reminders)],
      recurrence: recurrenceInput?.value || '',
      subtasks: subtasks.filter(item => item.text.trim()),
    };
    if (!payload.all_day) {
      payload.start_time = startInput.value;
      payload.end_time = endInput.value;
    } else {
      payload.start_time = null;
      payload.end_time = null;
    }
    try {
      if (idInput.value) {
        await api(`/api/tasks/${idInput.value}`, { method: 'PATCH', body: JSON.stringify(payload) });
      } else {
        await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
      }
      selectedDate = payload.date;
      anchorDate = parseLocalDate(selectedDate);
      miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
      closeOpenModal();
      await loadAndRender();
      notifyTasksChanged();
    } catch (err) {
      errEl.textContent = err.message || 'Could not save task.';
      errEl.hidden = false;
    }
  });

  completeBtn?.addEventListener('click', async () => {
    const id = Number(idInput.value);
    const task = tasksCache.find(t => t.id === id);
    if (!task) return;
    errEl.hidden = true;
    try {
      await api(`/api/tasks/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ completed: !task.completed }),
      });
      closeOpenModal();
      await loadAndRender();
      notifyTasksChanged();
    } catch (err) {
      errEl.textContent = err.message || 'Could not update task.';
      errEl.hidden = false;
    }
  });

  deleteBtn?.addEventListener('click', async () => {
    const id = Number(idInput.value);
    if (!id || !window.confirm(`Delete “${tasksCache.find(t => t.id === id)?.content || 'this task'}”?`)) return;
    errEl.hidden = true;
    try {
      await api(`/api/tasks/${id}`, { method: 'DELETE' });
      closeOpenModal();
      await loadAndRender();
      notifyTasksChanged();
    } catch (err) {
      errEl.textContent = err.message || 'Could not delete task.';
      errEl.hidden = false;
    }
  });

  // --- Quick Sidebar Form & List Actions ---
  bindQuickPreview(form.querySelector('#task-input'), document.querySelector('#task-quick-preview'));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const input = form.querySelector('#task-input');
    const prioritySelect = form.querySelector('#task-priority');
    const content = input.value.trim();
    if (!content) return;
    try {
      const task = await quickAdd(content, { date: selectedDate, priority: prioritySelect.value });
      selectedDate = task.date;
      anchorDate = parseLocalDate(selectedDate);
      miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
    } catch (err) {
      const preview = document.querySelector('#task-quick-preview');
      if (preview) preview.textContent = err.message;
      return;
    }
    form.reset();
    await loadAndRender();
    notifyTasksChanged();
  });

  const changeTask = async (id, options) => {
    try {
      await api(`/api/tasks/${id}`, options);
    } catch (err) {
      notify({ title: 'Could not save the change', body: err.message, sound: false });
    }
    await loadAndRender();
    notifyTasksChanged();
  };

  // --- Navigation, View Switcher, Filters, Click Actions ---
  shell.addEventListener('click', async event => {
    if (activeDrag?.moved) return;

    const toggleBtn = event.target.closest('[data-toggle-task]');
    if (toggleBtn) {
      event.stopPropagation();
      const id = toggleBtn.dataset.toggleTask;
      const done = tasksCache.find(t => t.id === Number(id))?.completed;
      await changeTask(id, { method: 'PATCH', body: JSON.stringify({ completed: !done }) });
      return;
    }

    const deleteBtnRow = event.target.closest('[data-delete-task]');
    if (deleteBtnRow) {
      const id = deleteBtnRow.dataset.deleteTask;
      const name = tasksCache.find(t => t.id === Number(id))?.content || 'this task';
      if (window.confirm(`Delete “${name}”?`)) await changeTask(id, { method: 'DELETE' });
      return;
    }

    const editBtn = event.target.closest('[data-edit-task]');
    if (editBtn) {
      const task = tasksCache.find(t => t.id === Number(editBtn.dataset.editTask));
      if (task) openEventModal({ task });
      return;
    }

    const viewBtn = event.target.closest('[data-cal-view]');
    if (viewBtn) {
      const next = viewBtn.dataset.calView;
      if (VALID_VIEWS.has(next) && next !== viewMode) {
        viewMode = next;
        localStorage.setItem(accountKey('routine.calView'), viewMode);
        if (viewMode === 'day' || viewMode === 'week') needsScrollWorkHours = true;
        await loadAndRender();
      }
      return;
    }

    const actionEl = event.target.closest('[data-action]');
    if (actionEl) {
      const action = actionEl.dataset.action;
      if (action === 'toggle-cal-sidebar') {
        const collapsed = shell.classList.toggle('is-sidebar-collapsed');
        actionEl.setAttribute('aria-expanded', String(!collapsed));
      } else if (action === 'new-event') {
        openEventModal({ date: selectedDate, all_day: viewMode === 'month' || viewMode === 'schedule' });
      } else if (action === 'cal-today') {
        const today = localDateString(new Date());
        selectedDate = today;
        anchorDate = parseLocalDate(today);
        miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
        await loadAndRender();
      } else if (action === 'prev-range' || action === 'next-range') {
        const dir = action === 'prev-range' ? -1 : 1;
        if (viewMode === 'day') {
          anchorDate.setDate(anchorDate.getDate() + dir);
          selectedDate = localDateString(anchorDate);
        } else if (viewMode === 'week') {
          anchorDate.setDate(anchorDate.getDate() + dir * 7);
          selectedDate = localDateString(anchorDate);
        } else if (viewMode === 'schedule') {
          anchorDate.setDate(anchorDate.getDate() + dir * 14);
          selectedDate = localDateString(anchorDate);
        } else {
          anchorDate = new Date(anchorDate.getFullYear(), anchorDate.getMonth() + dir, 1, 12);
          // The day list and "New event" follow the month on screen.
          const today = localDateString();
          selectedDate = localDateString(anchorDate);
          if (today.slice(0, 7) === selectedDate.slice(0, 7)) selectedDate = today;
        }
        miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
        await loadAndRender();
      } else if (action === 'previous-month' || action === 'next-month') {
        const dir = action === 'previous-month' ? -1 : 1;
        miniMonth = new Date(miniMonth.getFullYear(), miniMonth.getMonth() + dir, 1, 12);
        await loadAndRender();
      }
      return;
    }

    const miniDay = event.target.closest('[data-mini-date]');
    if (miniDay) {
      selectedDate = miniDay.dataset.miniDate;
      anchorDate = parseLocalDate(selectedDate);
      miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
      await loadAndRender();
      return;
    }

    const quickAdd = event.target.closest('[data-quick-add]');
    if (quickAdd) {
      selectedDate = quickAdd.dataset.quickAdd;
      openEventModal({ date: selectedDate, all_day: true });
      return;
    }

    const moreBtn = event.target.closest('[data-more-date]');
    if (moreBtn) {
      selectedDate = moreBtn.dataset.moreDate;
      anchorDate = parseLocalDate(selectedDate);
      viewMode = 'day';
      localStorage.setItem(accountKey('routine.calView'), viewMode);
      needsScrollWorkHours = true;
      await loadAndRender();
      return;
    }

    const selectDateEl = event.target.closest('[data-select-date]');
    if (selectDateEl) {
      selectedDate = selectDateEl.dataset.selectDate;
      anchorDate = parseLocalDate(selectedDate);
      miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
      await loadAndRender(); // the day may belong to a month that is not loaded yet
      return;
    }

    const monthCell = event.target.closest('.gcal-month-cell[data-date]');
    if (monthCell && !event.target.closest('[data-task-id]')) {
      selectedDate = monthCell.dataset.date;
      anchorDate = parseLocalDate(selectedDate);
      renderMiniCalendar();
      renderSidebarTasks();
      grid.querySelectorAll('.gcal-month-cell').forEach(c => {
        c.classList.toggle('is-selected', c.dataset.date === selectedDate);
      });
    }
  });

  grid.addEventListener('dblclick', event => {
    const monthCell = event.target.closest('.gcal-month-cell[data-date]');
    if (monthCell && !event.target.closest('[data-task-id], [data-quick-add], [data-more-date], [data-select-date]')) {
      selectedDate = monthCell.dataset.date;
      openEventModal({ date: selectedDate, all_day: true });
    }
  });

  shell.addEventListener('change', event => {
    const filterBox = event.target.closest('[data-cal-filter]');
    if (!filterBox) return;
    filters[filterBox.dataset.calFilter] = filterBox.checked;
    renderMainCalendar();
  });

  // --- Google Calendar Pointer Drag-and-Drop / Resize / Slot-Select ---
  const clearDropTargets = () => {
    grid.querySelectorAll('.is-drop-target').forEach(el => el.classList.remove('is-drop-target'));
    grid.querySelectorAll('.gcal-drag-preview, .gcal-create-preview').forEach(el => el.remove());
  };

  shell.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    if (event.target.closest('[data-quick-add], [data-more-date], [data-select-date], [data-edit-task], [data-delete-task]')) return;
    // The day list's title is a toggle button; let it start a drag but keep chip checkboxes clickable.
    if (event.target.closest('[data-toggle-task]') && !event.target.closest('.task-item')) return;

    // 1. Resize timed event bottom edge
    const resizeHandle = event.target.closest('[data-resize-task]');
    if (resizeHandle) {
      const taskId = Number(resizeHandle.dataset.resizeTask);
      const task = tasksCache.find(t => t.id === taskId);
      const evEl = resizeHandle.closest('.gcal-event');
      const dayCol = resizeHandle.closest('.gcal-day-col');
      if (!task || !evEl || !dayCol) return;
      event.preventDefault();
      const startMin = Number(evEl.dataset.startMin);
      let currentEnd = Number(evEl.dataset.endMin);
      evEl.classList.add('is-resizing');

      const timeEl = evEl.querySelector('.gcal-event-time');
      const onMove = rafThrottle(moveEv => {
        const rect = dayCol.getBoundingClientRect();
        const mins = snapMinutes(((moveEv.clientY - rect.top) / HOUR_HEIGHT) * 60);
        const nextEnd = Math.max(startMin + SNAP_MINS, Math.min(24 * 60 - 1, mins));
        if (nextEnd === currentEnd && evEl.style.height) return;
        currentEnd = nextEnd;
        evEl.style.height = `${Math.max(22, ((currentEnd - startMin) / 60) * HOUR_HEIGHT - 1)}px`;
        if (timeEl) timeEl.textContent = formatRangeTime(minutesToTime(startMin), minutesToTime(currentEnd));
      });

      const cleanupResize = () => {
        onMove.flush();
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        evEl.classList.remove('is-resizing');
      };

      const onCancel = () => {
        cleanupResize();
        renderMainCalendar();
      };

      const onUp = async () => {
        cleanupResize();
        const newEndStr = minutesToTime(currentEnd);
        if (newEndStr !== task.end_time) {
          try {
            await api(`/api/tasks/${task.id}`, {
              method: 'PATCH',
              body: JSON.stringify({ end_time: newEndStr, all_day: false }),
            });
            await loadAndRender();
            notifyTasksChanged();
          } catch {
            renderMainCalendar();
          }
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      return;
    }

    // 2. Drag timed event OR chip (month / all-day)
    const itemEl = event.target.closest('.gcal-event[data-task-id], .gcal-chip[data-task-id], .task-item[data-task-id]');
    if (itemEl) {
      const taskId = Number(itemEl.dataset.taskId);
      const task = tasksCache.find(t => t.id === taskId);
      if (!task) return;

      const startX = event.clientX;
      const startY = event.clientY;
      const rect = itemEl.getBoundingClientRect();
      const offsetY = startY - rect.top;
      const isTimed = itemEl.classList.contains('gcal-event');
      const duration = isTimed
        ? Math.max(SNAP_MINS, (Number(itemEl.dataset.endMin) - Number(itemEl.dataset.startMin)) || 60)
        : 60;

      let ghost = null;
      let dropResult = null;
      let preview = null;
      let dropTarget = null;
      let lastPoint = null;
      let scrollFrame = 0;
      const state = { moved: false };
      activeDrag = state;
      const scroller = grid.querySelector('.gcal-time-scroll');

      const setDropTarget = el => {
        if (dropTarget === el) return;
        dropTarget?.classList.remove('is-drop-target');
        dropTarget = el;
        dropTarget?.classList.add('is-drop-target');
      };

      const hidePreview = () => {
        preview?.remove();
      };

      const updateDrop = (clientX, clientY) => {
        dropResult = null;
        const hits = document.elementsFromPoint(clientX, clientY);
        const dayCol = hits.find(el => el.classList?.contains('gcal-day-col'));
        const allDayCell = hits.find(el => el.classList?.contains('gcal-allday-cell'));
        const monthCell = hits.find(el => el.classList?.contains('gcal-month-cell'));

        if (dayCol) {
          setDropTarget(null);
          const cRect = dayCol.getBoundingClientRect();
          const relY = clientY - cRect.top - (isTimed ? offsetY : 12);
          let newStart = snapMinutes((relY / HOUR_HEIGHT) * 60);
          newStart = Math.max(0, Math.min(24 * 60 - duration, newStart));
          const newEnd = Math.min(24 * 60 - 1, newStart + duration);
          if (!preview) {
            preview = document.createElement('div');
            preview.className = `gcal-drag-preview ${colorTokenClass(task)}`;
          }
          if (preview.parentElement !== dayCol) dayCol.appendChild(preview);
          const label = `${newStart}-${newEnd}`;
          if (preview.dataset.range !== label) {
            preview.dataset.range = label;
            preview.style.top = `${(newStart / 60) * HOUR_HEIGHT}px`;
            preview.style.height = `${Math.max(22, ((newEnd - newStart) / 60) * HOUR_HEIGHT - 1)}px`;
            preview.innerHTML = `<strong>${escapeHtml(task.content)}</strong><span>${formatRangeTime(
              minutesToTime(newStart),
              minutesToTime(newEnd)
            )}</span>`;
          }
          dropResult = {
            date: dayCol.dataset.date,
            all_day: false,
            start_time: minutesToTime(newStart),
            end_time: minutesToTime(newEnd),
          };
        } else if (allDayCell) {
          hidePreview();
          setDropTarget(allDayCell);
          dropResult = {
            date: allDayCell.dataset.date,
            all_day: true,
            start_time: null,
            end_time: null,
          };
        } else if (monthCell) {
          hidePreview();
          setDropTarget(monthCell);
          dropResult = { date: monthCell.dataset.date };
        } else {
          hidePreview();
          setDropTarget(null);
        }
      };

      // Keep scrolling the time grid while the pointer rests near its top/bottom edge.
      const autoScroll = () => {
        scrollFrame = 0;
        if (!state.moved || !lastPoint || !scroller?.isConnected) return;
        const sRect = scroller.getBoundingClientRect();
        const edge = 48;
        let delta = 0;
        if (lastPoint.y < sRect.top + edge) delta = -Math.ceil((sRect.top + edge - lastPoint.y) / 4);
        else if (lastPoint.y > sRect.bottom - edge) delta = Math.ceil((lastPoint.y - (sRect.bottom - edge)) / 4);
        if (!delta) return;
        const before = scroller.scrollTop;
        scroller.scrollTop += Math.max(-18, Math.min(18, delta));
        if (scroller.scrollTop !== before) {
          updateDrop(lastPoint.x, lastPoint.y);
          scrollFrame = requestAnimationFrame(autoScroll);
        }
      };

      const onMove = rafThrottle(moveEv => {
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        if (!state.moved && Math.hypot(dx, dy) < 5) return;

        if (!state.moved) {
          state.moved = true;
          itemEl.classList.add('is-dragging');
          ghost = document.createElement('div');
          ghost.className = `gcal-drag-ghost ${colorTokenClass(task)}`;
          ghost.textContent = task.content;
          ghost.style.width = `${Math.min(220, Math.max(120, rect.width))}px`;
          ghost.style.left = '0px';
          ghost.style.top = '0px';
          ghost.style.willChange = 'transform';
          document.body.appendChild(ghost);
        }

        // Compositor-only move: no layout for the ghost on each frame.
        ghost.style.transform = `translate3d(${moveEv.clientX + 10}px, ${moveEv.clientY + 10}px, 0)`;
        lastPoint = { x: moveEv.clientX, y: moveEv.clientY };
        updateDrop(moveEv.clientX, moveEv.clientY);
        if (!scrollFrame) scrollFrame = requestAnimationFrame(autoScroll);
      });

      const cleanupDrag = () => {
        onMove.flush();
        if (scrollFrame) cancelAnimationFrame(scrollFrame);
        scrollFrame = 0;
        setDropTarget(null);
        hidePreview();
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        itemEl.classList.remove('is-dragging');
        ghost?.remove();
        clearDropTargets();
      };

      const onCancel = () => {
        cleanupDrag();
        activeDrag = null;
      };

      const onUp = async () => {
        cleanupDrag();

        if (!state.moved) {
          activeDrag = null;
          // A plain click on the day list ticks the task (its own click handler); chips open the editor.
          if (!itemEl.classList.contains('task-item')) openEventModal({ task });
          return;
        }

        setTimeout(() => {
          activeDrag = null;
        }, 0);

        if (dropResult) {
          const changed =
            dropResult.date !== task.date ||
            (dropResult.all_day !== undefined && dropResult.all_day !== task.all_day) ||
            (dropResult.start_time !== undefined && dropResult.start_time !== task.start_time) ||
            (dropResult.end_time !== undefined && dropResult.end_time !== task.end_time);

          if (changed) {
            selectedDate = dropResult.date;
            try {
              await api(`/api/tasks/${task.id}`, {
                method: 'PATCH',
                body: JSON.stringify(dropResult),
              });
              await loadAndRender();
              notifyTasksChanged();
            } catch {
              renderMainCalendar();
            }
          }
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      return;
    }

    // 3. Click or drag on empty time grid slot to create timed event
    const dayCol = event.target.closest('.gcal-day-col[data-date]');
    if (dayCol) {
      const colRect = dayCol.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const anchorMin = Math.max(0, Math.min(23 * 60 + 45, snapMinutes(((startY - colRect.top) / HOUR_HEIGHT) * 60)));
      let currentMin = anchorMin + 30;
      let dragged = false;
      let preview = null;

      const updatePreview = (sMin, eMin) => {
        if (!preview) {
          preview = document.createElement('div');
          preview.className = 'gcal-create-preview';
          dayCol.appendChild(preview);
        }
        preview.style.top = `${(sMin / 60) * HOUR_HEIGHT}px`;
        preview.style.height = `${Math.max(22, ((eMin - sMin) / 60) * HOUR_HEIGHT)}px`;
        preview.textContent = formatRangeTime(minutesToTime(sMin), minutesToTime(eMin));
      };

      const onMove = rafThrottle(moveEv => {
        if (!dragged && Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY) < 6) return;
        dragged = true;
        const r = dayCol.getBoundingClientRect();
        currentMin = Math.max(0, Math.min(24 * 60 - 1, snapMinutes(((moveEv.clientY - r.top) / HOUR_HEIGHT) * 60)));
        const sMin = Math.min(anchorMin, currentMin);
        const eMin = Math.max(sMin + SNAP_MINS, Math.max(anchorMin, currentMin));
        updatePreview(sMin, eMin);
      });

      const cleanupCreate = () => {
        onMove.flush();
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', cleanupCreate);
        preview?.remove();
      };

      const onUp = () => {
        cleanupCreate();

        let sMin;
        let eMin;
        if (!dragged) {
          sMin = snapMinutes(anchorMin, 30);
          sMin = Math.min(sMin, 23 * 60);
          eMin = Math.min(23 * 60 + 59, sMin + 60);
        } else {
          sMin = Math.min(anchorMin, currentMin);
          eMin = Math.min(23 * 60 + 59, Math.max(sMin + SNAP_MINS, Math.max(anchorMin, currentMin)));
        }
        selectedDate = dayCol.dataset.date;
        openEventModal({
          date: selectedDate,
          all_day: false,
          start_time: minutesToTime(sMin),
          end_time: minutesToTime(eMin),
        });
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', cleanupCreate);
    }
  });

  // Refresh current-time line once a minute when in day/week view
  setInterval(() => {
    const line = grid.querySelector('.gcal-now-line');
    if (line) {
      const now = new Date();
      line.style.top = `${((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_HEIGHT}px`;
    }
  }, 60000);

  // Scroll to work hours when Calendar tab becomes visible
  document.addEventListener('routine:view-changed', event => {
    if (event.detail?.view === 'tasks') {
      // Notes can add or tick tasks while the calendar is hidden.
      loadAndRender();
      const scroller = grid.querySelector('.gcal-time-scroll');
      if (scroller && needsScrollWorkHours) {
        scroller.scrollTop = 7.5 * HOUR_HEIGHT;
        needsScrollWorkHours = false;
      }
    }
  });

  document.addEventListener('routine:drilldown-changed', () => {
    loadAndRender();
  });

  document.addEventListener('routine:open-task-modal', event => {
    const detail = event.detail || {};
    if (detail.task) {
      // The sender's copy is newer: the cache is not refreshed while the Calendar is hidden.
      tasksCache = [...tasksCache.filter(t => t.id !== detail.task.id), detail.task];
    }
    openEventModal(detail);
  });

  document.addEventListener('routine:open-calendar-date', async event => {
    const target = event.detail?.date;
    if (!target) return;
    selectedDate = target;
    anchorDate = parseLocalDate(target);
    miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
    viewMode = 'day';
    localStorage.setItem(accountKey('routine.calView'), viewMode);
    needsScrollWorkHours = true;
    await loadAndRender();
  });

  document.addEventListener('routine:cal-view-changed', event => {
    const nextView = event.detail?.view;
    if (VALID_VIEWS.has(nextView) && nextView !== viewMode) {
      viewMode = nextView;
      needsScrollWorkHours = true;
      loadAndRender();
    }
  });
}
