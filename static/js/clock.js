import { accountKey } from './account-storage.js';
import { api, emit } from './api.js';
import { setText } from './frame.js';
import { openModal } from './modal.js';
import { allowNotifications, notify } from './notifications.js';
import { localDateString } from './task-format.js';
import { escapeHtml } from './text.js';

export function playAlarmChime() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const notes = [523.25, 659.25, 783.99];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const start = ctx.currentTime + idx * 0.16;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.18, start + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.42);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.44);
    });
    setTimeout(() => ctx.close?.().catch(() => {}), 1500);
  } catch {
    // AudioContext may be blocked when autoplay policy is strict
  }
}

export function formatTime(ms, centis = false) {
  const units = Math.floor(Math.max(0, ms) / (centis ? 10 : 1000));
  const hours = Math.floor(units / (centis ? 360000 : 3600));
  const mins = Math.floor(units / (centis ? 6000 : 60)) % 60;
  const secs = Math.floor(units / (centis ? 100 : 1)) % 60;
  const cs = centis ? units % 100 : 0;
  const hPrefix = hours ? `${String(hours).padStart(2, '0')}:` : '';
  return `${hPrefix}${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}${
    centis ? `.${String(cs).padStart(2, '0')}` : ''
  }`;
}

/** Fill a .time-bar; `done` runs from 0 to 1. */
export function setTimeBar(bar, done) {
  const percent = Math.max(0, Math.min(1, done || 0)) * 100;
  bar.firstElementChild.style.transform = `translateX(${(percent - 100).toFixed(2)}%)`;
  bar.setAttribute('aria-valuenow', String(Math.round(percent)));
}

// Countdowns show whole seconds (rounded down), so the display next changes when the
// remaining time crosses the next multiple of 1000 ms. Waking only then, instead of on
// every animation frame, keeps a running timer at ~1 wake-up a second.
const untilNextSecond = ms => (ms % 1000) + 1;

