import { accountKey } from './account-storage.js';
import { api, emit, tasksChanged } from './api.js';
import { closeOpenModal, openModal } from './modal.js';
import { notify } from './notifications.js';
import { quickAdd } from './quickadd.js';
import { formatDuration, formatRangeTime, localDateString, parseLocalDate } from './task-format.js';
import { escapeHtml } from './text.js';

const STATUS = { active: 'Active', planned: 'Planned', paused: 'Paused', done: 'Done' };
const TABS = [['overview', 'Overview'], ['tasks', 'Tasks'], ['board', 'Board'], ['timeline', 'Timeline'], ['notes', 'Notes']];
const day = key => parseLocalDate(key).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const today = () => localDateString();

export function progressBar(project) {
  return project.progress === null ? '<small>No tasks or milestones yet</small>' : `
    <div class="project-progress"><div class="efficiency-track" role="progressbar" aria-valuenow="${project.progress}" aria-valuemin="0" aria-valuemax="100" aria-label="Progress of ${escapeHtml(project.title)}">
      <div class="efficiency-fill" style="transform:scaleX(${project.progress / 100})"></div></div><span>${project.progress}%</span></div>`;
}

function dueText(project) {
  if (!project.deadline) return '';
  const late = project.deadline < today() && project.status !== 'done';
  return `<span class="${late ? 'is-late' : ''}">${late ? 'Was due' : 'Due'} ${escapeHtml(day(project.deadline))}</span>`;
}

