import { accountKey } from './account-storage.js';
import { api, emit } from './api.js';
import { notify } from './notifications.js';
import { bindQuickPreview, quickAdd } from './quickadd.js';
import { reapplyFolderResize } from './resizable.js';
import { createTaskDialog } from './task-dialog.js';
import { initTaskDrag } from './task-drag.js';
import {
  addDaysToKey, canTick, colorTokenClass, formatRangeTime, formatShortTime, HOUR_HEIGHT, localDateString, minutesToTime,
  parseLocalDate, timeToMinutes,
} from './task-format.js';
import { escapeHtml } from './text.js';

const VALID_VIEWS = new Set(['day', 'week', 'month', 'schedule']);

function startOfWeekDate(d) {
  const copy = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12);
  copy.setDate(copy.getDate() - copy.getDay());
  return copy;
}

function formatHourGutter(hour) {
  if (hour === 0) return '12 AM';
  if (hour < 12) return `${hour} AM`;
  if (hour === 12) return '12 PM';
  return `${hour - 12} PM`;
}

const repeatBadge = task => (task.recurrence ? '<span class="task-badge" title="Repeats">↻</span>' : '');

/** Small "↻", "2/5" and similar markers for what a task is about. */
function taskBadges(task) {
  const subs = task.subtasks || [];
  const done = subs.filter(s => s.done).length;
  const parts = (task.base || task).sessions.length + 1;
  return `${task.pinned ? '<span class="task-badge" title="Planning never moves it">pinned</span>' : ''}${
    parts > 1 ? `<span class="task-badge" title="Session of a split task">${task.session || 1} of ${parts}</span>` : ''}${
    task.deadline && !task.completed ? `<span class="task-badge is-deadline" title="Deadline">due ${escapeHtml(shortDay(task.deadline))}</span>` : ''}${
    repeatBadge(task)}${
    subs.length ? `<span class="task-badge" title="Subtasks done">${done}/${subs.length}</span>` : ''}`;
}

const shortDay = key => parseLocalDate(key).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

function checkButton(task) {
  return canTick(task)
    ? `<button type="button" class="gcal-chip-check" data-toggle-task="${task.id}" aria-label="${task.completed ? 'Mark incomplete' : 'Mark complete'}: ${escapeHtml(task.content)}" aria-pressed="${task.completed}"></button>`
    : `<span class="gcal-kind-mark" aria-hidden="true">${task.kind === 'event' ? '◆' : ''}</span>`;
}

