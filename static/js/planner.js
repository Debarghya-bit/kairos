import { api, emit, tasksChanged } from './api.js';
import { closeOpenModal, openModal } from './modal.js';
import { notify } from './notifications.js';
import { formatRangeTime, localDateString, parseLocalDate } from './task-format.js';
import { escapeHtml, formatRelativeTime } from './text.js';

const SOURCES = { assisted: 'Suggested times', replan: 'New schedule', auto: 'Planned automatically' };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The clock time here, as the server's planner reads it. */
export const clientNow = () => `${localDateString()}T${new Date().toTimeString().slice(0, 5)}`;

function dayName(key) {
  if (key === localDateString()) return 'Today';
  return parseLocalDate(key).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

function slotText(slot) {
  if (!slot.date) return 'No day';
  const first = `${dayName(slot.date)}${slot.start_time ? ` ${formatRangeTime(slot.start_time, slot.end_time)}` : ', no time'}`;
  return [first, ...slot.sessions.map(s => `${dayName(s.date)} ${formatRangeTime(s.start, s.end)}`)].join(' + ');
}

/** Take a change back, from its toast or from the history. */
async function undo(changeId) {
  try {
    const { restored, skipped } = await api(`/api/plan/undo/${changeId}`, { method: 'POST' });
    notify({
      title: `${plural(restored, 'task')} moved back`, sound: false,
      body: skipped.length ? `Not moved back: ${skipped.map(s => `${s.title} (${s.why.toLowerCase().replace(/\.$/, '')})`).join(', ')}` : '',
    });
  } catch (err) {
    notify({ title: 'Nothing was undone', body: err.message, sound: false });
  }
  tasksChanged();
}

function report(result, title) {
  if (!result.applied.length && !result.skipped.length) return;
  notify({
    title: result.applied.length ? `${title}: ${plural(result.applied.length, 'task')}` : 'Nothing was planned', sound: false,
    body: [
      ...result.applied.slice(0, 3).map(a => `${a.title}, ${slotText(a.after)}`),
      ...result.skipped.slice(0, 3).map(s => `Not changed: ${s.title}. ${s.why}`),
    ].join(' · '),
    actions: result.change_id ? [{ label: 'Undo', run: () => undo(result.change_id) }] : [],
  });
}

/** Shows what the scheduling engine recommends. Nothing changes until the user picks and applies it, except in automatic mode. */
export function initPlanner() {
  const modal = document.querySelector('#plan-modal');
  if (!modal) return;
  const body = modal.querySelector('#plan-body');
  const apply = modal.querySelector('#plan-apply');
  let plan = null;
  let seq = 0;

  const change = (item, group, index) => `
    <li class="plan-item"><label>
      <input type="checkbox" data-plan="${group}" value="${index}" checked>
      <span class="plan-item-text">
        <strong>${escapeHtml(item.title)}</strong>
        <span class="plan-slot">${group === 'moves' ? `<s>${escapeHtml(slotText(item.before))}</s> → ` : ''}${escapeHtml(slotText(item.after))}</span>
        <small>${escapeHtml(item.why.join(' · '))}</small>
        ${item.note ? `<small class="plan-note">${escapeHtml(item.note)}</small>` : ''}
      </span></label></li>`;
  const section = (title, hint, rows) => (rows.length ? `<section><h3>${title}</h3>${hint ? `<p class="setting-copy">${hint}</p>` : ''}<ul class="plan-list">${rows.join('')}</ul></section>` : '');

  const syncApply = () => {
    const picked = body.querySelectorAll('[data-plan]:checked').length;
    apply.disabled = !picked;
    apply.textContent = picked ? `Apply ${plural(picked, 'change')}` : 'Apply';
  };

  const load = async () => {
    const mine = ++seq;
    if (!plan) body.innerHTML = '<div class="skeleton-lines" aria-label="Looking for free times"><i></i><i></i><i></i></div>';
    let history;
    try {
      [plan, history] = await Promise.all([api(`/api/plan?now=${clientNow()}`), api('/api/plan/history')]);
    } catch (err) {
      if (mine === seq) body.innerHTML = `<p class="event-form-error">The plan could not be made: ${escapeHtml(err.message)}</p>`;
      return;
    }
    if (mine !== seq) return;
    const blocked = [...plan.stuck, ...plan.unplaced];
    const html = [
      section('Settings to correct', '', plan.problems.map(text => `<li class="plan-item">${escapeHtml(text)}</li>`)),
      section('Needs a new time', 'These slipped or clash. Everything else stays where it is.', plan.moves.map((m, i) => change(m, 'moves', i))),
      section('Suggested times', 'Tasks that have a day but no time yet.', plan.suggestions.map((s, i) => change(s, 'suggestions', i))),
      section('No room', '', blocked.map(b => `<li class="plan-item"><span class="plan-item-text"><strong>${escapeHtml(b.title)}</strong><span>${escapeHtml(b.why)}</span>
        <small>You could: ${escapeHtml(b.options.map(o => o.charAt(0).toLowerCase() + o.slice(1)).join('; '))}.</small></span></li>`)),
      section('Conflicts in your calendar', '', plan.conflicts.map(c => `<li class="plan-item"><span class="plan-item-text">${escapeHtml(c.text)}</span>
        ${c.a?.id ? `<button type="button" class="text-button" data-plan-day="${c.date}">Show</button>` : ''}</li>`)),
    ].join('');
    body.innerHTML = `${html || `<p class="plan-calm">Nothing to change. ${plan.free_text ? `You have ${escapeHtml(plan.free_text)} free today.` : ''}</p>`}
      ${history.length ? `<details class="plan-history"><summary>History</summary><ul class="plan-list">${history.map(h => `
        <li class="plan-item"><span class="plan-item-text"><strong>${SOURCES[h.source] || h.source} · ${plural(h.items.length, 'task')}</strong>
          <small>${escapeHtml(formatRelativeTime(h.created_at))} · ${escapeHtml(h.items.slice(0, 3).map(i => `${i.title}: ${slotText(i.before)} → ${slotText(i.after)}`).join(' · '))}</small></span>
          ${h.undone ? '<small>Undone</small>' : `<button type="button" class="keycap mini-keycap" data-plan-undo="${h.id}">Undo</button>`}</li>`).join('')}</ul></details>` : ''}`;
    syncApply();
  };

  const open = () => {
    plan = null;
    openModal('plan-modal');
    load();
  };

  body.addEventListener('change', syncApply);
  body.addEventListener('click', async event => {
    const { planUndo, planDay } = event.target.dataset;
    if (planUndo) {
      event.target.disabled = true;
      await undo(planUndo);
      load();
    } else if (planDay) {
      closeOpenModal();
      emit('open-calendar-date', { date: planDay });
    }
  });

  apply.addEventListener('click', async () => {
    apply.disabled = true;
    const picked = group => [...body.querySelectorAll(`[data-plan="${group}"]:checked`)].map(box => plan[group][Number(box.value)]);
    try {
      for (const [group, source, title] of [['moves', 'replan', 'Rescheduled'], ['suggestions', 'assisted', 'Planned']]) {
        const items = picked(group);
        if (items.length) report(await api('/api/plan/apply', { method: 'POST', body: JSON.stringify({ now: clientNow(), source, items }) }), title);
      }
      closeOpenModal();
    } catch (err) {
      notify({ title: 'The plan was not applied', body: err.message, sound: false });
      load();
    }
    tasksChanged();
  });

  // Automatic mode: new tasks with an estimate get a time as soon as they appear. The server says no in the other modes.
  let timer = 0;
  let running = false;
  const auto = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (running || document.hidden) return;
      running = true;
      const result = await api('/api/plan/auto', { method: 'POST', body: JSON.stringify({ now: clientNow() }) }).catch(() => null);
      running = false;
      if (!result?.applied.length) return;
      report(result, 'Planned for you');
      tasksChanged();
    }, 1500);
  };

  document.addEventListener('click', event => {
    if (event.target.closest('[data-action="open-planner"]')) open();
  });
  document.addEventListener('routine:open-planner', open);
  document.addEventListener('routine:tasks-changed', auto);
  document.addEventListener('routine:settings-changed', auto);
  auto();
}
