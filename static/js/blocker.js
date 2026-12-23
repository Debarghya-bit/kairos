import { api } from './api.js';
import { BLOCKER_APPS } from './blocker-apps.js';
import { formatTime, setTimeBar } from './clock.js';

/** Website blocker: the server does the blocking and the timing, this only shows and controls it. */
export function initBlocker() {
  const form = document.querySelector('#blocker-form');
  if (!form) return;
  const fields = form.querySelector('fieldset');
  const appsEl = form.querySelector('#blocker-apps');
  const sites = form.querySelector('#blocker-sites');
  const minutes = form.querySelector('#blocker-minutes');
  const startBtn = form.querySelector('#blocker-start');
  const pauseBtn = form.querySelector('#blocker-pause');
  const stopBtn = form.querySelector('#blocker-stop');
  const statusEl = form.querySelector('#blocker-status');
  const bar = form.querySelector('#blocker-bar');
  const errorEl = form.querySelector('#blocker-error');
  const launch = document.querySelector('.sidebar-tools [data-modal="blocker"]');
  let state = { active: false, paused: false };
  let endsAt = 0;
  let ticker = 0;

  appsEl.innerHTML = BLOCKER_APPS.map(([name, brand, domains, icon], i) => `
    <label class="blocker-app" style="--brand: ${brand || 'var(--ink)'}" title="${domains.join(', ')}">
      <input type="checkbox" value="${i}">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="${icon}"/></svg>
      <span>${name}</span>
    </label>`).join('');
  const boxes = [...appsEl.querySelectorAll('input')];

  const setError = message => {
    errorEl.textContent = message;
    errorEl.hidden = !message;
  };

  const showTime = () => {
    const left = state.paused ? state.remaining * 1000 : endsAt - Date.now();
    const timed = state.remaining !== null;
    if (timed && left <= 0) {
      clearInterval(ticker);
      request('');
      return;
    }
    const time = timed ? formatTime(left) : '';
    if (state.paused) statusEl.textContent = time ? `Paused with ${time} left` : 'Blocking is paused';
    else statusEl.textContent = time ? `Blocking for another ${time}` : 'Blocking until you stop it';
    launch.querySelector('.nav-text').textContent = state.paused ? 'Blocking paused' : time ? `Blocking ${time}` : 'Blocking on';
    bar.hidden = !timed;
    if (timed) setTimeBar(bar, 1 - left / (state.total * 1000));
  };

  const render = next => {
    state = next;
    const on = state.active || state.paused;
    clearInterval(ticker);
    fields.disabled = on;
    startBtn.hidden = on;
    pauseBtn.hidden = stopBtn.hidden = !on;
    pauseBtn.textContent = state.paused ? 'Resume' : 'Pause';
    form.classList.toggle('is-paused', state.paused);
    launch.classList.toggle('is-active', on);
    endsAt = Date.now() + state.remaining * 1000;
    if (on) {
      showTime();
      if (state.active && state.remaining !== null) ticker = setInterval(showTime, 1000);
    } else {
      bar.hidden = true;
      statusEl.textContent = 'Blocking is off';
      launch.querySelector('.nav-text').textContent = 'Website blocker';
    }
  };

  const request = async (path, options) => {
    try {
      const next = await api(`/api/blocker${path}`, options);
      setError('');
      render(next);
      return next;
    } catch (err) {
      setError(err.message);
      return null;
    }
  };

  const showSites = next => {
    if (!next) return;
    boxes.forEach((box, i) => { box.checked = next.sites.includes(BLOCKER_APPS[i][2][0]); });
    const known = new Set(BLOCKER_APPS.flatMap(([, , domains], i) => (boxes[i].checked ? domains : [])));
    sites.value = next.sites.filter(site => !known.has(site)).join('\n');
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    startBtn.disabled = true;
    const body = JSON.stringify({
      sites: [...boxes.flatMap((box, i) => (box.checked ? BLOCKER_APPS[i][2] : [])), ...sites.value.split(/[\s,]+/)],
      minutes: minutes.value ? Number(minutes.value) : null,
    });
    const next = await request('/start', { method: 'POST', body });
    startBtn.disabled = false;
    showSites(next);
    if (next) pauseBtn.focus();
  });

  pauseBtn.addEventListener('click', () => request(state.paused ? '/resume' : '/pause', { method: 'POST' }));

  stopBtn.addEventListener('click', async () => {
    if (await request('/stop', { method: 'POST' })) startBtn.focus();
  });

  form.addEventListener('click', event => {
    const preset = event.target.closest('[data-block-minutes]');
    if (preset) minutes.value = preset.dataset.blockMinutes;
  });

  document.addEventListener('click', event => {
    if (event.target.closest('[data-modal="blocker"]')) request('');
  });
  // The tray menu can pause and resume it too.
  window.addEventListener('focus', () => { if (state.active || state.paused) request(''); });

  request('').then(showSites);
}
