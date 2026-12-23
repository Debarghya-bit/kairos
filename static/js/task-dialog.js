import { api } from './api.js';
import { closeOpenModal, openModal } from './modal.js';
import { ALL_DAY_PRESETS, MAX_REMINDERS, TIMED_PRESETS, reminderLabel } from './notifications.js';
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
    document.dispatchEvent(new CustomEvent('routine:open-note', { detail: { id: openTask.note_id } }));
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

  const open = (opts = {}) => {
    const task = opts.task || null;
    openTask = task;
    errEl.hidden = true;
    errEl.textContent = '';

    if (task) {
      modalTitleEl.textContent = 'Edit task';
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
      completeBtn.hidden = false;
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
    if (!openTask || !window.confirm(`Delete “${openTask.content}”?`)) return;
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