function itemClasses(task) {
  return [colorTokenClass(task), task.completed && 'is-complete', task.kind === 'event' && 'is-event', task.occurrence && 'is-occurrence'].filter(Boolean).join(' ');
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

  const filters = {
    High: true,
    Medium: true,
    Low: true,
    completed: true,
    tasks: true,
    events: true,
    project: '',
  };
  const projectFilter = document.querySelector('#cal-project-filter');

  const notifyTasksChanged = () => emit('tasks-changed');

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
    tasksCache.filter(t => filters[t.priority] !== false && (filters.completed || !t.completed)
      && filters[t.kind === 'event' ? 'events' : 'tasks'] && (!filters.project || t.project_id === Number(filters.project)));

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

    const dayTasks = visibleTasks().filter(t => t.date === selectedDate);
    listEl.innerHTML =
      dayTasks
        .map(task => {
          const timeBadge = !task.all_day && task.start_time
            ? `<span class="task-time">${escapeHtml(formatShortTime(task.start_time))}</span>`
            : '';
          return `
            <li class="task-item ${task.completed ? 'is-complete' : ''}" data-task-id="${task.id}" data-item="${task.item}" title="Drag onto the Day or Week grid to schedule">
              <button type="button" class="task-content" ${canTick(task) ? `data-toggle-task="${task.id}" aria-pressed="${task.completed}"` : `data-edit-task="${task.id}"`}>${timeBadge}${escapeHtml(task.content)}${taskBadges(task)}</button>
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
      <div class="gcal-chip ${itemClasses(task)} ${
        task.all_day || !task.start_time ? 'is-allday' : 'is-timed'
      }" data-task-id="${task.id}" data-item="${task.item}">
        ${checkButton(task)}
        ${compact ? '' : timeText}
        <button type="button" class="gcal-chip-title" data-open-item>${escapeHtml(task.content)}</button>${compact ? '' : taskBadges(task)}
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
              <div class="gcal-event ${itemClasses(task)}"
                   data-task-id="${task.id}"
                   data-item="${task.item}"
                   data-start-min="${start}"
                   data-end-min="${end}"
                   style="top:${top}px;height:${height}px;left:calc(${left}% + 2px);width:calc(${width}% - 4px);">
                <div class="gcal-event-head">
                  ${checkButton(task)}
                  <button type="button" class="gcal-event-title" data-open-item>${escapeHtml(task.content)}</button>${repeatBadge(task)}
                </div>
                <div class="gcal-event-time">${escapeHtml(formatRangeTime(task.start_time, task.end_time || minutesToTime(end)))}${
                  taskBadges({ ...task, recurrence: '' }) /* in a narrow day they would leave no room for the title */}</div>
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
                  <div class="gcal-agenda-row ${itemClasses(task)}" data-task-id="${task.id}" data-item="${task.item}">
                    <span class="gcal-agenda-dot ${colorTokenClass(task)}"></span>
                    <span class="gcal-agenda-time">${escapeHtml(when)}</span>
                    ${checkButton(task)}
                    <button type="button" class="gcal-agenda-title" data-edit-task="${task.id}">${escapeHtml(task.content)}</button>${taskBadges(task)}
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
           <p>Nothing is planned in these 30 days${filters.project ? ' for this project' : ''}.</p>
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
      fetched = await api(`/api/tasks?start=${fetchStart}&end=${fetchEnd}&expand=1`);
    } catch (err) {
      if (seq === loadSeq && !tasksCache.length) {
        grid.innerHTML = `<div class="gcal-schedule-empty"><p>The calendar could not be loaded: ${escapeHtml(err.message)}</p><button type="button" class="keycap" data-action="reload-calendar">Try again</button></div>`;
      }
      return;
    }
    // Ignore responses that arrive after a newer navigation started (prevents stale weeks/months).
    if (seq !== loadSeq) return;
    tasksCache = fetched.map((task, item) => ({ ...task, item })); // one task can stand on several days: `item` tells them apart
    renderMiniCalendar();
    renderMainCalendar();
    renderSidebarTasks();
  };

  /** Make a day the current one, in the main and in the small calendar. */
  const showDay = key => {
    selectedDate = key;
    anchorDate = parseLocalDate(key);
    miniMonth = new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1, 12);
  };

  const openDialog = createTaskDialog({
    eventForm,
    onSaved: async date => {
      if (date) showDay(date);
      await loadAndRender();
      notifyTasksChanged();
    },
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
      showDay(task.date);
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

  const itemOf = el => tasksCache[Number(el.closest('[data-item]')?.dataset.item)];

  /** Give an item another day or time. Of a repeating task only the day that was dragged moves, of a split one only that session. */
  const moveItem = async (task, change) => {
    if (task.session) {
      if (change.all_day) {
        notify({ title: 'A session needs a time', body: 'Drop it onto the Day or Week grid.', sound: false });
        renderMainCalendar();
        return;
      }
      const sessions = task.base.sessions.map((s, i) => (i === task.session - 2
        ? { date: change.date || s.date, start: change.start_time || s.start, end: change.end_time || s.end } : s));
      await changeTask(task.id, { method: 'PATCH', body: JSON.stringify({ sessions }) });
      return;
    }
    if (task.recurrence && !task.completed) {
      try {
        await api(`/api/tasks/${task.id}/occurrence`, { method: 'POST', body: JSON.stringify({ date: task.date, move: change }) });
        await loadAndRender();
        notifyTasksChanged();
        notify({ title: `Only this day of “${task.content}” was moved`, body: 'Open it to change every day.', sound: false });
        return;
      } catch (err) {
        if (task.occurrence) {
          notify({ title: 'Could not save the change', body: err.message, sound: false });
          renderMainCalendar();
          return;
        } // the last day of a series is an ordinary task: it moves below
      }
    }
    await changeTask(task.id, { method: 'PATCH', body: JSON.stringify(change) });
  };
  const isDragEnding = initTaskDrag({
    shell, grid, openDialog,
    getTask: itemOf,
    changeTask: moveItem,
    selectDate: key => { selectedDate = key; },
    redraw: () => renderMainCalendar(),
  });

  // --- Navigation, View Switcher, Filters, Click Actions ---
  shell.addEventListener('click', async event => {
    if (isDragEnding()) return;

    const toggleBtn = event.target.closest('[data-toggle-task]');
    if (toggleBtn) {
      event.stopPropagation();
      const id = toggleBtn.dataset.toggleTask;
      const done = itemOf(toggleBtn)?.completed;
      await changeTask(id, { method: 'PATCH', body: JSON.stringify({ completed: !done }) });
      return;
    }

    const deleteBtnRow = event.target.closest('[data-delete-task]');
    if (deleteBtnRow) {
      const task = itemOf(deleteBtnRow);
      if (task.occurrence) {
        if (window.confirm(`Skip “${task.content}” on this day? Its other days stay.`)) {
          await changeTask(`${task.id}/occurrence`, { method: 'POST', body: JSON.stringify({ date: task.date }) });
        }
      } else if (window.confirm(`Delete “${task.content}”${task.recurrence ? ' and all its later days' : ''}?`)) {
        await changeTask(task.id, { method: 'DELETE' });
      }
      return;
    }

    // A mouse opens a chip when it is let go (task-drag.js); this is for the keyboard, whose clicks have no detail.
    const editBtn = event.target.closest('[data-edit-task]') || (event.detail === 0 && event.target.closest('[data-open-item]'));
    if (editBtn) {
      const task = itemOf(editBtn);
      if (task) openDialog({ task, date: selectedDate });
      return;
    }

    const viewBtn = event.target.closest('[data-cal-view]');
    if (viewBtn) {
      const next = viewBtn.dataset.calView;
      if (VALID_VIEWS.has(next) && next !== viewMode) {
        viewMode = next;
        anchorDate = parseLocalDate(selectedDate);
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
        openDialog({ date: selectedDate, all_day: viewMode === 'month' || viewMode === 'schedule' });
      } else if (action === 'reload-calendar') {
        await loadAndRender();
      } else if (action === 'cal-today') {
        showDay(localDateString());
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
      showDay(miniDay.dataset.miniDate);
      await loadAndRender();
      return;
    }

    const quickAdd = event.target.closest('[data-quick-add]');
    if (quickAdd) {
      selectedDate = quickAdd.dataset.quickAdd;
      openDialog({ date: selectedDate, all_day: true });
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
      showDay(selectDateEl.dataset.selectDate);
      await loadAndRender(); // the day may belong to a month that is not loaded yet
      return;
    }

    const monthCell = event.target.closest('.gcal-month-cell[data-date]');
    if (monthCell && !event.target.closest('[data-task-id]')) {
      selectedDate = monthCell.dataset.date; // a grey day is of another month: the month on screen stays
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
      openDialog({ date: selectedDate, all_day: true });
    }
  });

  shell.addEventListener('change', event => {
    const filterBox = event.target.closest('[data-cal-filter]');
    if (filterBox) filters[filterBox.dataset.calFilter] = filterBox.checked;
    else if (event.target === projectFilter) filters.project = projectFilter.value;
    else return;
    renderMainCalendar();
    renderSidebarTasks();
  });

  const loadProjects = async () => {
    const projects = await api('/api/projects').catch(() => null);
    if (!projects) return;
    projectFilter.innerHTML = `<option value="">All projects</option>${projects.map(p => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join('')}`;
    if (!projects.some(p => p.id === Number(filters.project))) filters.project = '';
    projectFilter.value = filters.project;
  };
  document.addEventListener('routine:projects-changed', loadProjects);
  document.addEventListener('routine:open-project-calendar', async event => {
    filters.project = String(event.detail.id);
    await loadProjects();
    document.querySelector('[data-view="tasks"]').click();
  });
  loadProjects();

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
  document.addEventListener('routine:day-changed', ({ detail }) => {
    if (selectedDate === detail.from) showDay(detail.to); // "today" was selected, so it still is
  });

  document.addEventListener('routine:open-task-modal', event => {
    openDialog({ date: selectedDate, ...event.detail });
  });

  document.addEventListener('routine:open-calendar-date', async event => {
    const target = event.detail?.date;
    if (!target) return;
    showDay(target);
    viewMode = 'day';
    localStorage.setItem(accountKey('routine.calView'), viewMode);
    needsScrollWorkHours = true;
    await loadAndRender();
  });

  document.addEventListener('routine:cal-view-changed', event => {
    const nextView = event.detail?.view;
    if (VALID_VIEWS.has(nextView) && nextView !== viewMode) {
      viewMode = nextView;
      anchorDate = parseLocalDate(selectedDate);
      needsScrollWorkHours = true;
      loadAndRender();
    }
  });
}
