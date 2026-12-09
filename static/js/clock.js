import { accountKey } from './account-storage.js';
import { openModal } from './modal.js';

function playAlarmChime() {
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
    timerFrame: 0,
    timerBgInterval: 0,
    swStart: 0,
    swElapsed: 0,
    swFrame: 0,
    laps: [],
  };

  const updateClock = () => {
    const date = new Date();
    const fmt = document.documentElement.dataset.clockFormat || 'auto';
    const hour12Opt = fmt === '12h' ? true : fmt === '24h' ? false : undefined;
    clockDisplay.textContent = date.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      ...(hour12Opt !== undefined ? { hour12: hour12Opt } : {}),
    });
    largeClock.textContent = date.toLocaleTimeString([], {
      hour12: hour12Opt !== undefined ? hour12Opt : false,
    });
    clockDate.textContent = date.toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'long',
      day: 'numeric',
    });
  };
  updateClock();
  // No point re-formatting three date strings every second while the window is hidden.
  setInterval(() => { if (!document.hidden) updateClock(); }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) updateClock(); });
  document.addEventListener('routine:clock-prefs-changed', updateClock);

  const timerHours = $('#timer-hours');
  const timerMinutes = $('#timer-minutes');
  const timerSeconds = $('#timer-seconds');
  const timerDisplay = $('#timer-display');
  const timerToggle = $('#timer-toggle');
  const timerReset = $('#timer-reset');

  const renderTimer = ms => {
    timerDisplay.textContent = formatTime(ms, false);
  };

  const setTimerFromInputs = () => {
    const h = Math.max(0, Number(timerHours.value) || 0);
    const m = Math.max(0, Number(timerMinutes.value) || 0);
    const s = Math.max(0, Number(timerSeconds.value) || 0);
    state.remaining = (h * 3600 + m * 60 + s) * 1000;
    renderTimer(state.remaining);
  };
  setTimerFromInputs();

  modal.querySelector('.timer-inputs')?.addEventListener('input', () => {
    if (!state.timerFrame) {
      setTimerFromInputs();
      timerToggle.textContent = 'Start';
    }
  });

  const stopTimerLoops = () => {
    cancelAnimationFrame(state.timerFrame);
    state.timerFrame = 0;
    clearInterval(state.timerBgInterval);
    state.timerBgInterval = 0;
  };

  const timerTick = () => {
    if (!state.timerEnd) return;
    state.remaining = Math.max(0, state.timerEnd - performance.now());
    renderTimer(state.remaining);
    if (state.remaining > 0) {
      if (!document.hidden) state.timerFrame = requestAnimationFrame(timerTick);
    } else {
      stopTimerLoops();
      state.timerEnd = 0;
      timerToggle.textContent = 'Start';
      playAlarmChime();
      navigator.vibrate?.([180, 90, 180]);
      if (window.Notification?.permission === 'granted') {
        new Notification('Routine timer finished');
      }
    }
  };

  timerToggle?.addEventListener('click', async () => {
    if (state.timerFrame || state.timerBgInterval) {
      state.remaining = Math.max(0, state.timerEnd - performance.now());
      stopTimerLoops();
      state.timerEnd = 0;
      timerToggle.textContent = 'Resume';
      return;
    }
    if (state.remaining <= 0) setTimerFromInputs();
    if (state.remaining <= 0) return;
    if (window.Notification?.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    state.timerEnd = performance.now() + state.remaining;
    timerToggle.textContent = 'Pause';
    state.timerBgInterval = setInterval(() => {
      if (state.timerEnd && !state.timerFrame) timerTick();
    }, 500);
    timerTick();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.timerEnd && !state.timerFrame) timerTick();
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
    swDisplay.textContent = formatTime(ms, true);
  };

  const swTick = () => {
    renderStopwatch(state.swElapsed + (performance.now() - state.swStart));
    state.swFrame = requestAnimationFrame(swTick);
  };

  swToggle?.addEventListener('click', () => {
    if (state.swFrame) {
      state.swElapsed += performance.now() - state.swStart;
      cancelAnimationFrame(state.swFrame);
      state.swFrame = 0;
      swToggle.textContent = 'Resume';
    } else {
      state.swStart = performance.now();
      state.swFrame = requestAnimationFrame(swTick);
      swToggle.textContent = 'Pause';
    }
  });

  swLap?.addEventListener('click', () => {
    const total = state.swFrame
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
  const pomoRing = $('#pomo-ring-progress');
  const pomoToggle = $('#pomo-toggle');
  const pomoSkip = $('#pomo-skip');
  const pomoReset = $('#pomo-reset');
  const pomoSessionsEl = $('#pomo-sessions');
  const pomoAutoEl = $('#pomo-autostart');
  const pomoFocusIn = $('#pomo-focus-mins');
  const pomoShortIn = $('#pomo-short-mins');
  const pomoLongIn = $('#pomo-long-mins');
  const pomoPane = modal.querySelector('[data-clock-pane="pomodoro"]');
  const RING_CIRCUMFERENCE = 2 * Math.PI * 78;

  const todayKey = () => {
    const d = new Date();
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  };

  const loadPomoPrefs = () => {
    try {
      const raw = JSON.parse(localStorage.getItem(accountKey('routine.pomo')) || '{}');
      return {
        focus: Math.max(1, Math.min(120, Number(raw.focus) || 25)),
        short: Math.max(1, Math.min(60, Number(raw.short) || 5)),
        long: Math.max(1, Math.min(90, Number(raw.long) || 15)),
        auto: Boolean(raw.auto),
        sessionsDate: raw.sessionsDate || todayKey(),
        sessions: raw.sessionsDate === todayKey() ? Number(raw.sessions) || 0 : 0,
      };
    } catch {
      return { focus: 25, short: 5, long: 15, auto: false, sessionsDate: todayKey(), sessions: 0 };
    }
  };

  const pomo = {
    ...loadPomoPrefs(),
    phase: 'focus',
    cycle: 1,
    totalMs: 25 * 60000,
    remainingMs: 25 * 60000,
    endAt: 0,
    frame: 0,
    bgInterval: 0,
  };

  const savePomoPrefs = () => {
    localStorage.setItem(
      accountKey('routine.pomo'),
      JSON.stringify({
        focus: pomo.focus,
        short: pomo.short,
        long: pomo.long,
        auto: pomo.auto,
        sessionsDate: todayKey(),
        sessions: pomo.sessions,
      })
    );
  };

  if (pomoFocusIn) pomoFocusIn.value = String(pomo.focus);
  if (pomoShortIn) pomoShortIn.value = String(pomo.short);
  if (pomoLongIn) pomoLongIn.value = String(pomo.long);
  if (pomoAutoEl) pomoAutoEl.checked = pomo.auto;
  if (pomoRing) {
    pomoRing.style.strokeDasharray = String(RING_CIRCUMFERENCE);
  }

  const phaseLabel = phase => (phase === 'focus' ? 'Focus' : phase === 'short' ? 'Short break' : 'Long break');

  const phaseDurationMs = phase => {
    const mins = phase === 'focus' ? pomo.focus : phase === 'short' ? pomo.short : pomo.long;
    return mins * 60000;
  };

  let lastDispatchedSec = -1;
  const emitPomoState = (force = false) => {
    const sec = Math.ceil(pomo.remainingMs / 1000);
    const running = Boolean(pomo.frame || pomo.bgInterval);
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
        },
      })
    );
  };

  const renderPomo = (forceEmit = false) => {
    if (!pomoDisplay) return;
    pomoDisplay.textContent = formatTime(pomo.remainingMs, false);
    const label = `${phaseLabel(pomo.phase)} · Cycle ${pomo.cycle}/4`;
    if (pomoStatus) pomoStatus.textContent = label;
    if (pomoSessionsEl) pomoSessionsEl.textContent = `Completed today: ${pomo.sessions}`;
    if (pomoRing) {
      const ratio = pomo.totalMs > 0 ? Math.max(0, Math.min(1, pomo.remainingMs / pomo.totalMs)) : 0;
      pomoRing.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - ratio));
    }
    pomoPane?.setAttribute('data-phase', pomo.phase);
    modal.querySelectorAll('[data-pomo-phase]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.pomoPhase === pomo.phase);
    });
    emitPomoState(forceEmit);
  };

  const stopPomoLoops = () => {
    cancelAnimationFrame(pomo.frame);
    pomo.frame = 0;
    clearInterval(pomo.bgInterval);
    pomo.bgInterval = 0;
  };

  const setPomoPhase = (phase, stopRunning = true) => {
    if (stopRunning) {
      stopPomoLoops();
      pomo.endAt = 0;
      if (pomoToggle) pomoToggle.textContent = 'Start';
    }
    pomo.phase = phase;
    pomo.totalMs = phaseDurationMs(phase);
    pomo.remainingMs = pomo.totalMs;
    renderPomo();
  };

  const advancePomoPhase = completedNaturally => {
    if (pomo.phase === 'focus') {
      if (completedNaturally) {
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
    if (!pomo.endAt) return;
    pomo.remainingMs = Math.max(0, pomo.endAt - performance.now());
    renderPomo();
    if (pomo.remainingMs > 0) {
      if (!document.hidden) pomo.frame = requestAnimationFrame(pomoTick);
      return;
    }
    stopPomoLoops();
    pomo.endAt = 0;
    const finishedLabel = phaseLabel(pomo.phase);
    playAlarmChime();
    navigator.vibrate?.([180, 90, 180]);
    if (window.Notification?.permission === 'granted') {
      new Notification(`Pomodoro ${finishedLabel} finished`);
    }
    advancePomoPhase(true);
    if (pomo.auto) {
      pomo.endAt = performance.now() + pomo.remainingMs;
      if (pomoToggle) pomoToggle.textContent = 'Pause';
      pomo.bgInterval = setInterval(() => {
        if (pomo.endAt && !pomo.frame) pomoTick();
      }, 500);
      pomoTick();
    }
  };

  pomoToggle?.addEventListener('click', () => {
    if (pomo.frame || pomo.bgInterval) {
      pomo.remainingMs = Math.max(0, pomo.endAt - performance.now());
      stopPomoLoops();
      pomo.endAt = 0;
      pomoToggle.textContent = 'Resume';
      renderPomo(true);
      return;
    }
    if (pomo.remainingMs <= 0) {
      pomo.totalMs = phaseDurationMs(pomo.phase);
      pomo.remainingMs = pomo.totalMs;
    }
    if (window.Notification?.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    pomo.endAt = performance.now() + pomo.remainingMs;
    pomoToggle.textContent = 'Pause';
    pomo.bgInterval = setInterval(() => {
      if (pomo.endAt && !pomo.frame) pomoTick();
    }, 500);
    pomoTick();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && pomo.endAt && !pomo.frame) pomoTick();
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
    if (!pomo.frame && !pomo.bgInterval) {
      pomo.totalMs = phaseDurationMs(pomo.phase);
      pomo.remainingMs = pomo.totalMs;
      renderPomo();
    }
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
    if (!pomo.frame && !pomo.bgInterval) {
      pomo.totalMs = phaseDurationMs(pomo.phase);
      pomo.remainingMs = pomo.totalMs;
      renderPomo(true);
    }
  });

  document.addEventListener('routine:open-pomo', () => {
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
