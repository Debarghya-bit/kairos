import { api } from './api.js';
import { addDaysToKey, localDateString, parseLocalDate } from './task-format.js';
import { escapeHtml } from './text.js';

const DAYS = [['MO', 'Mon'], ['TU', 'Tue'], ['WE', 'Wed'], ['TH', 'Thu'], ['FR', 'Fri'], ['SA', 'Sat'], ['SU', 'Sun']];
const NTH = ['', 'first', 'second', 'third', 'fourth', 'fifth'];
const UNITS = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' };
const dayCode = key => DAYS[(parseLocalDate(key).getDay() + 6) % 7][0];
const shortDay = key => parseLocalDate(key).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

/** The part of the task window about repeats, planning and links. `load(task)` fills it, `read()` gives what to save. */
export function createPlanFields() {
  const $ = id => document.querySelector(`#event-${id}`);
  const repeat = $('recurrence');
  const date = $('date');
  const planning = $('planning');
  const links = { project_id: $('project'), after_id: $('after'), ref_note_id: $('ref-note') };
  const LISTS = { project_id: 'projects', after_id: 'tasks', ref_note_id: 'notes' };
  let skip = [];
  let sessions = [];
  let task = null;
  let linked = {}; // what the task points at until the lists have loaded

  /** "2TU" and "-1TU" for a date: the ways to say which Tuesday of the month it is. */
  const nthChoices = () => {
    const day = parseLocalDate(date.value || localDateString());
    const [code, name] = [dayCode(localDateString(day)), day.toLocaleDateString(undefined, { weekday: 'long' })];
    const nth = Math.ceil(day.getDate() / 7);
    const isLast = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 7).getMonth() !== day.getMonth();
    return [['', `On the ${day.getDate()}. of the month`], [`${nth}${code}`, `On the ${NTH[nth]} ${name}`], ...(isLast ? [[`-1${code}`, `On the last ${name}`]] : [])];
  };

  const syncRepeat = (days = null) => {
    const kind = repeat.value;
    $('repeat-details').hidden = !kind;
    $('repeat-every-row').hidden = kind === 'weekdays';
    $('repeat-every').disabled = !kind || kind === 'weekdays'; // the browser checks a field that is not disabled, also a hidden one
    const every = Number($('repeat-every').value) || 1;
    $('repeat-unit').textContent = `${UNITS[kind] || ''}${every === 1 ? '' : 's'}`;
    $('repeat-days').hidden = kind !== 'weekly';
    const nth = $('repeat-nth');
    nth.hidden = kind !== 'monthly' && kind !== 'yearly';
    if (!nth.hidden) {
      const chosen = days ? days.join(',') : nth.value;
      const choices = nthChoices();
      if (chosen && !choices.some(([value]) => value === chosen)) {
        if (days) choices.push([chosen, `On ${chosen}`]); // an imported rule this window has no words for
      }
      nth.innerHTML = choices.map(([value, label]) => `<option value="${value}">${escapeHtml(kind === 'yearly' && !value ? 'On this date' : label)}</option>`).join('');
      nth.value = choices.some(([value]) => value === chosen) ? chosen : '';
    }
    for (const end of ['until', 'count']) {
      $(`repeat-${end}`).hidden = $('repeat-end').value !== end;
      $(`repeat-${end}`).disabled = !kind || $('repeat-end').value !== end;
    }
    $('repeat-skipped').hidden = !skip.length || !kind;
    $('repeat-skipped-text').textContent = `Skipped: ${skip.map(shortDay).join(', ')}`;
  };

  const renderSessions = () => {
    $('sessions').innerHTML = sessions.map((s, i) => `
      <li>${escapeHtml(shortDay(s.date))}, ${s.start}–${s.end}
        <button type="button" class="icon-button" data-remove-session="${i}" aria-label="Remove session on ${escapeHtml(shortDay(s.date))}">×</button></li>`).join('');
    $('sessions-field').hidden = !sessions.length;
  };

  const fillLinks = async () => {
    let options;
    try {
      options = await api('/api/tasks/options');
    } catch {
      return; // the links stay as they are
    }
    for (const [key, select] of Object.entries(links)) {
      const rows = options[LISTS[key]].filter(row => key !== 'after_id' || row.id !== task?.id);
      const current = linked[key];
      if (current && !rows.some(row => row.id === current)) rows.push({ id: current, title: key === 'after_id' ? 'A finished task' : 'A finished project' });
      const none = { project_id: 'No project', after_id: 'Nothing', ref_note_id: 'No note' }[key];
      select.innerHTML = `<option value="">${none}</option>${rows.map(row => `<option value="${row.id}">${escapeHtml(row.title)}</option>`).join('')}`;
      select.value = current || '';
      select.disabled = false;
    }
  };

  const syncKind = () => {
    const isEvent = $('kind-event').checked;
    document.querySelectorAll('#event-form [data-task-only]').forEach(el => { el.hidden = isEvent; });
  };

  repeat.addEventListener('change', () => {
    if (repeat.value === 'weekly' && ![...$('repeat-days').querySelectorAll('input')].some(box => box.checked)) checkDays([]);
    syncRepeat();
  });
  $('repeat-details').addEventListener('input', () => syncRepeat());
  date.addEventListener('change', () => {
    if (!repeat.value || repeat.value === 'daily' || repeat.value === 'weekdays') return;
    // A single weekday follows the date; several stay as they were chosen.
    if (repeat.value === 'weekly' && $('repeat-days').querySelectorAll('input:checked').length < 2) checkDays([]);
    syncRepeat();
  });
  $('repeat-restore').addEventListener('click', () => {
    skip = [];
    syncRepeat();
  });
  $('sessions').addEventListener('click', event => {
    const button = event.target.closest('[data-remove-session]');
    if (!button) return;
    sessions.splice(Number(button.dataset.removeSession), 1);
    renderSessions();
  });
  $('kind').addEventListener('change', syncKind);
  for (const [key, select] of Object.entries(links)) select.addEventListener('change', () => { linked[key] = Number(select.value) || null; });

  const checkDays = days => {
    const own = dayCode(date.value || localDateString());
    $('repeat-days').querySelectorAll('input').forEach(box => { box.checked = days.length ? days.includes(box.value) : box.value === own; });
  };

  $('repeat-days').innerHTML = DAYS.map(([code, name]) => `<label class="day-chip"><input type="checkbox" value="${code}"><span>${name}</span></label>`).join('');

  return {
    load(shown, defaults = {}) {
      task = shown;
      const values = { kind: 'task', repeat: {}, ...defaults, ...shown };
      $(values.kind === 'event' ? 'kind-event' : 'kind-task').checked = true;
      const rule = values.repeat;
      skip = [...(rule.skip || [])];
      sessions = [...(values.sessions || [])];
      $('repeat-every').value = rule.every || 1;
      $('repeat-end').value = rule.until ? 'until' : rule.count ? 'count' : '';
      $('repeat-until').value = rule.until || '';
      $('repeat-count').value = rule.count || 10;
      checkDays(rule.days || []);
      syncRepeat(rule.days || []);
      renderSessions();
      $('deadline').value = values.deadline || '';
      $('earliest').value = values.earliest || '';
      $('estimate').value = values.estimate || '';
      $('pinned').checked = Boolean(values.pinned);
      linked = {};
      for (const [key, select] of Object.entries(links)) {
        linked[key] = values[key] || null;
        select.innerHTML = '<option value="">Loading…</option>';
        select.disabled = true;
      }
      planning.open = Boolean(values.deadline || values.estimate || values.earliest || values.pinned || values.project_id || values.after_id || values.ref_note_id || sessions.length);
      syncKind();
      fillLinks();
    },
    read() {
      const isEvent = $('kind-event').checked;
      const rule = {};
      let day = date.value;
      if (repeat.value) {
        const every = Number($('repeat-every').value) || 1;
        if (every > 1 && repeat.value !== 'weekdays') rule.every = every;
        if (repeat.value === 'weekly') {
          const days = [...$('repeat-days').querySelectorAll('input:checked')].map(box => box.value);
          while (days.length && !days.includes(dayCode(day))) day = addDaysToKey(day, 1); // it starts on the first chosen weekday
          if (days.length > 1) rule.days = days;
        } else if (!$('repeat-nth').hidden && $('repeat-nth').value) rule.days = $('repeat-nth').value.split(',');
        if ($('repeat-end').value === 'until' && $('repeat-until').value) rule.until = $('repeat-until').value;
        if ($('repeat-end').value === 'count') rule.count = Number($('repeat-count').value) || 1;
        if (skip.length) rule.skip = skip;
      }
      return {
        date: day,
        kind: isEvent ? 'event' : 'task',
        repeat: rule,
        sessions: isEvent || repeat.value ? [] : sessions,
        pinned: !isEvent && $('pinned').checked,
        project_id: linked.project_id,
        ref_note_id: linked.ref_note_id,
        after_id: isEvent ? null : linked.after_id,
        deadline: isEvent ? null : $('deadline').value || null,
        earliest: isEvent ? null : $('earliest').value || null,
        estimate: isEvent ? null : Number($('estimate').value) || null,
      };
    },
  };
}