export function initClock() {
  const $ = selector => document.querySelector(selector);
  const clockDisplay = $('#clock-display');
  const largeClock = $('#large-clock');
  const clockDate = $('#clock-date');
  const modal = $('#clock-modal');
  if (!clockDisplay || !modal) return;

  const state = {
    timerEnd: 0,
    remaining: 300000,
    timerTotal: 300000,
    timerTimeout: 0,
    swStart: 0,
    swElapsed: 0,
    swFrame: 0,
    swRunning: false,
    laps: [],
  };

  const updateClock = () => {
    const date = new Date();
    const fmt = document.documentElement.dataset.clockFormat || 'auto';
    const hour12Opt = fmt === '12h' ? true : fmt === '24h' ? false : undefined;
    setText(clockDisplay, date.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      ...(hour12Opt !== undefined ? { hour12: hour12Opt } : {}),
    }));
    setText(largeClock, date.toLocaleTimeString([], {
      hour12: hour12Opt !== undefined ? hour12Opt : false,
    }));
    setText(clockDate, date.toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    }));
  };
  updateClock();
  // Tick just after each wall-clock second instead of a drifting 1 s interval, so the
  // seconds digit changes on time and never skips or doubles. Paused while hidden.
  let clockTimer = 0;
  const scheduleClock = () => {
    clearTimeout(clockTimer);
    if (document.hidden) return;
    clockTimer = setTimeout(() => {
      updateClock();
      scheduleClock();
    }, 1000 - (Date.now() % 1000) + 5);
  };
  scheduleClock();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) updateClock();
    scheduleClock();
  });
  document.addEventListener('routine:clock-prefs-changed', updateClock);

  const timerHours = $('#timer-hours');
  const timerMinutes = $('#timer-minutes');
  const timerSeconds = $('#timer-seconds');
  const timerDisplay = $('#timer-display');
  const timerToggle = $('#timer-toggle');
  const timerReset = $('#timer-reset');

  const timerBar = $('#timer-bar');

  const renderTimer = ms => {
    setText(timerDisplay, formatTime(ms, false));
    setTimeBar(timerBar, 1 - ms / state.timerTotal);
  };

  const setTimerFromInputs = () => {
    const h = Math.max(0, Number(timerHours.value) || 0);
    const m = Math.max(0, Number(timerMinutes.value) || 0);
    const s = Math.max(0, Number(timerSeconds.value) || 0);
    state.remaining = state.timerTotal = (h * 3600 + m * 60 + s) * 1000;
    renderTimer(state.remaining);
  };
  setTimerFromInputs();

  modal.querySelector('.timer-inputs')?.addEventListener('input', () => {
    if (!state.timerTimeout) {
      setTimerFromInputs();
      timerToggle.textContent = 'Start';
    }
  });

  const stopTimerLoops = () => {
    clearTimeout(state.timerTimeout);
    state.timerTimeout = 0;
  };

  const timerTick = () => {
    state.timerTimeout = 0;
    if (!state.timerEnd) return;
    state.remaining = Math.max(0, state.timerEnd - performance.now());
    renderTimer(state.remaining);
    if (state.remaining > 0) {
      state.timerTimeout = setTimeout(timerTick, untilNextSecond(state.remaining));
    } else {
      stopTimerLoops();
      state.timerEnd = 0;
      timerToggle.textContent = 'Start';
      playAlarmChime();
      notify({ title: 'Timer finished', body: `Your ${formatTime(state.timerTotal, false)} countdown is done.`, kind: 'timer', sound: false });
      navigator.vibrate?.([180, 90, 180]);
    }
  };

  timerToggle?.addEventListener('click', async () => {
    if (state.timerTimeout) {
      state.remaining = Math.max(0, state.timerEnd - performance.now());
      stopTimerLoops();
      state.timerEnd = 0;
      timerToggle.textContent = 'Resume';
      return;
    }
    if (state.remaining <= 0) setTimerFromInputs();
    if (state.remaining <= 0) return;
    allowNotifications();
    state.timerEnd = performance.now() + state.remaining;
    timerToggle.textContent = 'Pause';
    timerTick();
  });

  // Timers keep running while hidden; re-sync the display as soon as the page is back.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (state.timerEnd) {
      stopTimerLoops();
      timerTick();
    }
    if (pomo.endAt) {
      stopPomoLoops();
      pomoTick();
    }
  });

  timerReset?.addEventListener('click', () => {
    stopTimerLoops();
    state.timerEnd = 0;
    setTimerFromInputs();
    timerToggle.textContent = 'Start';
  });

  const swDisplay = $('#stopwatch-display');
  const swToggle = $('#stopwatch-toggle');
  const swLap = $('#stopwatch-lap');
  const swReset = $('#stopwatch-reset');
  const lapList = $('#lap-list');

  const renderStopwatch = ms => {
    setText(swDisplay, formatTime(ms, true));
  };

  const swTick = () => {
    state.swFrame = 0;
    if (!state.swRunning) return;
    renderStopwatch(state.swElapsed + (performance.now() - state.swStart));
    // Nobody can see the stopwatch while the dialog is closed: stop drawing until it opens.
    if (modal.open) state.swFrame = requestAnimationFrame(swTick);
  };
  new MutationObserver(() => {
    if (modal.open && state.swRunning && !state.swFrame) swTick();
  }).observe(modal, { attributes: true, attributeFilter: ['open'] });

  swToggle?.addEventListener('click', () => {
    if (state.swRunning) {
      state.swElapsed += performance.now() - state.swStart;
      state.swRunning = false;
      cancelAnimationFrame(state.swFrame);
      state.swFrame = 0;
      swToggle.textContent = 'Resume';
    } else {
      notify({
        title: state.swElapsed ? 'Stopwatch resumed' : 'Stopwatch started',
        body: state.swElapsed ? `Continuing from ${formatTime(state.swElapsed, true)}` : 'Counting up from 00:00.00',
        kind: 'stopwatch',
        sound: false,
      });
      state.swStart = performance.now();
      state.swRunning = true;
      state.swFrame = requestAnimationFrame(swTick);
      swToggle.textContent = 'Pause';
    }
  });

  swLap?.addEventListener('click', () => {
    const total = state.swRunning
      ? state.swElapsed + (performance.now() - state.swStart)
      : state.swElapsed;
    if (total <= 0) return;
    const prevTotal = state.laps[state.laps.length - 1]?.total || 0;
    state.laps.push({ total, split: total - prevTotal });
    lapList.innerHTML = state.laps
      .map(
        (lap, idx) =>
          `<li><span>Lap ${idx + 1}</span><span>${formatTime(lap.split, true)} · ${formatTime(lap.total, true)}</span></li>`
      )
      .join('');
    lapList.scrollTop = lapList.scrollHeight;
  });

  swReset?.addEventListener('click', () => {
    state.swRunning = false;
    cancelAnimationFrame(state.swFrame);
    state.swFrame = 0;
    state.swElapsed = 0;
    state.laps = [];
    renderStopwatch(0);
    lapList.innerHTML = '';
    swToggle.textContent = 'Start';
  });

  // --- Pomodoro Timer ---
  const pomoDisplay = $('#pomo-display');
  const pomoStatus = $('#pomo-status');
  const pomoBar = $('#pomo-bar');
  const pomoToggle = $('#pomo-toggle');
  const pomoSkip = $('#pomo-skip');
  const pomoReset = $('#pomo-reset');
  const pomoSessionsEl = $('#pomo-sessions');
  const pomoAutoEl = $('#pomo-autostart');
  const pomoFocusIn = $('#pomo-focus-mins');
  const pomoShortIn = $('#pomo-short-mins');
  const pomoLongIn = $('#pomo-long-mins');
  const pomoPane = modal.querySelector('[data-clock-pane="pomodoro"]');

  const loadPomoPrefs = () => {
    try {
      const raw = JSON.parse(localStorage.getItem(accountKey('routine.pomo')) || '{}');
      return {
        focus: Math.max(1, Math.min(120, Number(raw.focus) || 25)),
        short: Math.max(1, Math.min(60, Number(raw.short) || 5)),
        long: Math.max(1, Math.min(90, Number(raw.long) || 15)),
        auto: Boolean(raw.auto),
        sessionsDate: raw.sessionsDate || localDateString(),
        sessions: raw.sessionsDate === localDateString() ? Number(raw.sessions) || 0 : 0,
      };
    } catch {
      return { focus: 25, short: 5, long: 15, auto: false, sessionsDate: localDateString(), sessions: 0 };
    }
  };

  const pomo = {
    ...loadPomoPrefs(),
    phase: 'focus',
    cycle: 1,
    totalMs: 25 * 60000,
    remainingMs: 25 * 60000,
    savedMs: 25 * 60000, // what remained when focus time was last saved
    endAt: 0,
    timeout: 0,
    session: null, // promise of the id the server gave this focus session, or of null
    subject: '', // "task:5" or "project:2": what the focus time is for
  };

  const savePomoPrefs = () => {
    localStorage.setItem(
      accountKey('routine.pomo'),
      JSON.stringify({
        focus: pomo.focus,
        short: pomo.short,
        long: pomo.long,
        auto: pomo.auto,
        sessionsDate: localDateString(),
        sessions: pomo.sessions,
      })
    );
  };

  if (pomoFocusIn) pomoFocusIn.value = String(pomo.focus);
  if (pomoShortIn) pomoShortIn.value = String(pomo.short);
  if (pomoLongIn) pomoLongIn.value = String(pomo.long);
  if (pomoAutoEl) pomoAutoEl.checked = pomo.auto;

  const phaseLabel = phase => (phase === 'focus' ? 'Focus' : phase === 'short' ? 'Short break' : 'Long break');

  const phaseDurationMs = phase => {
    const mins = phase === 'focus' ? pomo.focus : phase === 'short' ? pomo.short : pomo.long;
    return mins * 60000;
  };

  const refillPomo = () => {
    pomo.totalMs = pomo.remainingMs = pomo.savedMs = phaseDurationMs(pomo.phase);
  };

  // Focus time goes to the weekly review a minute at a time, so closing the app loses less than a minute.
  const saveFocus = () => {
    if (pomo.phase !== 'focus') return;
    const minutes = Math.floor((pomo.savedMs - pomo.remainingMs + 500) / 60000);
    if (minutes < 1) return;
    pomo.savedMs -= minutes * 60000;
    const date = localDateString();
    Promise.resolve(pomo.session)
      .then(session_id => api('/api/stats/focus', { method: 'POST', body: JSON.stringify({ date, minutes, session_id }) }))
      .then(() => emit('focus-changed'))
      .catch(() => {}); // only this minute is lost
  };

  const pomoSubject = $('#pomo-subject');

  /** A session begins with the first start of a focus phase; pausing and going on stay in it. */
  const beginSession = () => {
    if (pomo.phase !== 'focus' || pomo.session) return;
    const [kind, id] = pomo.subject.split(':');
    const body = { date: localDateString(), planned: Math.round(pomo.totalMs / 60000), ...(id && { [`${kind}_id`]: Number(id) }) };
    pomo.session = api('/api/focus', { method: 'POST', body: JSON.stringify(body) }).then(s => s.id, () => null);
    pomo.session.then(() => emit('focus-changed'));
    if (pomoSubject) pomoSubject.disabled = true;
  };

  const endSession = (status, options = {}) => {
    const { session } = pomo;
    if (!session) return;
    pomo.session = null;
    if (pomoSubject) pomoSubject.disabled = false;
    session.then(id => id && api(`/api/focus/${id}`, { method: 'PATCH', body: JSON.stringify({ status }), ...options }))
      .catch(() => {}) // the server closes it as interrupted when the next one begins
      .then(() => emit('focus-changed'));
  };
  window.addEventListener('pagehide', () => endSession('interrupted', { keepalive: true }));

  let subjectSeq = 0;
  const loadSubjects = async () => {
    if (!pomoSubject) return;
    const mine = ++subjectSeq;
    const options = await api('/api/tasks/options').catch(() => null);
    if (!options || mine !== subjectSeq) return;
    const group = (label, kind, rows) => (rows.length ? `<optgroup label="${label}">${rows.map(r => `<option value="${kind}:${r.id}">${escapeHtml(r.title)}</option>`).join('')}</optgroup>` : '');
    pomoSubject.innerHTML = `<option value="">Nothing in particular</option>${group('Tasks', 'task', options.tasks)}${group('Projects', 'project', options.projects)}`;
    pomoSubject.value = pomo.subject;
    if (pomoSubject.value !== pomo.subject && !pomo.session) pomoSubject.value = pomo.subject = ''; // it was finished or deleted
  };
  pomoSubject?.addEventListener('change', () => { pomo.subject = pomoSubject.value; });

  let lastDispatchedSec = -1;
  const emitPomoState = (force = false) => {
    const sec = Math.ceil(pomo.remainingMs / 1000);
    const running = Boolean(pomo.timeout);
    if (!force && running && sec === lastDispatchedSec) return;
    lastDispatchedSec = sec;
    document.dispatchEvent(
      new CustomEvent('routine:pomo-updated', {
        detail: {
          phase: pomo.phase,
          cycle: pomo.cycle,
          sessions: pomo.sessions,
          running,
          remainingMs: pomo.remainingMs,
          subject: pomo.subject ? pomoSubject?.selectedOptions[0]?.textContent : '',
        },
      })
    );
  };

  let renderedPhase = '';
  const renderPomo = (forceEmit = false) => {
    if (!pomoDisplay) return;
    if (pomo.sessionsDate !== localDateString()) {
      // The app stayed open past midnight: start today's count at zero.
      pomo.sessionsDate = localDateString();
      pomo.sessions = 0;
    }
    setText(pomoDisplay, formatTime(pomo.remainingMs, false));
    setText(pomoStatus, `${phaseLabel(pomo.phase)} · Cycle ${pomo.cycle}/4`);
    setText(pomoSessionsEl, `Completed today: ${pomo.sessions}`);
    setTimeBar(pomoBar, 1 - pomo.remainingMs / pomo.totalMs);
    if (renderedPhase !== pomo.phase) {
      renderedPhase = pomo.phase;
      pomoPane?.setAttribute('data-phase', pomo.phase);
      modal.querySelectorAll('[data-pomo-phase]').forEach(btn => {
        btn.classList.toggle('is-active', btn.dataset.pomoPhase === pomo.phase);
      });
    }
    emitPomoState(forceEmit);
  };

  const stopPomoLoops = () => {
    clearTimeout(pomo.timeout);
    pomo.timeout = 0;
  };

  const setPomoPhase = (phase, stopRunning = true) => {
    endSession('interrupted'); // one that ran to its end was closed before
    if (stopRunning) {
      stopPomoLoops();
      pomo.endAt = 0;
      if (pomoToggle) pomoToggle.textContent = 'Start';
    }
    pomo.phase = phase;
    refillPomo();
    renderPomo();
  };

  /** Use a new length at once, unless the phase is running. One that is paused only starts over when its own length changed. */
  const applyPomoLengths = () => {
    if (!pomo.timeout && pomo.totalMs !== phaseDurationMs(pomo.phase)) setPomoPhase(pomo.phase);
  };

  const advancePomoPhase = completedNaturally => {
    if (pomo.phase === 'focus') {
      if (completedNaturally) {
        endSession('completed');
        renderPomo(); // rolls the count over first when midnight has passed
        pomo.sessions += 1;
        savePomoPrefs();
      }
      const nextPhase = pomo.cycle >= 4 ? 'long' : 'short';
      setPomoPhase(nextPhase, true);
    } else {
      pomo.cycle = pomo.phase === 'long' ? 1 : (pomo.cycle % 4) + 1;
      setPomoPhase('focus', true);
    }
  };

  const pomoTick = () => {
    pomo.timeout = 0;
    if (!pomo.endAt) return;
    pomo.remainingMs = Math.max(0, pomo.endAt - performance.now());
    saveFocus();
    if (pomo.remainingMs > 0) {
      pomo.timeout = setTimeout(pomoTick, untilNextSecond(pomo.remainingMs));
      renderPomo();
      return;
    }
    renderPomo();
    stopPomoLoops();
    pomo.endAt = 0;
    const finishedLabel = phaseLabel(pomo.phase);
    playAlarmChime();
    notify({
      title: `Pomodoro: ${finishedLabel} finished`,
      body: pomo.phase === 'focus' ? 'Time for a break.' : 'Time to focus again.',
      kind: 'timer',
      sound: false,
    });
    navigator.vibrate?.([180, 90, 180]);
    advancePomoPhase(true);
    if (pomo.auto) {
      beginSession();
      pomo.endAt = performance.now() + pomo.remainingMs;
      if (pomoToggle) pomoToggle.textContent = 'Pause';
      pomoTick();
    }
  };

  pomoToggle?.addEventListener('click', () => {
    if (pomo.timeout) {
      pomo.remainingMs = Math.max(0, pomo.endAt - performance.now());
      stopPomoLoops();
      pomo.endAt = 0;
      pomoToggle.textContent = 'Resume';
      renderPomo(true);
      return;
    }
    if (pomo.remainingMs <= 0) refillPomo();
    allowNotifications();
    beginSession();
    pomo.endAt = performance.now() + pomo.remainingMs;
    pomoToggle.textContent = 'Pause';
    pomoTick();
  });

  pomoSkip?.addEventListener('click', () => {
    advancePomoPhase(false);
  });

  pomoReset?.addEventListener('click', () => {
    setPomoPhase(pomo.phase, true);
  });

  pomoAutoEl?.addEventListener('change', () => {
    pomo.auto = pomoAutoEl.checked;
    savePomoPrefs();
  });

  pomoPane?.querySelector('.pomo-durations')?.addEventListener('input', () => {
    pomo.focus = Math.max(1, Math.min(120, Number(pomoFocusIn?.value) || 25));
    pomo.short = Math.max(1, Math.min(60, Number(pomoShortIn?.value) || 5));
    pomo.long = Math.max(1, Math.min(90, Number(pomoLongIn?.value) || 15));
    savePomoPrefs();
    applyPomoLengths();
  });

  setPomoPhase('focus', true);

  document.addEventListener('routine:pomo-prefs-changed', () => {
    const next = loadPomoPrefs();
    pomo.focus = next.focus;
    pomo.short = next.short;
    pomo.long = next.long;
    pomo.auto = next.auto;
    if (pomoFocusIn) pomoFocusIn.value = String(pomo.focus);
    if (pomoShortIn) pomoShortIn.value = String(pomo.short);
    if (pomoLongIn) pomoLongIn.value = String(pomo.long);
    if (pomoAutoEl) pomoAutoEl.checked = pomo.auto;
    applyPomoLengths();
  });
  document.addEventListener('routine:day-changed', () => renderPomo(true)); // the count of today starts at zero

  document.addEventListener('routine:open-pomo', ({ detail }) => {
    const wanted = detail?.task_id ? `task:${detail.task_id}` : detail?.project_id ? `project:${detail.project_id}` : null;
    if (wanted && !pomo.session) pomo.subject = wanted;
    loadSubjects();
    modal.querySelectorAll('[data-clock-tab]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.clockTab === 'pomodoro');
    });
    modal.querySelectorAll('[data-clock-pane]').forEach(pane => {
      pane.classList.toggle('is-active', pane.dataset.clockPane === 'pomodoro');
    });
    openModal('clock-modal');
  });

  modal.addEventListener('click', event => {
    const tab = event.target.closest('[data-clock-tab]');
    if (tab) {
      modal.querySelectorAll('[data-clock-tab]').forEach(btn => {
        btn.classList.toggle('is-active', btn === tab);
      });
      modal.querySelectorAll('[data-clock-pane]').forEach(pane => {
        pane.classList.toggle('is-active', pane.dataset.clockPane === tab.dataset.clockTab);
      });
      if (tab.dataset.clockTab === 'pomodoro') loadSubjects();
      return;
    }

    const pomoPhaseBtn = event.target.closest('[data-pomo-phase]');
    if (pomoPhaseBtn) {
      setPomoPhase(pomoPhaseBtn.dataset.pomoPhase, true);
      return;
    }

    const fsBtn = event.target.closest('[data-action="fullscreen-clock"]');
    if (fsBtn) {
      const full = modal.classList.toggle('fullscreen');
      fsBtn.textContent = full ? 'Exit full screen' : 'Full screen';
      return;
    }

    const preset = event.target.closest('[data-timer-preset]');
    if (preset) {
      stopTimerLoops();
      state.timerEnd = 0;
      timerToggle.textContent = 'Start';
      timerHours.value = '00';
      timerMinutes.value = String(preset.dataset.timerPreset).padStart(2, '0');
      timerSeconds.value = '00';
      setTimerFromInputs();
    }
  });
}
