import { api, emit } from './api.js';
import { closeOpenModal, openModal } from './modal.js';
import { ALL_DAY_PRESETS, MAX_REMINDERS, TIMED_PRESETS, reminderLabel } from './notifications.js';
import { createPlanFields } from './task-plan-fields.js';
import { formatRangeTime, localDateString, parseLocalDate } from './task-format.js';
import { escapeHtml } from './text.js';

/**
 * The window that creates and edits a task. Returns `open({ task })` to edit one, or
 * `open({ date, all_day, start_time, end_time })` for a new one. `onSaved(date)` runs after
 * every change; `date` is the day to show, and is left out when the day stays the same.
 */
export function createTaskDialog({ eventForm, onSaved }) {
  const modalEl = document.querySelector('#event-modal');
  const modalTitleEl = document.querySelector('#event-modal-title');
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
  let openTask = null; // the task being edited, or null for a new one
  let openDay = null; // the day that was clicked, when it is a later one of a repeating task
  const plan = createPlanFields();
  const conflictEl = document.querySelector('#event-conflict');
  const seriesEl = document.querySelector('#event-series-note');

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
    if (!openTask?.note_id) return;
    closeOpenModal();
    emit('open-note', { id: openTask.note_id });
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

  // Say so while a time is being chosen that something else already has.
  let checkTimer = 0;
  let checkSeq = 0;
  const checkConflict = () => {
    clearTimeout(checkTimer);
    const mine = ++checkSeq;
    conflictEl.hidden = true;
    if (allDayInput.checked || !dateInput.value || !(startInput.value < endInput.value)) return;
    const query = new URLSearchParams({
      date: dateInput.value, start: startInput.value, end: endInput.value, ignore: openTask?.id || 0,
      now: `${localDateString()}T${new Date().toTimeString().slice(0, 5)}`,
    });
    checkTimer = setTimeout(async () => {
      const found = await api(`/api/plan/check?${query}`).catch(() => null);
      if (mine !== checkSeq || !found?.overlaps.length || !modalEl.open) return;
      const names = found.overlaps.slice(0, 3).map(o => `“${o.title}” (${formatRangeTime(o.start, o.end)})`).join(', ');
      conflictEl.innerHTML = `Overlaps ${escapeHtml(names)}. ${found.free
        ? `<button type="button" class="text-button" data-use-start="${found.free.start}" data-use-end="${found.free.end}">Use ${escapeHtml(formatRangeTime(found.free.start, found.free.end))}</button>` : 'Nothing of this length is free that day in your working hours.'}`;
      conflictEl.hidden = false;
    }, 250);
  };
  for (const input of [allDayInput, dateInput, startInput, endInput]) input.addEventListener('change', checkConflict);
  conflictEl.addEventListener('click', event => {
    const { useStart, useEnd } = event.target.dataset;
    if (!useStart) return;
    startInput.value = useStart;
    endInput.value = useEnd;
    checkConflict();
  });

  seriesEl.addEventListener('click', async event => {
    const action = event.target.dataset.occurrence;
    if (!action) return;
    const body = { date: openDay };
    if (action === 'only') body.move = {};
    try {
      const { moved } = await api(`/api/tasks/${openTask.id}/occurrence`, { method: 'POST', body: JSON.stringify(body) });
      closeOpenModal();
      await onSaved(openDay);
      if (moved) open({ task: moved });
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  });

  modalEl?.addEventListener('click', event => {
    const swatch = event.target.closest('[data-event-color]');
    if (swatch) setColorSelection(swatch.dataset.eventColor);
  });

  const open = (opts = {}) => {
    // A later day of a repeating task and a later session of a split one stand for the task itself.
    const task = opts.task ? { ...opts.task, ...opts.task.base } : null;
    openTask = task;
    openDay = task?.recurrence && !task.completed ? opts.task.date : null;
    seriesEl.hidden = !openDay;
    if (openDay) {
      const day = parseLocalDate(openDay).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
      document.querySelector('#event-series-text').textContent = `This repeats, and you opened ${day}. Changes below apply to every day.`;
    }
    errEl.hidden = true;
    errEl.textContent = '';

    if (task) {
      modalTitleEl.textContent = task.kind === 'event' ? 'Edit event' : 'Edit task';
      contentInput.value = task.content || '';
      dateInput.value = task.date || opts.date;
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
      completeBtn.hidden = task.kind === 'event';
      completeBtn.textContent = task.completed ? 'Mark incomplete' : 'Mark complete';
      deleteBtn.hidden = false;
    } else {
      modalTitleEl.textContent = 'Create event / task';
      contentInput.value = '';
      dateInput.value = opts.date;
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
      completeBtn.hidden = true;
      deleteBtn.hidden = true;
    }
    if (noteLinkEl) noteLinkEl.hidden = !task?.note_id;
    plan.load(task, opts);
    renderSubtasks();
    syncTimeVisibility();
    checkConflict();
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
      ...plan.read(),
    };
    if (!payload.all_day) {
      payload.start_time = startInput.value;
      payload.end_time = endInput.value;
    } else {
      payload.start_time = null;
      payload.end_time = null;
    }
    try {
      if (openTask) {
        await api(`/api/tasks/${openTask.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
      } else {
        await api('/api/tasks', { method: 'POST', body: JSON.stringify(payload) });
      }
      closeOpenModal();
      await onSaved(payload.date);
    } catch (err) {
      errEl.textContent = err.message || 'Could not save task.';
      errEl.hidden = false;
    }
  });

  completeBtn?.addEventListener('click', async () => {
    if (!openTask) return;
    errEl.hidden = true;
    try {
      await api(`/api/tasks/${openTask.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ completed: !openTask.completed }),
      });
      closeOpenModal();
      await onSaved();
    } catch (err) {
      errEl.textContent = err.message || 'Could not update task.';
      errEl.hidden = false;
    }
  });

  deleteBtn?.addEventListener('click', async () => {
    if (!openTask || !window.confirm(`Delete “${openTask.content}”${openTask.recurrence ? ' and all its later days' : ''}?`)) return;
    errEl.hidden = true;
    try {
      await api(`/api/tasks/${openTask.id}`, { method: 'DELETE' });
      closeOpenModal();
      await onSaved();
    } catch (err) {
      errEl.textContent = err.message || 'Could not delete task.';
      errEl.hidden = false;
    }
  });

  return open;
}
