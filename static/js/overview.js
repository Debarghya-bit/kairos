import { accountKey } from './account-storage.js';
import { api, emit, tasksChanged } from './api.js';
import { formatTime } from './clock.js';
import { notify } from './notifications.js';
import { clientNow } from './planner.js';
import { progressBar } from './projects.js';
import { bindQuickPreview, quickAdd } from './quickadd.js';
import {
  addDaysToKey, canTick, colorTokenClass, formatDuration, formatRangeTime, localDateString, minutesToTime, timeToMinutes,
} from './task-format.js';
import { escapeHtml, formatRelativeTime } from './text.js';

function formatDayLabel(isoDate, today) {
  if (!isoDate) return '';
  if (isoDate === today) return 'Today';
  if (isoDate === addDaysToKey(today, 1)) return 'Tomorrow';
  if (isoDate === addDaysToKey(today, -1)) return 'Yesterday';
  const d = new Date(`${isoDate}T12:00:00`);
  return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
}

function formatTimeRange(task) {
  if (!task || task.all_day || !task.start_time) return 'All day';
  return formatRangeTime(task.start_time, task.end_time);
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

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const isTimed = item => !item.all_day && Boolean(item.start_time);

export function initOverview() {
  const root = document.querySelector('#view-home');
  if (!root) return;

  const state = {
    todayFilter: 'all',
    data: null, // the last answer of /api/dashboard
    tasks: [], // its late tasks and the items of the next 7 days
    items: [], // everything on the page that opens in the task window, by data-home-edit
    stats: null,
    pomo: readStoredPomo(),
    requestSeq: 0,
  };

  const $ = sel => root.querySelector(sel);

  const pickNextUpTask = today => {
    const nowTime = clientNow().slice(11);
    const todayPending = state.tasks.filter(t => t.date === today && !t.completed && !(t.kind === 'event' && isTimed(t) && t.end_time <= nowTime));

    // Prefer upcoming or currently active timed task today
    const timed = todayPending
      .filter(t => !t.all_day && t.start_time)
      .sort((a, b) => a.start_time.localeCompare(b.start_time));

    const activeOrNextTimed = timed.find(t => (t.end_time || t.start_time) >= nowTime);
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

  /** Tasks of a day, each once: a split task can have several sessions on it. Events are not tasks to do. */
  const workOn = day => [...new Map(state.tasks.filter(t => t.date === day && t.kind === 'task').map(t => [t.id, t])).values()];

  /** One line that says how the day stands. */
  const renderGreeting = today => {
    const hour = new Date().getHours();
    const { data } = state;
    const work = workOn(today);
    const late = state.tasks.filter(t => t.date < today).length;
    const nowTime = clientNow().slice(11);
    const events = state.tasks.filter(t => t.date === today && t.kind === 'event' && !(isTimed(t) && t.end_time <= nowTime)).length;
    const facts = [
      work.length ? `${work.filter(t => t.completed).length} of ${plural(work.length, 'task')} done` : 'no tasks planned today',
      late && `${late} overdue`,
      events && `${plural(events, 'event')} to come`,
      data.focus.today && `${formatDuration(data.focus.today)} of focus`,
      data.habits.length && `${data.habits.filter(h => h.done).length} of ${plural(data.habits.length, 'habit')} kept`,
    ].filter(Boolean).join(', ');
    const hello = hour < 5 ? 'Still up' : hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    document.querySelector('#home-greeting').textContent = `${hello}. ${facts.charAt(0).toUpperCase()}${facts.slice(1)}.`;
  };

  const renderKpis = today => {
    const todayTasks = workOn(today);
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
      if (highTotal === 0) highSubEl.textContent = 'None open';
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
    if (weekEff) weekEff.textContent = `${cards.efficiency}% done · ${cards.pending} pending`;
    if (streakEl) streakEl.textContent = `${summary.streak} day${summary.streak === 1 ? '' : 's'}`;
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
      const todayCount = workOn(today).length;
      badgeEl.textContent = 'Done';
      badgeEl.className = 'overview-badge is-success';
      badgeEl.hidden = !todayCount;
      titleEl.textContent = todayCount ? 'Today’s list is done' : 'Nothing planned for today';
      metaEl.textContent = todayCount
        ? 'Plan tomorrow, or write a few lines in your daily note.'
        : 'Add a task below or open the calendar.';
      actionsEl.innerHTML = `
        <button type="button" class="keycap primary" data-view="tasks">Open calendar</button>
        <button type="button" class="keycap" data-home-action="daily-note">Daily note</button>
        <button type="button" class="keycap" data-view="notes">Open notes</button>
      `;
      return;
    }

    const { task, kind } = next;
    const isOverdue = kind === 'overdue';
    badgeEl.hidden = false;
    badgeEl.textContent = isOverdue ? 'Overdue' : task.kind === 'event' ? 'Event' : `${task.priority} priority`;
    badgeEl.className = `overview-badge ${isOverdue || task.priority === 'High' ? 'is-danger' : 'is-accent'}`;
    titleEl.textContent = task.content;

    const parts = [];
    if (!task.all_day && task.start_time) parts.push(formatTimeRange(task));
    else parts.push(formatDayLabel(task.date, today));
    if (task.description) parts.push(task.description.trim().slice(0, 90));
    metaEl.textContent = parts.join(' · ');

    actionsEl.innerHTML = `
      ${canTick(task) ? `<button type="button" class="keycap primary" data-home-toggle="${task.id}">Mark done</button>` : ''}
      <button type="button" class="keycap" data-home-edit="${task.item}">Edit</button>
      ${task.kind === 'event' ? '' : `<button type="button" class="keycap" data-home-action="open-pomo" data-task="${task.id}">Focus timer</button>`}
      <button type="button" class="keycap" data-view="tasks">Calendar</button>
    `;
  };

  const renderTaskRow = (task, today, { showDate = false, allowReschedule = false, why = '', now = false } = {}) => {
    const timeLabel = formatTimeRange(task);
    const metaLabel = why || (showDate ? `${formatDayLabel(task.date, today)} · ${timeLabel}` : timeLabel);
    return `
      <li class="overview-task-row ${task.completed ? 'is-complete' : ''} ${now ? 'is-now' : ''}">
        ${canTick(task) ? `<button
          type="button"
          class="overview-check"
          data-home-toggle="${task.id}"
          aria-label="${task.completed ? 'Mark incomplete' : 'Mark complete'}: ${escapeHtml(task.content)}"
          aria-pressed="${task.completed ? 'true' : 'false'}"
        ></button>` : `<span class="gcal-kind-mark" aria-hidden="true">${task.kind === 'event' ? '◆' : ''}</span>`}
        <span class="overview-color-dot ${colorTokenClass(task)}" aria-hidden="true"></span>
        <button type="button" class="overview-task-btn" data-home-edit="${task.item}">
          <span class="overview-task-title">${escapeHtml(task.content)}</span>
          <span class="overview-task-meta">${escapeHtml(metaLabel)}${now ? ' · now' : ''}</span>
        </button>
        ${task.kind === 'event' ? '<span class="overview-prio-tag">Event</span>' : `<span class="overview-prio-tag is-${task.priority.toLowerCase()}">${escapeHtml(task.priority)}</span>`}
        ${
          allowReschedule
            ? `<button type="button" class="keycap mini-keycap overview-move-btn" data-home-reschedule="${task.id}" title="Move to today">Today</button>`
            : ''
        }
      </li>
    `;
  };

  const renderHabitRow = habit => `
    <li class="overview-task-row ${habit.done ? 'is-complete' : ''}">
      <button type="button" class="overview-check" data-home-habit="${habit.id}" aria-pressed="${habit.done}" aria-label="${habit.done ? 'Not done' : 'Done'}: ${escapeHtml(habit.name)}"></button>
      <span class="overview-task-btn"><span class="overview-task-title">${escapeHtml(habit.name)}</span>
        <span class="overview-task-meta">${[habit.at_time && formatRangeTime(habit.at_time), habit.minutes && formatDuration(habit.minutes)].filter(Boolean).join(' · ') || 'Any time'}</span></span>
      <span class="overview-prio-tag">Habit</span>
    </li>`;

  /** The day in order: events, tasks, habits with a time and the free gaps between them, then what has no time. */
  const renderToday = today => {
    const listEl = $('#home-today-list');
    const countEl = $('#home-today-count');
    if (!listEl) return;

    const all = state.tasks.filter(t => t.date === today);
    const shown = done => state.todayFilter === 'all' || (state.todayFilter === 'done') === done;
    const nowTime = clientNow().slice(11);
    if (countEl) countEl.textContent = `${workOn(today).filter(t => !t.completed).length} pending`;

    root.querySelectorAll('[data-home-filter]').forEach(btn => {
      const active = btn.dataset.homeFilter === state.todayFilter;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });

    const items = all.filter(t => (t.kind === 'event' ? state.todayFilter !== 'done' : shown(t.completed)));
    const rows = [
      ...items.filter(isTimed).map(t => [t.start_time, renderTaskRow(t, today, { now: !t.completed && t.start_time <= nowTime && t.end_time > nowTime })]),
      ...state.data.habits.filter(h => h.at_time && shown(h.done)).map(h => [h.at_time, renderHabitRow(h)]),
    ];
    if (state.todayFilter !== 'done' && all.some(isTimed)) {
      for (const gap of state.data.free) {
        rows.push([gap.start, `<li class="overview-free"><span>${escapeHtml(formatRangeTime(gap.start, gap.end))} free · ${formatDuration(timeToMinutes(gap.end) - timeToMinutes(gap.start))}</span>
          <button type="button" class="text-button" data-home-free="${gap.start}" data-end="${gap.end}" aria-label="Add a task at ${gap.start}">Add</button></li>`]);
      }
    }
    rows.sort((a, b) => a[0].localeCompare(b[0]));
    const untimed = items.filter(t => !isTimed(t));
    if (untimed.length && rows.length) rows.push(['', '<li class="overview-sublabel">Any time</li>']);
    rows.push(...untimed.map(t => ['', renderTaskRow(t, today)]));

    listEl.innerHTML = rows.map(([, html]) => html).join('') || `<li class="overview-empty">${
      !all.length ? 'Nothing is planned for today yet. Add a task above or open the calendar.'
        : state.todayFilter === 'pending' ? 'No pending tasks left for today.' : 'No completed tasks yet today.'}</li>`;
  };

  const renderAttention = today => {
    const { attention, conflicts, plan } = state.data;
    const action = (text, label) => `<li class="overview-notice"><span>${escapeHtml(text)}</span><button type="button" class="keycap mini-keycap" data-action="open-planner">${label}</button></li>`;
    const rows = [
      ...plan.problems.map(text => `<li class="overview-notice"><span>${escapeHtml(text)}</span><button type="button" class="keycap mini-keycap" data-view="settings">Settings</button></li>`),
      ...(plan.slipped ? [action(`${plural(plan.slipped, 'planned time')} slipped or can't work any more.`, 'Review plan')] : []),
      ...(plan.unscheduled && plan.mode !== 'manual' ? [action(`${plural(plan.unscheduled, 'task')} with a day but no time yet.`, 'Find times')] : []),
      ...conflicts.map(c => `<li class="overview-notice"><span>${escapeHtml(c.text)}</span>${c.date ? `<button type="button" class="keycap mini-keycap" data-home-cal-date="${c.date}">Show</button>` : ''}</li>`),
      ...attention.map(t => renderTaskRow(t, today, { why: t.why })),
    ];
    $('#home-attention-list').innerHTML = rows.join('') || '<li class="overview-empty">No deadline is close, and nothing overlaps.</li>';
  };

  const renderHabits = () => {
    const { habits } = state.data;
    $('#home-habits-count').textContent = habits.length ? `${habits.filter(h => h.done).length} of ${habits.length} done` : '';
    $('#home-habits-list').innerHTML = habits.map(renderHabitRow).join('') || '<li class="overview-empty">No habits yet. Add one on the Habits page.</li>';
  };

  const renderProjects = today => {
    const { projects, milestones } = state.data;
    $('#home-projects-list').innerHTML = projects.map(p => `
      <li class="overview-project"><button type="button" class="overview-task-btn" data-home-project="${p.id}">
        <span class="overview-task-title">${escapeHtml(p.title)}</span>
        <span class="overview-task-meta">${p.tasks_done} of ${plural(p.tasks, 'task')}${p.deadline ? ` · due ${escapeHtml(formatDayLabel(p.deadline, today))}` : ''}</span></button>
        ${progressBar(p)}</li>`).join('') || '<li class="overview-empty">No active projects.</li>';
    $('#home-milestones-wrap').hidden = !milestones.length;
    $('#home-milestones-list').innerHTML = milestones.map(m => `
      <li class="overview-notice"><span>${escapeHtml(m.title)} <small>${escapeHtml(m.project)}</small></span>
        <span class="${m.due_date < today ? 'is-late' : ''}">${escapeHtml(formatDayLabel(m.due_date, today))}</span></li>`).join('');
  };

  const renderInsights = () => {
    $('#home-insights-list').innerHTML = state.data.insights.map(i => `<li><p>${escapeHtml(i.text)}</p><small>${escapeHtml(i.basis)}</small></li>`).join('')
      || '<li class="overview-empty">Not enough recorded yet. Insights appear after a few weeks of tasks, habits and focus sessions.</li>';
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
      .sort((a, b) => a.date.localeCompare(b.date) || priorityRank(a.priority) - priorityRank(b.priority));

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

    upcomingList.innerHTML = upcoming.slice(0, 8).map(t => renderTaskRow(t, today, { showDate: true })).join('');
  };

  const renderMomentum = today => {
    const goal = readDailyGoal();
    const todayDone = workOn(today).filter(t => t.completed).length;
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
          : `${goal - todayDone} more to reach your goal`;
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
      countEl.textContent = plural(state.data.notes.count, 'note');
    }

    const topNotes = state.data.notes.recent;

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
                  ${note.pinned ? '<span class="overview-pin" >Pinned</span>' : ''}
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
      const topTags = state.data.notes.tags;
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
    if (pomoSessionsEl) pomoSessionsEl.textContent = state.pomo.subject ? `On: ${state.pomo.subject}` : `${state.data?.focus.completed ?? state.pomo.sessions} completed today`;
  };

  const renderFocus = today => {
    const { focus } = state.data;
    $('#home-focus-today').textContent = `${formatDuration(focus.today)} today`;
    const most = Math.max(1, ...focus.days.map(d => d.minutes));
    const sum = days => days.reduce((total, d) => total + d.minutes, 0);
    const [before, week] = [sum(focus.days.slice(0, 7)), sum(focus.days.slice(7))];
    const trend = $('#home-focus-days');
    trend.hidden = !before && !week;
    trend.innerHTML = focus.days.map(d => `<i class="${d.date === today ? 'is-today' : ''}" style="height:${d.minutes ? Math.max(8, (d.minutes / most) * 100) : 3}%" title="${escapeHtml(formatDayLabel(d.date, today))}: ${formatDuration(d.minutes)}"></i>`).join('');
    trend.setAttribute('aria-label', `Focus minutes of the last 14 days: ${focus.days.map(d => d.minutes).join(', ')}`);
    $('#home-focus-week').textContent = before || week ? `Last 7 days ${formatDuration(week)}, the 7 before ${formatDuration(before)}` : 'No focus time in the last 14 days';
    $('#home-focus-sessions').innerHTML = focus.sessions.map(x => `<li><span>${escapeHtml(x.task || x.project || 'Focus')}</span>
      <small>${x.minutes} of ${x.planned} min${x.status === 'interrupted' ? ' · interrupted' : ''}</small></li>`).join('');
  };

  const renderAll = today => {
    // Drawing again must not take the keyboard away from the button that was just used.
    const active = root.contains(document.activeElement) ? document.activeElement : null;
    const key = active && ['homeToggle', 'homeHabit', 'homeEdit'].find(name => active.dataset[name] !== undefined);
    const panel = active?.closest('[data-resize-tab]');
    const again = key && `[data-${key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}="${active.dataset[key]}"]`;
    renderGreeting(today);
    renderKpis(today);
    renderHero(today);
    renderToday(today);
    renderAttention(today);
    renderHabits();
    renderProjects(today);
    renderInsights();
    renderRadar(today);
    renderMomentum(today);
    renderNotes();
    renderTools();
    renderFocus(today);
    if (again) panel.querySelector(again)?.focus();
  };

  // Reading the home page costs two requests; skip that while it's off-screen.
  // Switching back to Home (routine:view-changed) always triggers a fresh load.
  const isVisible = () => root.classList.contains('is-active');

  const refresh = async () => {
    if (!isVisible()) return;
    const seq = ++state.requestSeq;
    const today = localDateString(new Date());
    const [dashboard, stats] = await Promise.allSettled([api(`/api/dashboard?now=${clientNow()}`), api(`/api/stats?date=${today}&range=7`)]);
    if (seq !== state.requestSeq) return;

    if (stats.status === 'fulfilled') state.stats = stats.value;
    if (dashboard.status === 'rejected') {
      if (state.data) return; // what is shown is still the last known state
      delete root.dataset.loading;
      $('#home-next-title').textContent = 'Your day could not be loaded';
      $('#home-next-meta').textContent = dashboard.reason.message;
      $('#home-next-actions').innerHTML = '<button type="button" class="keycap primary" data-home-action="reload">Try again</button>';
      return;
    }
    state.data = dashboard.value;
    state.tasks = state.data.tasks;
    state.items = [...state.tasks, ...state.data.attention];
    state.items.forEach((task, item) => { task.item = item; });
    delete root.dataset.loading;
    renderAll(today);
  };

  let selfDispatching = false;
  const emitTaskSync = () => {
    selfDispatching = true;
    try {
      tasksChanged();
    } finally {
      selfDispatching = false;
    }
  };

  const saveTask = async (path, options, changed = null) => {
    try {
      await api(path, { ...options, body: JSON.stringify(options.body) });
    } catch (err) {
      notify({ title: 'Could not save the change', body: err.message, sound: false });
    }
    await refresh();
    if (changed) emit(changed);
    else emitTaskSync();
  };

  const quickForm = $('#home-task-form');
  bindQuickPreview($('#home-task-input'), $('#home-quick-preview'));
  quickForm?.addEventListener('submit', async event => {
    event.preventDefault();
    const input = $('#home-task-input');
    const priorityEl = $('#home-task-priority');
    const content = input?.value.trim();
    if (!content) return;
    const priority = priorityEl?.value || 'Medium';
    try {
      await quickAdd(content, { date: localDateString(new Date()), priority });
      quickForm.reset();
      if (priorityEl) priorityEl.value = 'Medium';
      await refresh();
      emitTaskSync();
    } catch (err) {
      const note = $('#home-quick-preview');
      note.textContent = err.message || 'Could not add the task.';
      note.classList.add('is-error');
      input.addEventListener('input', () => note.classList.remove('is-error'), { once: true });
    }
  });

  root.addEventListener('click', async event => {
    const filterBtn = event.target.closest('[data-home-filter]');
    if (filterBtn) {
      state.todayFilter = filterBtn.dataset.homeFilter;
      renderToday(localDateString(new Date()));
      return;
    }

    const toggleBtn = event.target.closest('[data-home-toggle]');
    if (toggleBtn) {
      const id = Number(toggleBtn.dataset.homeToggle);
      const task = state.items.find(t => t.id === id);
      if (task) await saveTask(`/api/tasks/${id}`, { method: 'PATCH', body: { completed: !task.completed } });
      return;
    }

    const rescheduleBtn = event.target.closest('[data-home-reschedule]');
    if (rescheduleBtn) {
      const today = localDateString(new Date());
      // Not a plain change of the date: that would move every later day of a repeating task too.
      await saveTask('/api/tasks/overdue', {
        method: 'POST', body: { ids: [Number(rescheduleBtn.dataset.homeReschedule)], date: today, today },
      });
      return;
    }

    const editBtn = event.target.closest('[data-home-edit]');
    if (editBtn) {
      document.dispatchEvent(new CustomEvent('routine:open-task-modal', { detail: { task: state.items[Number(editBtn.dataset.homeEdit)] } }));
      return;
    }

    const habitBtn = event.target.closest('[data-home-habit]');
    if (habitBtn) {
      const today = localDateString();
      const done = habitBtn.getAttribute('aria-pressed') !== 'true';
      await saveTask(`/api/habits/${habitBtn.dataset.homeHabit}/days/${today}?today=${today}`, { method: 'PUT', body: { done } }, 'habits-changed');
      return;
    }

    const freeBtn = event.target.closest('[data-home-free]');
    if (freeBtn) {
      const start = timeToMinutes(freeBtn.dataset.homeFree);
      const end = Math.min(start + 60, timeToMinutes(freeBtn.dataset.end));
      emit('open-task-modal', { date: localDateString(), all_day: false, start_time: freeBtn.dataset.homeFree, end_time: minutesToTime(end) });
      return;
    }

    const projectBtn = event.target.closest('[data-home-project]');
    if (projectBtn) {
      emit('open-project', { id: Number(projectBtn.dataset.homeProject) });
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
        emit('open-pomo', { task_id: Number(actionBtn.dataset.task) || null });
      } else if (action === 'reload') {
        refresh();
      }
    }
  });

  // Several events come together after one change; they lead to one reading.
  let queued = 0;
  const queueRefresh = () => {
    if (selfDispatching) return;
    clearTimeout(queued);
    queued = setTimeout(refresh, 30);
  };
  for (const name of ['tasks-changed', 'drilldown-changed', 'notes-changed', 'focus-changed', 'projects-changed', 'settings-changed']) {
    document.addEventListener(`routine:${name}`, queueRefresh);
  }
  document.addEventListener('routine:pomo-updated', event => {
    if (event.detail) {
      state.pomo = event.detail;
      renderTools();
    }
  });
  document.addEventListener('routine:view-changed', event => {
    if (event.detail?.view === 'home') refresh();
  });

  refresh();
}
