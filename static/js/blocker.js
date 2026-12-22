import { api } from './api.js';
import { formatTime } from './clock.js';

/** Website blocker: the server does the blocking and the timing, this only shows and controls it. */
export function initBlocker() {
  const form = document.querySelector('#blocker-form');
  if (!form) return;
  const fields = form.querySelector('fieldset');
  const sites = form.querySelector('#blocker-sites');
  const minutes = form.querySelector('#blocker-minutes');
  const startBtn = form.querySelector('#blocker-start');
  const stopBtn = form.querySelector('#blocker-stop');
  const statusEl = form.querySelector('#blocker-status');
  const errorEl = form.querySelector('#blocker-error');
  const launch = document.querySelector('.sidebar-tools [data-modal="blocker"]');
  let endsAt = 0;
  let ticker = 0;

  const setError = message => {
    errorEl.textContent = message;
    errorEl.hidden = !message;
  };

  const showTime = () => {
    const left = endsAt - Date.now();
    if (endsAt && left <= 0) {
      clearInterval(ticker);
      request('');
      return;
    }
    const time = endsAt ? formatTime(left) : '';
    statusEl.textContent = time ? `Blocking for another ${time}` : 'Blocking until you stop it';
    launch.querySelector('.nav-text').textContent = time ? `Blocking ${time}` : 'Blocking on';
  };

  const render = state => {
    clearInterval(ticker);
    fields.disabled = state.active;
    startBtn.hidden = state.active;
    stopBtn.hidden = !state.active;
    launch.classList.toggle('is-active', state.active);
    endsAt = state.remaining === null ? 0 : Date.now() + state.remaining * 1000;
    if (state.active) {
      showTime();
      if (endsAt) ticker = setInterval(showTime, 1000);
    } else {
      statusEl.textContent = 'Blocking is off';
      launch.querySelector('.nav-text').textContent = 'Website blocker';
    }
  };

  const request = async (path, options) => {
    try {
      const state = await api(`/api/blocker${path}`, options);
      setError('');
      render(state);
      return state;
    } catch (err) {
      setError(err.message);
      return null;
    }
  };

  const showSites = state => {
    if (state) sites.value = state.sites.join('\n');
  };

  form.addEventListener('submit', async event => {
    event.preventDefault();
    startBtn.disabled = true;
    const body = JSON.stringify({
      sites: sites.value.split(/[\s,]+/),
      minutes: minutes.value ? Number(minutes.value) : null,
    });
    const state = await request('/start', { method: 'POST', body });
    startBtn.disabled = false;
    showSites(state);
    if (state) stopBtn.focus();
  });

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

  request('').then(showSites);
}