/** Projects: a list on the left, one project with its tasks, milestones and notes on the right. All of it is what the other pages show too. */
export function initProjects() {
  const root = document.querySelector('#view-projects');
  if (!root) return;
  const listEl = root.querySelector('#project-list');
  const detailEl = root.querySelector('#project-detail');
  const form = document.querySelector('#project-form');
  const errorEl = form.querySelector('.event-form-error');
  let projects = null;
  let project = null; // the open one, with its tasks and notes
  let openId = Number(localStorage.getItem(accountKey('routine.project'))) || null;
  let shownId = null; // the one on the page now
  let tab = 'overview';
  let seq = 0;

  const isVisible = () => root.classList.contains('is-active');

  const fail = err => notify({ title: 'Could not save the change', body: err.message, sound: false });

  const renderList = () => {
    listEl.innerHTML = projects.map(p => `
      <li><button type="button" class="project-card ${p.id === openId ? 'is-active' : ''}" data-project="${p.id}" aria-current="${p.id === openId}">
        <span class="project-card-head"><strong>${escapeHtml(p.title)}</strong><span class="project-status is-${p.status}">${STATUS[p.status]}</span></span>
        ${progressBar(p)}
        <small>${p.tasks_done} of ${p.tasks} tasks${p.deadline ? ` · ${dueText(p)}` : ''}</small>
      </button></li>`).join('') || '<li class="overview-empty">No projects yet. A project keeps tasks, notes, milestones and focus time together.</li>';
  };

  const taskRow = task => {
    const when = task.date ? `${day(task.date)}${task.start_time ? `, ${formatRangeTime(task.start_time, task.end_time)}` : ''}` : 'No day';
    return `<li class="overview-task-row ${task.completed ? 'is-complete' : ''}">
      ${task.kind === 'event' ? '<span class="gcal-kind-mark" aria-hidden="true">◆</span>' : `<button type="button" class="overview-check" data-project-toggle="${task.id}" aria-pressed="${task.completed}" aria-label="${task.completed ? 'Mark incomplete' : 'Mark complete'}: ${escapeHtml(task.content)}"></button>`}
      <button type="button" class="overview-task-btn" data-project-task="${task.id}"><span class="overview-task-title">${escapeHtml(task.content)}</span>
        <span class="overview-task-meta">${escapeHtml(when)}${task.deadline ? ` · due ${escapeHtml(day(task.deadline))}` : ''}${task.recurrence ? ' · repeats' : ''}</span></button>
      <span class="overview-prio-tag is-${task.priority.toLowerCase()}">${task.priority}</span></li>`;
  };
  const addTaskForm = '<form class="project-add" data-add="task"><input maxlength="300" placeholder="Add a task, e.g. Draft outline fri !high" aria-label="New task in this project" required><button type="submit" class="keycap primary">Add</button></form>';

  const views = {
    overview: () => `
      ${project.description ? `<p class="project-description">${escapeHtml(project.description)}</p>` : ''}
      <dl class="project-facts">
        <div><dt>Tasks done</dt><dd>${project.tasks_done} of ${project.tasks}</dd></div>
        <div><dt>Milestones</dt><dd>${project.milestones_done} of ${project.milestones}</dd></div>
        <div><dt>Measured focus</dt><dd>${formatDuration(project.focus_minutes)}</dd></div>
        <div><dt>Estimated work left</dt><dd>${formatDuration(project.task_list.filter(t => !t.completed).reduce((sum, t) => sum + (t.estimate || 0), 0))}</dd></div>
      </dl>
      <h3>Milestones</h3>
      <ul class="project-milestones">${project.milestone_list.map(m => `
        <li class="${m.done ? 'is-complete' : ''}"><label><input type="checkbox" data-milestone="${m.id}" ${m.done ? 'checked' : ''}><span>${escapeHtml(m.title)}</span></label>
          <small class="${!m.done && m.due_date && m.due_date < today() ? 'is-late' : ''}">${m.due_date ? escapeHtml(day(m.due_date)) : ''}</small>
          <button type="button" class="icon-button" data-milestone-delete="${m.id}" aria-label="Delete milestone ${escapeHtml(m.title)}">×</button></li>`).join('')}</ul>
      <form class="project-add" data-add="milestone"><input maxlength="200" placeholder="Add a milestone" aria-label="New milestone" required><input type="date" aria-label="Date of the milestone"><button type="submit" class="keycap">Add</button></form>
      ${project.habits.length ? `<h3>Habits</h3><p>${project.habits.map(h => escapeHtml(h.name)).join(', ')}</p>` : ''}
      ${project.sessions.length ? `<h3>Latest focus sessions</h3><ul class="focus-log">${project.sessions.slice(0, 6).map(s => `<li><span>${escapeHtml(s.task || 'No task')}</span><small>${escapeHtml(day(s.day))} · ${s.minutes} of ${s.planned} min${s.status === 'interrupted' ? ' · interrupted' : ''}</small></li>`).join('')}</ul>` : ''}`,
    tasks: () => `${addTaskForm}<ul class="overview-task-list">${project.task_list.map(taskRow).join('') || '<li class="overview-empty">No tasks yet.</li>'}</ul>`,
    board: () => {
      const work = project.task_list.filter(t => t.kind === 'task');
      const columns = [['todo', 'No time yet', work.filter(t => !t.completed && t.all_day)], ['planned', 'Scheduled', work.filter(t => !t.completed && !t.all_day)], ['done', 'Done', work.filter(t => t.completed)]];
      return `<div class="project-board">${columns.map(([name, title, tasks]) => `
        <section class="board-column" data-column="${name}" aria-label="${title}"><h3>${title} <span>${tasks.length}</span></h3>
          <ul>${tasks.slice(0, 100).map(t => `<li class="board-card" draggable="true" data-card="${t.id}"><button type="button" data-project-task="${t.id}">${escapeHtml(t.content)}</button>
            <small>${escapeHtml([t.date && day(t.date), t.start_time && formatRangeTime(t.start_time, t.end_time), t.deadline && `due ${day(t.deadline)}`].filter(Boolean).join(' · '))}</small></li>`).join('')}</ul>
          ${tasks.length > 100 ? `<small>and ${tasks.length - 100} more under Tasks</small>` : ''}</section>`).join('')}</div>
        <p class="task-list-hint">Drag a card to Done to finish it, or to Scheduled to give it a time. The tick boxes under Tasks do the same.</p>`;
    },
    timeline: () => {
      const dated = project.task_list.filter(t => t.date);
      const rows = [
        ...(project.start_date || project.deadline ? [{ title: 'Whole project', from: project.start_date || today(), to: project.deadline || today(), kind: 'is-project' }] : []),
        ...project.milestone_list.filter(m => m.due_date).map(m => ({ title: m.title, from: m.due_date, to: m.due_date, kind: `is-milestone ${m.done ? 'is-complete' : ''}` })),
        ...dated.slice(0, 80).map(t => {
          const ends = [t.date, ...t.sessions.map(s => s.date), ...(t.deadline ? [t.deadline] : [])].sort();
          return { id: t.id, title: t.content, from: ends[0], to: ends.at(-1), kind: t.completed ? 'is-complete' : '' };
        }),
      ];
      if (!rows.length) return '<p class="overview-empty">Dates of tasks, milestones and the project appear here.</p>';
      const keys = rows.flatMap(r => [r.from, r.to]).concat(today()).sort();
      const at = key => Math.round((parseLocalDate(key) - parseLocalDate(keys[0])) / 86400000);
      const total = at(keys.at(-1)) + 1;
      const place = r => `left:${(at(r.from < r.to ? r.from : r.to) / total) * 100}%;width:${((Math.abs(at(r.to) - at(r.from)) + 1) / total) * 100}%`;
      return `<div class="timeline"><div class="timeline-head"><span></span><div><span>${escapeHtml(day(keys[0]))}</span><span>${escapeHtml(day(keys.at(-1)))}</span></div></div>
        ${rows.map(r => `<div class="timeline-row"><${r.id ? `button type="button" data-project-task="${r.id}"` : 'span'} class="timeline-name">${escapeHtml(r.title)}</${r.id ? 'button' : 'span'}>
          <div class="timeline-track"><i class="timeline-today" style="left:${((at(today()) + 0.5) / total) * 100}%"></i>
            <b class="timeline-bar ${r.kind}" style="${place(r)}" title="${escapeHtml(r.from === r.to ? day(r.from) : `${day(r.from)} – ${day(r.to)}`)}"></b></div></div>`).join('')}
        <p class="task-list-hint">A bar runs from the day a task is planned to its deadline. The line is today.${dated.length > 80 ? ` ${dated.length - 80} more tasks are under Tasks.` : ''}</p></div>`;
    },
    notes: () => `<ul class="overview-note-list">${project.notes.map(n => `<li class="overview-note-row"><button type="button" class="overview-note-btn" data-project-note="${n.id}"><span class="overview-note-title">${escapeHtml(n.title)}</span></button></li>`).join('')
      || '<li class="overview-empty">No notes yet. Choose this project at the top of a note, or start one here.</li>'}</ul>
      <button type="button" class="keycap" data-project-action="new-note">New note</button>`,
  };

  const renderDetail = () => {
    if (!project) {
      detailEl.innerHTML = '<p class="overview-empty">Choose a project, or make a new one.</p>';
      return;
    }
    // This also runs while someone types a new task here, so the form stays the same one, with its text.
    const adding = shownId === project.id ? detailEl.querySelector('[data-add]') : null;
    const typing = adding?.contains(document.activeElement) ? document.activeElement : null;
    shownId = project.id;
    detailEl.innerHTML = `
      <header class="project-head"><div><h2>${escapeHtml(project.title)}</h2>
        <p><span class="project-status is-${project.status}">${STATUS[project.status]}</span> ${project.priority} priority ${project.start_date ? `· from ${escapeHtml(day(project.start_date))}` : ''} ${project.deadline ? `· ${dueText(project)}` : ''}</p></div>
        <div class="control-row"><button type="button" class="keycap" data-project-action="calendar">Calendar</button><button type="button" class="keycap" data-project-action="edit">Edit</button></div></header>
      ${progressBar(project)}
      <div class="analytics-segmented" role="tablist" aria-label="Views of this project">${TABS.map(([name, title]) => `<button type="button" class="analytics-seg ${name === tab ? 'is-active' : ''}" role="tab" aria-selected="${name === tab}" data-project-tab="${name}">${title}</button>`).join('')}</div>
      <div class="project-pane">${views[tab]()}</div>`;
    if (adding) detailEl.querySelector(`[data-add="${adding.dataset.add}"]`)?.replaceWith(adding);
    typing?.focus();
  };

  const load = async () => {
    if (!isVisible()) return;
    const mine = ++seq;
    if (!projects) listEl.innerHTML = '<li class="skeleton-lines" aria-label="Loading"><i></i><i></i><i></i></li>';
    try {
      const list = await api('/api/projects');
      if (!list.some(p => p.id === openId)) openId = list[0]?.id || null;
      const detail = openId ? await api(`/api/projects/${openId}`) : null;
      if (mine !== seq) return;
      projects = list;
      project = detail;
    } catch (err) {
      if (mine === seq) listEl.innerHTML = `<li class="overview-empty">Projects could not be loaded: ${escapeHtml(err.message)}</li>`;
      return;
    }
    renderList();
    renderDetail();
  };

  const open = id => {
    openId = id;
    localStorage.setItem(accountKey('routine.project'), id);
    return load();
  };

  /** Save, then show what the server has: also after a failure, so that the page never claims more than is stored. */
  const save = async (path, method, body, changed = 'projects-changed') => {
    let result = null;
    try {
      result = await api(path, { method, body: body && JSON.stringify(body) });
    } catch (err) {
      fail(err);
    }
    await load();
    if (changed === 'tasks') tasksChanged();
    else emit(changed);
    return result;
  };

  const edit = (item = null) => {
    form.reset();
    form.dataset.id = item?.id || '';
    document.querySelector('#project-modal-title').textContent = item ? 'Edit project' : 'New project';
    for (const key of ['title', 'description', 'status', 'priority', 'start_date', 'deadline']) form.elements[key].value = item?.[key] ?? { status: 'active', priority: 'Medium' }[key] ?? '';
    form.querySelector('[data-project-action="delete"]').hidden = !item;
    errorEl.hidden = true;
    openModal('project-modal');
    form.elements.title.focus();
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    const id = form.dataset.id;
    const fields = Object.fromEntries(new FormData(form));
    try {
      const saved = await api(`/api/projects${id ? `/${id}` : ''}`, { method: id ? 'PATCH' : 'POST', body: JSON.stringify(fields) });
      closeOpenModal();
      await open(saved.id);
      emit('projects-changed');
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });
  form.querySelector('[data-project-action="delete"]').addEventListener('click', async () => {
    if (!window.confirm(`Delete the project “${project.title}” and its milestones? Its tasks, notes and habits stay, without a project.`)) return;
    closeOpenModal();
    await save(`/api/projects/${form.dataset.id}`, 'DELETE');
    tasksChanged();
  });

  root.addEventListener('click', async event => {
    const button = event.target.closest('button');
    if (!button) return;
    const data = button.dataset;
    const find = id => project.task_list.find(t => t.id === Number(id));
    if (data.projectAction === 'new') edit();
    else if (data.projectAction === 'edit') edit(project);
    else if (data.projectAction === 'calendar') emit('open-project-calendar', { id: project.id });
    else if (data.projectAction === 'new-note') {
      const note = await save('/api/notes', 'POST', { title: `${project.title} notes`, project_id: project.id }, 'notes-changed');
      if (note) emit('open-note', { id: note.id });
    } else if (data.project) await open(Number(data.project));
    else if (data.projectTab) {
      tab = data.projectTab;
      renderDetail();
      detailEl.querySelector(`[data-project-tab="${tab}"]`).focus();
    } else if (data.projectTask) emit('open-task-modal', { task: find(data.projectTask) });
    else if (data.projectNote) emit('open-note', { id: Number(data.projectNote) });
    else if (data.projectToggle) await save(`/api/tasks/${data.projectToggle}`, 'PATCH', { completed: !find(data.projectToggle).completed }, 'tasks');
    else if (data.milestoneDelete) await save(`/api/projects/${project.id}/milestones/${data.milestoneDelete}`, 'DELETE');
  });
  root.addEventListener('change', event => {
    const box = event.target.closest('[data-milestone]');
    if (box) save(`/api/projects/${project.id}/milestones/${box.dataset.milestone}`, 'PATCH', { done: box.checked });
  });
  root.addEventListener('submit', async event => {
    event.preventDefault();
    const [text, date] = event.target.querySelectorAll('input');
    if (event.target.dataset.add === 'milestone') {
      if (await save(`/api/projects/${project.id}/milestones`, 'POST', { title: text.value, due_date: date.value || null })) event.target.reset();
      return;
    }
    try {
      await quickAdd(text.value.trim(), { date: today(), project_id: project.id });
      event.target.reset();
      await load();
      tasksChanged();
    } catch (err) {
      fail(err);
    }
  });

  // Dragging cards over the board. The browser's own drag is enough here: a card only changes its column.
  root.addEventListener('dragstart', event => {
    const card = event.target.closest?.('[data-card]');
    if (card) event.dataTransfer.setData('text/plain', card.dataset.card);
  });
  const columnOf = event => event.target.closest?.('[data-column]');
  root.addEventListener('dragover', event => {
    const column = columnOf(event);
    root.querySelectorAll('.board-column.is-drop-target').forEach(el => el !== column && el.classList.remove('is-drop-target'));
    if (!column) return;
    event.preventDefault();
    column.classList.add('is-drop-target');
  });
  root.addEventListener('dragend', () => root.querySelectorAll('.is-drop-target').forEach(el => el.classList.remove('is-drop-target')));
  root.addEventListener('drop', async event => {
    const column = columnOf(event)?.dataset.column;
    const task = column && project.task_list.find(t => t.id === Number(event.dataTransfer.getData('text/plain')));
    if (!task) return;
    event.preventDefault();
    const change = {};
    if ((column === 'done') !== task.completed) change.completed = column === 'done';
    if (column === 'todo' && !task.all_day) change.all_day = true;
    if (Object.keys(change).length) await save(`/api/tasks/${task.id}`, 'PATCH', change, 'tasks');
    else renderDetail();
    // A time is the user's to choose.
    if (column === 'planned' && task.all_day) emit('open-task-modal', { task: { ...task, completed: false, all_day: false, start_time: '09:00', end_time: '10:00' } });
  });

  document.addEventListener('routine:view-changed', event => { if (event.detail.view === 'projects') load(); });
  for (const name of ['tasks-changed', 'notes-changed', 'focus-changed', 'habits-changed']) document.addEventListener(`routine:${name}`, () => load());
  document.addEventListener('routine:open-project', event => {
    openId = event.detail.id;
    document.querySelector('[data-view="projects"]').click();
  });
}
