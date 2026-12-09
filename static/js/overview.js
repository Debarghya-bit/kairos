import { accountKey } from './account-storage.js';
import { api } from './api.js';
import { formatTime } from './clock.js';
import { localDateString } from './tasks.js';

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = value == null ? '' : String(value);
  return span.innerHTML;
}

function addDays(isoDate, delta) {
  const d = new Date(`${isoDate}T12:00:00`);
  d.setDate(d.getDate() + delta);
  return localDateString(d);
}

function formatDayLabel(isoDate, today) {
  if (!isoDate) return '';
  if (isoDate === today) return 'Today';
  if (isoDate === addDays(today, 1)) return 'Tomorrow';
  if (isoDate === addDays(today, -1)) return 'Yesterday';
  const d = new Date(`${isoDate}T12:00:00`);
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function formatShortTime(hhmm) {
  if (!hhmm || !hhmm.includes(':')) return '';
  const [h24, m] = hhmm.split(':').map(Number);
  if (Number.isNaN(h24) || Number.isNaN(m)) return '';
  const suffix = h24 >= 12 ? 'p' : 'a';
  const h12 = h24 % 12 || 12;
  return m === 0 ? `${h12}${suffix}` : `${h12}:${String(m).padStart(2, '0')}${suffix}`;
}

function formatTimeRange(task) {
  if (!task || task.all_day || !task.start_time) return 'All day';
  const s = formatShortTime(task.start_time);
  const e = formatShortTime(task.end_time);
  return e ? `${s} – ${e}` : s;
}

function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function colorDotClass(task) {
  if (task.color) return `gcal-color-${task.color}`;
  return `gcal-prio-${(task.priority || 'Medium').toLowerCase()}`;
}

function priorityRank(priority) {
  if (priority === 'High') return 0;
  if (priority === 'Medium') return 1;
  return 2;
}

function readDailyGoal() {
  return Math.max(1, Math.min(15, Number(localStorage.getItem(accountKey('routine.dailyGoal'))) || 3));
}

function readStoredPomo() {
  try {
    const raw = JSON.parse(localStorage.getItem(accountKey('routine.pomo')) || '{}');
    const today = localDateString(new Date());
    return {
      phase: 'focus',
      cycle: 1,
      sessions: raw.sessionsDate === today ? Number(raw.sessions) || 0 : 0,
      running: false,
      remainingMs: (Number(raw.focus) || 25) * 60000,
    };
  } catch {
    return { phase: 'focus', cycle: 1, sessions: 0, running: false, remainingMs: 25 * 60000 };
  }
}

export function initOverview() {
  const root = document.querySelector('#view-home');
  if (!root) return;

  const state = {
    todayFilter: 'all',
    tasks: [],
    stats: null,
    notes: [],
    tags: [],
    pomo: readStoredPomo(),
    music: { playing: false, track: null, status: 'Ready' },
    requestSeq: 0,
  };

  const $ = sel => root.querySelector(sel);

  const pickNextUpTask = today => {
    const todayPending = state.tasks.filter(t => t.date === today && !t.completed);
    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();

    // Prefer upcoming or currently active timed task today
    const timed = todayPending
      .filter(t => !t.all_day && t.start_time)
      .sort((a, b) => a.start_time.localeCompare(b.start_time));

    const activeOrNextTimed = timed.find(t => {
      const [eh, em] = (t.end_time || t.start_time).split(':').map(Number);
      return Number.isNaN(eh) ? true : eh * 60 + em >= nowMins;
    });
    if (activeOrNextTimed) return { task: activeOrNextTimed, kind: 'timed' };
    if (timed[0]) return { task: timed[0], kind: 'today' };

    // Otherwise highest priority pending task today
    if (todayPending.length) {
      const sorted = [...todayPending].sort((a, b) => priorityRank(a.priority) - priorityRank(b.priority));
      return { task: sorted[0], kind: 'today' };
    }

    // Otherwise most recent overdue task
    const overdue = state.tasks
      .filter(t => t.date && t.date < today && !t.completed)
      .sort((a, b) => b.date.localeCompare(a.date) || priorityRank(a.priority) - priorityRank(b.priority));
    if (overdue[0]) return { task: overdue[0], kind: 'overdue' };

    return null;
  };

  const renderKpis = today => {
    const todayTasks = state.tasks.filter(t => t.date === today);
    const todayDone = todayTasks.filter(t => t.completed).length;
    const todayTotal = todayTasks.length;
    const todayPending = todayTotal - todayDone;
    const todayPct = todayTotal ? Math.round((todayDone / todayTotal) * 100) : 0;

    const todayRatioEl = $('#home-today-ratio');
    const todaySubEl = $('#home-today-sub');
    const todayBarEl = $('#home-today-bar');
    if (todayRatioEl) todayRatioEl.textContent = `${todayDone} / ${todayTotal}`;
    if (todaySubEl) {
      todaySubEl.textContent = todayTotal
        ? `${todayPending} left · ${todayPct}% done`
        : 'No tasks scheduled today';
    }
    if (todayBarEl) {
      todayBarEl.style.transform = `scaleX(${Math.max(0, Math.min(1, todayPct / 100))})`;
    }

    const highPendingToday = todayTasks.filter(t => !t.completed && t.priority === 'High').length;
    const highOverdue = state.tasks.filter(
      t => t.date && t.date < today && !t.completed && t.priority === 'High'
    ).length;
    const highTotal = highPendingToday + highOverdue;
    const highEl = $('#home-high-pending');
    const highSubEl = $('#home-high-sub');
    if (highEl) {
      highEl.textContent = String(highTotal);
      highEl.classList.toggle('is-alert', highTotal > 0);
    }
    if (highSubEl) {
      if (highTotal === 0) highSubEl.textContent = 'All high-priority clear';
      else if (highOverdue > 0) highSubEl.textContent = `${highPendingToday} today · ${highOverdue} overdue`;
      else highSubEl.textContent = 'Due today';
    }

    const cards = state.stats?.cards || { total: 0, completed: 0, pending: 0, efficiency: 0 };
    const summary = state.stats?.summary || { streak: 0, best_streak: 0, scheduled_hours: 0 };
    const homeCompleted = $('#home-completed');
    const homeTotal = $('#home-total');
    const weekEff = $('#home-week-eff');
    const streakEl = $('#home-streak');
    const focusSubEl = $('#home-focus-sub');

    if (homeCompleted) homeCompleted.textContent = String(cards.completed);
    if (homeTotal) homeTotal.textContent = String(cards.total);
    if (weekEff) weekEff.textContent = `${cards.efficiency}% efficiency · ${cards.pending} pending`;
    if (streakEl) streakEl.textContent = `${summary.streak}d`;
    if (focusSubEl) focusSubEl.textContent = `${summary.scheduled_hours}h scheduled · Best ${summary.best_streak}d`;
  };

  const renderHero = today => {
    const next = pickNextUpTask(today);
    const badgeEl = $('#home-next-badge');
    const titleEl = $('#home-next-title');
    const metaEl = $('#home-next-meta');
    const actionsEl = $('#home-next-actions');
    if (!badgeEl || !titleEl || !metaEl || !actionsEl) return;

    if (!next) {
      const todayCount = state.tasks.filter(t => t.date === today).length;
      badgeEl.textContent = todayCount ? 'ALL CLEAR' : 'READY';
      badgeEl.className = 'overview-badge is-success';
      titleEl.textContent = todayCount
        ? 'Everything on today’s list is complete.'
        : 'Make one task easier to start.';
      metaEl.textContent = todayCount
        ? 'Review tomorrow’s plan or capture reflections in your daily note.'
        : 'Add a task on the right, open your calendar, or jot down today’s daily note.';
      actionsEl.innerHTML = `
        <button type="button" class="keycap primary" data-view="tasks">Open calendar</button>
        <button type="button" class="keycap" data-home-action="daily-note">Daily note</button>
        <button type="button" class="keycap" data-view="notes">Open notes</button>
      `;
      return;
    }

    const { task, kind } = next;
    const isOverdue = kind === 'overdue';
    badgeEl.textContent = isOverdue
      ? `OVERDUE · ${formatDayLabel(task.date, today).toUpperCase()}`
      : `${task.priority.toUpperCase()} · ${formatTimeRange(task).toUpperCase()}`;
    badgeEl.className = `overview-badge ${isOverdue || task.priority === 'High' ? 'is-danger' : 'is-accent'}`;
    titleEl.textContent = task.content;

    const parts = [];
    if (!task.all_day && task.start_time) parts.push(formatTimeRange(task));
    else parts.push(formatDayLabel(task.date, today));
    parts.push(`${task.priority} priority`);
    if (task.description) parts.push(task.description.trim().slice(0, 90));
    metaEl.textContent = parts.join(' · ');

    actionsEl.innerHTML = `
      <button type="button" class="keycap primary" data-home-toggle="${task.id}">Mark done</button>
      <button type="button" class="keycap" data-home-edit="${task.id}">Edit</button>
      <button type="button" class="keycap" data-home-action="open-pomo">Focus timer</button>
      <button type="button" class="keycap" data-view="tasks">Calendar</button>
    `;
  };

  const renderTaskRow = (task, today, { showDate = false, allowReschedule = false } = {}) => {
    const timeLabel = formatTimeRange(task);
    const metaLabel = showDate ? `${formatDayLabel(task.date, today)} · ${timeLabel}` : timeLabel;
    const prioClass = (task.priority || 'Medium').toLowerCase();
    return `
      <li class="overview-task-row ${task.completed ? 'is-complete' : ''}">
        <button
          type="button"
          class="overview-check"
          data-home-toggle="${task.id}"
          aria-label="${task.completed ? 'Mark incomplete' : 'Mark complete'}"
          aria-pressed="${task.completed ? 'true' : 'false'}"
        ></button>
        <span class="overview-color-dot ${colorDotClass(task)}" aria-hidden="true"></span>
        <button type="button" class="overview-task-btn" data-home-edit="${task.id}">
          <span class="overview-task-title">${escapeHtml(task.content)}</span>
          <span class="overview-task-meta">${escapeHtml(metaLabel)}</span>
        </button>
        <span class="overview-prio-tag is-${prioClass}">${escapeHtml(task.priority)}</span>
        ${
          allowReschedule
            ? `<button type="button" class="keycap mini-keycap overview-move-btn" data-home-reschedule="${task.id}" title="Move to today">Today</button>`
            : ''
        }
      </li>
    `;
  };

  const renderTodayTasks = today => {
    const listEl = $('#home-today-list');
    const countEl = $('#home-today-count');
    if (!listEl) return;

    const allToday = state.tasks.filter(t => t.date === today);
    const filtered = allToday.filter(t => {
      if (state.todayFilter === 'pending') return !t.completed;
      if (state.todayFilter === 'done') return t.completed;
      return true;
    });

    if (countEl) {
      countEl.textContent = `${allToday.filter(t => !t.completed).length} pending`;
    }

    root.querySelectorAll('[data-home-filter]').forEach(btn => {
      const active = btn.dataset.homeFilter === state.todayFilter;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    if (!filtered.length) {
      const emptyMsg =
        allToday.length === 0
          ? 'No tasks scheduled for today yet. Add one above or open Calendar.'
          : state.todayFilter === 'pending'
          ? 'No pending tasks left for today.'
          : 'No completed tasks yet today.';
      listEl.innerHTML = `<li class="overview-empty">${emptyMsg}</li>`;
      return;
    }

    listEl.innerHTML = filtered.map(t => renderTaskRow(t, today)).join('');
  };

  const renderRadar = today => {
    const badgeEl = $('#home-radar-badge');
    const overdueWrap = $('#home-overdue-wrap');
    const overdueList = $('#home-overdue-list');
    const upcomingList = $('#home-upcoming-list');
    if (!overdueWrap || !overdueList || !upcomingList) return;

    const overdue = state.tasks
      .filter(t => t.date && t.date < today && !t.completed)
      .sort((a, b) => a.date.localeCompare(b.date) || priorityRank(a.priority) - priorityRank(b.priority));

    const upcoming = state.tasks
      .filter(t => t.date && t.date > today && !t.completed)
      .sort((a, b) => a.date.localeCompare(b.date) || priorityRank(a.priority) - priorityRank(b.priority))
      .slice(0, 8);

    if (badgeEl) {
      badgeEl.textContent = `${overdue.length} overdue · ${upcoming.length} upcoming`;
      badgeEl.classList.toggle('is-alert', overdue.length > 0);
    }

    overdueWrap.hidden = overdue.length === 0;
    overdueList.innerHTML = overdue
      .slice(0, 6)
      .map(t => renderTaskRow(t, today, { showDate: true, allowReschedule: true }))
      .join('');

    if (!upcoming.length) {
      upcomingList.innerHTML = '<li class="overview-empty">Nothing pending in the next 7 days.</li>';
      return;
    }

    upcomingList.innerHTML = upcoming.map(t => renderTaskRow(t, today, { showDate: true })).join('');
  };

  const renderMomentum = today => {
    const goal = readDailyGoal();
    const todayDone = state.tasks.filter(t => t.date === today && t.completed).length;
    const ratio = Math.max(0, Math.min(1, todayDone / goal));
    const circumference = 2 * Math.PI * 34;

    const ringEl = $('#home-goal-ring');
    const countEl = $('#home-goal-count');
    const labelEl = $('#home-goal-label');
    if (ringEl) {
      ringEl.style.strokeDasharray = String(circumference);
      ringEl.style.strokeDashoffset = String(circumference * (1 - ratio));
    }
    if (countEl) countEl.textContent = `${todayDone}/${goal}`;
    if (labelEl) {
      labelEl.textContent =
        todayDone >= goal
          ? `Daily goal reached (${todayDone} done)`
          : `${goal - todayDone} more to hit daily target`;
    }

    const barsEl = $('#home-mini-bars');
    if (barsEl && state.stats?.chart) {
      const { dates = [], labels = [], completed = [], pending = [] } = state.stats.chart;
      const maxDayTotal = Math.max(1, ...dates.map((_, i) => (completed[i] || 0) + (pending[i] || 0)));
      barsEl.innerHTML = dates
        .map((d, i) => {
          const done = completed[i] || 0;
          const todo = pending[i] || 0;
          const total = done + todo;
          const heightPct = total ? Math.max(18, Math.round((total / maxDayTotal) * 100)) : 10;
          const donePct = total ? Math.round((done / total) * 100) : 0;
          const isToday = d === today;
          return `
            <button
              type="button"
              class="overview-spark-col ${isToday ? 'is-today' : ''}"
              data-home-cal-date="${escapeHtml(d)}"
              title="${escapeHtml(labels[i] || d)}: ${done}/${total} done"
            >
              <span class="overview-spark-track">
                <span class="overview-spark-total" style="height:${heightPct}%">
                  <span class="overview-spark-done" style="height:${donePct}%"></span>
                </span>
              </span>
              <span class="overview-spark-day">${escapeHtml((labels[i] || '').split(' ')[1] || d.slice(-2))}</span>
            </button>
          `;
        })
        .join('');
    }

    const prioEl = $('#home-prio-bars');
    if (prioEl && state.stats?.priorities) {
      prioEl.innerHTML = ['High', 'Medium', 'Low']
        .map(p => {
          const item = state.stats.priorities[p] || { total: 0, completed: 0, pending: 0 };
          const pct = item.total ? Math.round((item.completed / item.total) * 100) : 0;
          return `
            <div class="overview-prio-row">
              <span class="prio-dot prio-${p.toLowerCase()}"></span>
              <span class="overview-prio-name">${p}</span>
              <div class="overview-prio-track" aria-hidden="true">
                <div class="overview-prio-fill is-${p.toLowerCase()}" style="width:${pct}%"></div>
              </div>
              <span class="overview-prio-num">${item.completed}/${item.total}</span>
            </div>
          `;
        })
        .join('');
    }
  };

  const renderNotes = () => {
    const countEl = $('#home-notes-count');
    const listEl = $('#home-notes-list');
    const tagsEl = $('#home-tags-list');
    if (!listEl) return;

    if (countEl) {
      countEl.textContent = `${state.notes.length} note${state.notes.length === 1 ? '' : 's'}`;
    }

    const sorted = [...state.notes].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
    });
    const topNotes = sorted.slice(0, 5);

    if (!topNotes.length) {
      listEl.innerHTML = '<li class="overview-empty">No notes yet. Create one or open today’s daily note.</li>';
    } else {
      listEl.innerHTML = topNotes
        .map(note => {
          const tags = (note.tags || [])
            .slice(0, 2)
            .map(t => `<span class="overview-tag-pill">#${escapeHtml(t)}</span>`)
            .join('');
          return `
            <li class="overview-note-row">
              <button type="button" class="overview-note-btn" data-home-open-note="${note.id}">
                <span class="overview-note-title-wrap">
                  ${note.pinned ? '<span class="overview-pin" title="Pinned">PIN</span>' : ''}
                  <span class="overview-note-title">${escapeHtml(note.title || 'Untitled note')}</span>
                </span>
                <span class="overview-note-meta">
                  ${tags}
                  <span class="overview-note-time">${escapeHtml(formatRelativeTime(note.updated_at))}</span>
                </span>
              </button>
            </li>
          `;
        })
        .join('');
    }

    if (tagsEl) {
      const topTags = state.tags.slice(0, 6);
      tagsEl.hidden = topTags.length === 0;
      tagsEl.innerHTML = topTags
        .map(t => `<button type="button" class="overview-tag-chip" data-view="notes">#${escapeHtml(t.name)} (${t.count})</button>`)
        .join('');
    }
  };

  const renderTools = () => {
    const pomoPhaseEl = $('#home-pomo-status');
    const pomoTimeEl = $('#home-pomo-time');
    const pomoSessionsEl = $('#home-pomo-sessions');
    const phaseName =
      state.pomo.phase === 'short'
        ? 'Short break'
        : state.pomo.phase === 'long'
        ? 'Long break'
        : 'Focus';
    if (pomoPhaseEl) {
      pomoPhaseEl.textContent = `${phaseName} · Cycle ${state.pomo.cycle}/4${state.pomo.running ? ' (running)' : ''}`;
    }
    if (pomoTimeEl) pomoTimeEl.textContent = formatTime(state.pomo.remainingMs, false);
    if (pomoSessionsEl) pomoSessionsEl.textContent = `${state.pomo.sessions} completed today`;

    const musicTitleEl = $('#home-music-title');
    const musicArtistEl = $('#home-music-artist');
    if (musicTitleEl && musicArtistEl) {
      if (state.music.track) {
        musicTitleEl.textContent = state.music.track.title || 'Selected track';
        musicArtistEl.textContent = `${state.music.playing ? 'Playing' : 'Paused'} · ${state.music.track.artist || ''}`;
      } else {
        musicTitleEl.textContent = 'No track playing';
        musicArtistEl.textContent = 'Search YouTube Music';
      }
    }
  };

  const renderAll = today => {
    renderKpis(today);
    renderHero(today);
    renderTodayTasks(today);
    renderRadar(today);
    renderMomentum(today);
    renderNotes();
    renderTools();
  };

  // The overview refetches 4 endpoints; skip that while it's off-screen.
  // Switching back to Home (routine:view-changed) always triggers a fresh load.
  const isVisible = () => root.classList.contains('is-active');

  const refresh = async () => {
    if (!isVisible()) return;
    const seq = ++state.requestSeq;
    const today = localDateString(new Date());
    const start = addDays(today, -30);
    const end = addDays(today, 7);

    const [tasksRes, statsRes, notesRes, tagsRes] = await Promise.allSettled([
      api(`/api/tasks?start=${start}&end=${end}`),
      api(`/api/stats?date=${today}&range=7`),
      api('/api/notes?sort=modified'),
      api('/api/tags'),
    ]);

    if (seq !== state.requestSeq) return;

    if (tasksRes.status === 'fulfilled' && Array.isArray(tasksRes.value)) {
      state.tasks = tasksRes.value;
    }
    if (statsRes.status === 'fulfilled' && statsRes.value) {
      state.stats = statsRes.value;
    }
    if (notesRes.status === 'fulfilled' && Array.isArray(notesRes.value)) {
      state.notes = notesRes.value;
    }
    if (tagsRes.status === 'fulfilled' && Array.isArray(tagsRes.value)) {
      state.tags = tagsRes.value;
    }

    renderAll(today);
  };

  let selfDispatching = false;
  const emitTaskSync = () => {
    selfDispatching = true;
    try {
      document.dispatchEvent(new CustomEvent('routine:drilldown-changed'));
      document.dispatchEvent(new CustomEvent('routine:tasks-changed'));
    } finally {
      selfDispatching = false;
    }
  };

  const quickForm = $('#home-task-form');
  quickForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const input = $('#home-task-input');
    const priorityEl = $('#home-task-priority');
    const content = input?.value.trim();
    if (!content) return;
    const priority = priorityEl?.value || 'Medium';
    const today = localDateString(new Date());
    try {
      await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({ content, priority, date: today, all_day: true }),
      });
      if (input) input.value = '';
      if (priorityEl) priorityEl.value = 'Medium';
      await refresh();
      emitTaskSync();
    } catch {
      // Ignore transient network errors
    }
  });

  root.addEventListener('click', async event => {
    const filterBtn = event.target.closest('[data-home-filter]');
    if (filterBtn) {
      state.todayFilter = filterBtn.dataset.homeFilter;
      renderTodayTasks(localDateString(new Date()));
      return;
    }

    const toggleBtn = event.target.closest('[data-home-toggle]');
    if (toggleBtn) {
      const id = Number(toggleBtn.dataset.homeToggle);
      const task = state.tasks.find(t => t.id === id);
      if (!task) return;
      try {
        await api(`/api/tasks/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ completed: !task.completed }),
        });
        await refresh();
        emitTaskSync();
      } catch {
        // Ignore transient network errors
      }
      return;
    }

    const rescheduleBtn = event.target.closest('[data-home-reschedule]');
    if (rescheduleBtn) {
      const id = Number(rescheduleBtn.dataset.homeReschedule);
      const today = localDateString(new Date());
      try {
        await api(`/api/tasks/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({ date: today }),
        });
        await refresh();
        emitTaskSync();
      } catch {
        // Ignore transient network errors
      }
      return;
    }

    const editBtn = event.target.closest('[data-home-edit]');
    if (editBtn) {
      const id = Number(editBtn.dataset.homeEdit);
      const task = state.tasks.find(t => t.id === id);
      if (task) {
        document.dispatchEvent(new CustomEvent('routine:open-task-modal', { detail: { task } }));
      }
      return;
    }

    const calDateBtn = event.target.closest('[data-home-cal-date]');
    if (calDateBtn) {
      document.dispatchEvent(
        new CustomEvent('routine:open-calendar-date', { detail: { date: calDateBtn.dataset.homeCalDate } })
      );
      return;
    }

    const noteBtn = event.target.closest('[data-home-open-note]');
    if (noteBtn) {
      const id = Number(noteBtn.dataset.homeOpenNote);
      document.dispatchEvent(new CustomEvent('routine:open-note', { detail: { id } }));
      return;
    }

    const actionBtn = event.target.closest('[data-home-action]');
    if (actionBtn) {
      const action = actionBtn.dataset.homeAction;
      if (action === 'daily-note') {
        document.dispatchEvent(new CustomEvent('routine:open-daily-note'));
      } else if (action === 'new-note') {
        document.dispatchEvent(new CustomEvent('routine:create-note'));
      } else if (action === 'open-pomo') {
        document.dispatchEvent(new CustomEvent('routine:open-pomo'));
      }
    }
  });

  document.addEventListener('routine:tasks-changed', () => {
    if (!selfDispatching) refresh();
  });
  document.addEventListener('routine:drilldown-changed', () => {
    if (!selfDispatching) refresh();
  });
  document.addEventListener('routine:notes-changed', () => refresh());
  document.addEventListener('routine:pomo-updated', event => {
    if (event.detail) {
      state.pomo = event.detail;
      renderTools();
    }
  });
  document.addEventListener('routine:music-updated', event => {
    if (event.detail) {
      state.music = event.detail;
      renderTools();
    }
  });
  document.addEventListener('routine:view-changed', event => {
    if (event.detail?.view === 'home') refresh();
  });

  refresh();
  return { refresh };
}
