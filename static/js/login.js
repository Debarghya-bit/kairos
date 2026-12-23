import { applyPrefs, getPrefs } from './prefs.js';
import { bindPrefs, settingsMarkup } from './settings.js';
import { initLoginAnimation } from './sprite-anim.js';

applyPrefs(getPrefs(), false);
initLoginAnimation(document.querySelector('.auth-intro .wordmark'));

const card = document.querySelector('.auth-card');
const popover = document.querySelector('#appearance-popover');
const loginForm = document.querySelector('#login-form');
const signupForm = document.querySelector('#signup-form');
const unlockForm = document.querySelector('#unlock-form');
const lockBanner = document.querySelector('#lockout-banner');
const lockRemainingEl = document.querySelector('#lockout-remaining');
const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || '';
const loginUrl = card?.dataset.loginUrl || '/login';
const forgetUrl = card?.dataset.forgetUrl || '/login/forget';

// Tell any open app tabs that they are on the login screen now (e.g. after
// logout in one tab, the others stop showing account data).
try {
  new BroadcastChannel('routine-session').postMessage({ type: 'signed-out' });
} catch {}

/* ------------------------------------------------------------------ modes */

let mode = card?.dataset.initialMode || 'login';

const MODE_TITLES = {
  accounts: 'Choose an account',
  unlock: 'Sign in',
  login: 'Sign in',
  signup: 'Create account',
};

function setMode(next, { focus = true } = {}) {
  if (next === 'accounts' && !document.querySelector('#account-picker')) next = 'login';
  // A flash message belongs to the screen it was shown on.
  if (next !== mode) document.querySelectorAll('.auth-card > .flash').forEach(el => el.remove());
  mode = next;
  const title = document.querySelector('#auth-title');
  if (title) title.textContent = MODE_TITLES[mode] || 'Sign in';
  document.querySelectorAll('[data-auth-panel]').forEach(el => {
    el.hidden = !el.dataset.authPanel.split(' ').includes(mode);
  });
  document.querySelectorAll('[data-auth-tab]').forEach(btn => {
    const selected = btn.dataset.authTab === mode;
    btn.classList.toggle('is-active', selected);
    btn.setAttribute('aria-selected', String(selected));
  });
  if (mode !== 'unlock' && unlockForm) unlockForm.elements.password.value = '';
  refreshLockUI();
  if (!focus) return;
  const target = {
    accounts: '.account-tile',
    unlock: '#unlock-password',
    login: '#login-form [name="username"]',
    signup: '#signup-form [name="username"]',
  }[mode];
  const el = document.querySelector(target);
  if (el && !el.disabled) el.focus();
}

function selectAccount(username) {
  if (!unlockForm) return;
  unlockForm.elements.username.value = username;
  document.querySelector('#unlock-name').textContent = username;
  document.querySelector('#unlock-avatar').textContent = username.charAt(0).toUpperCase();
  unlockForm.querySelector('.field-error').textContent = '';
  setMode('unlock');
}

/* ------------------------------------------------------------- lockout UI */

// Server-provided lock deadlines (ms timestamps). The server enforces the lock;
// this only mirrors it so the user sees a countdown and the button is disabled.
let deviceLockUntil = 0;
const accountLockUntil = new Map();
let lockTimer = 0;

function setDeviceLock(seconds) {
  if (seconds > 0) deviceLockUntil = Math.max(deviceLockUntil, Date.now() + seconds * 1000);
}

function currentUsername() {
  if (mode === 'unlock') return unlockForm?.elements.username.value || '';
  if (mode === 'login') return loginForm?.elements.username.value.trim() || '';
  return '';
}

function lockRemainingMs() {
  const name = currentUsername().toLowerCase();
  const acct = name ? accountLockUntil.get(name) || 0 : 0;
  return Math.max(0, Math.max(deviceLockUntil, acct) - Date.now());
}

function formatRemaining(ms) {
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function refreshLockUI() {
  const remaining = mode === 'signup' || mode === 'accounts' ? Math.max(0, deviceLockUntil - Date.now()) : lockRemainingMs();
  const locked = remaining > 0;
  if (lockBanner) {
    lockBanner.hidden = !locked;
    if (locked && lockRemainingEl) lockRemainingEl.textContent = formatRemaining(remaining);
  }
  document.querySelectorAll('[data-signin-submit]').forEach(btn => {
    btn.disabled = locked;
    btn.setAttribute('aria-disabled', String(locked));
  });
  [unlockForm?.elements.password, loginForm?.elements.password].forEach(input => {
    if (input) input.disabled = locked;
  });
  document.querySelectorAll('.account-tile').forEach(tile => {
    const until = Math.max(deviceLockUntil, accountLockUntil.get(tile.dataset.account.toLowerCase()) || 0);
    const hint = tile.querySelector('.account-hint');
    const left = until - Date.now();
    if (hint) hint.textContent = left > 0 ? `Locked · ${formatRemaining(left)}` : 'Password required';
    tile.classList.toggle('is-locked', left > 0);
  });
  if (!locked) {
    // Lock just expired: restore a clean form.
    document.querySelectorAll('.field-error[data-lock-message]').forEach(el => {
      el.textContent = '';
      delete el.dataset.lockMessage;
    });
  }
  const anyLock = deviceLockUntil > Date.now() || [...accountLockUntil.values()].some(t => t > Date.now());
  if (anyLock && !lockTimer) {
    lockTimer = window.setInterval(refreshLockUI, 250);
  } else if (!anyLock && lockTimer) {
    window.clearInterval(lockTimer);
    lockTimer = 0;
  }
}

/* ------------------------------------------------------------- sign in */

async function submitSignIn(form) {
  const errEl = form.querySelector('.field-error');
  const username = form.elements.username.value.trim();
  const password = form.elements.password.value;
  if (!username || !password) {
    errEl.textContent = form === unlockForm ? 'Enter your password.' : 'Enter both your username and password.';
    return;
  }
  if (lockRemainingMs() > 0) {
    refreshLockUI();
    return;
  }
  const submitBtn = form.querySelector('[data-signin-submit]');
  submitBtn.disabled = true;
  errEl.textContent = '';
  const body = new FormData(form);
  // Clear the password from the DOM as soon as it has been captured for sending.
  form.elements.password.value = '';
  let response;
  let data = null;
  try {
    response = await fetch(loginUrl, {
      method: 'POST',
      body,
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-CSRFToken': csrfToken },
      redirect: 'manual',
    });
    if (response.headers.get('content-type')?.includes('application/json')) data = await response.json();
  } catch {
    errEl.textContent = 'Could not reach Kairos. Check that the app is running and try again.';
    submitBtn.disabled = false;
    return;
  }
  if (response.ok && data?.ok) {
    try {
      new BroadcastChannel('routine-session').postMessage({ type: 'signed-in' });
    } catch {}
    window.location.assign(data.redirect || '/');
    return;
  }
  submitBtn.disabled = false;
  if (data?.locked) {
    const until = Date.now() + Number(data.retry_after || 0) * 1000;
    accountLockUntil.set(username.toLowerCase(), until);
    deviceLockUntil = Math.max(deviceLockUntil, until);
    errEl.textContent = data.error || '';
    errEl.dataset.lockMessage = '1';
  } else if (data?.error) {
    errEl.textContent = data.error;
  } else if (response.status === 429) {
    errEl.textContent = 'Too many requests. Wait a minute and try again.';
  } else if (response.status === 400) {
    errEl.textContent = 'This page expired. Reload it and try again.';
  } else {
    errEl.textContent = 'Something went wrong. Please try again.';
  }
  refreshLockUI();
  form.elements.password.focus();
}

/* ------------------------------------------------------- forget account */

async function forgetAccount(username) {
  const body = new FormData();
  body.append('csrf_token', csrfToken);
  body.append('username', username);
  try {
    const response = await fetch(forgetUrl, {
      method: 'POST',
      body,
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-CSRFToken': csrfToken },
    });
    if (!response.ok) return;
  } catch {
    return;
  }
  document.querySelector(`[data-account-row="${CSS.escape(username)}"]`)?.remove();
  if (!document.querySelector('.account-row')) {
    document.querySelector('#account-picker')?.remove();
    document.querySelector('.back-to-accounts')?.remove();
    setMode('login');
  } else {
    document.querySelector('.account-tile')?.focus();
  }
}

/* --------------------------------------------------------------- events */

function setAppearanceOpen(open) {
  if (!popover) return;
  popover.hidden = !open;
  document.querySelector('[data-action="toggle-appearance"]')?.setAttribute('aria-expanded', String(open));
}

function toggleAppearance() {
  if (!popover) return;
  setAppearanceOpen(popover.hidden);
  if (!popover.hidden) {
    popover.innerHTML = settingsMarkup(getPrefs(), { compact: true });
    bindPrefs(popover);
  }
}

document.addEventListener('click', event => {
  if (event.target.closest('[data-action="toggle-appearance"]')) {
    toggleAppearance();
    return;
  }

  if (popover && !popover.hidden && !event.target.closest('#appearance-popover')) {
    setAppearanceOpen(false);
  }

  const forget = event.target.closest('[data-forget]');
  if (forget) {
    forgetAccount(forget.dataset.forget);
    return;
  }

  const tile = event.target.closest('[data-account]');
  if (tile) {
    selectAccount(tile.dataset.account);
    return;
  }

  const modeBtn = event.target.closest('[data-auth-mode]');
  if (modeBtn) {
    setMode(modeBtn.dataset.authMode);
    return;
  }

  const tab = event.target.closest('[data-auth-tab]');
  if (tab) {
    setMode(tab.dataset.authTab);
    return;
  }

  const pwBtn = event.target.closest('[data-password]');
  if (pwBtn) {
    const input = document.querySelector(`#${pwBtn.dataset.password}`);
    if (!input) return;
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    pwBtn.textContent = showing ? 'Show' : 'Hide';
    pwBtn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  }
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && popover && !popover.hidden) {
    setAppearanceOpen(false);
    document.querySelector('[data-action="toggle-appearance"]')?.focus();
  } else if (event.key === 'Escape' && mode === 'unlock') {
    setMode('accounts');
  }
});

loginForm?.addEventListener('submit', event => {
  event.preventDefault();
  submitSignIn(loginForm);
});

unlockForm?.addEventListener('submit', event => {
  event.preventDefault();
  submitSignIn(unlockForm);
});

loginForm?.elements.username.addEventListener('input', refreshLockUI);

signupForm?.addEventListener('submit', event => {
  const errEl = signupForm.querySelector('.field-error');
  const username = signupForm.elements.username.value.trim();
  const password = signupForm.elements.password.value;
  const confirm = signupForm.elements.confirm_password.value;
  const gender = signupForm.elements.gender?.value;
  let message = '';
  if (!username || !password || !confirm) {
    message = 'Enter a username, password and confirmation.';
  } else if (!gender) {
    message = 'Select your gender.';
  } else if (!/^[a-zA-Z0-9_]{3,32}$/.test(username)) {
    message = 'Use 3–32 letters, numbers or underscores for your username.';
  } else if (password.length < 8) {
    message = 'Use a password with at least 8 characters.';
  } else if (password.length > 256) {
    message = 'Use a password with at most 256 characters.';
  } else if (password !== confirm) {
    message = 'Passwords do not match.';
  }
  if (message) {
    event.preventDefault();
    if (errEl) errEl.textContent = message;
  } else {
    if (errEl) errEl.textContent = '';
    signupForm.querySelector('[type="submit"]').disabled = true; // a double click would ask for the same account twice
  }
});

/* ----------------------------------------------------------------- init */

setDeviceLock(Number(card?.dataset.deviceLock || 0));
document.querySelectorAll('.account-tile').forEach(tile => {
  const seconds = Number(tile.dataset.lock || 0);
  if (seconds > 0) accountLockUntil.set(tile.dataset.account.toLowerCase(), Date.now() + seconds * 1000);
});
// A server-rendered (no-JS fallback) lockout message should count down too.
document.querySelectorAll('.field-error').forEach(el => {
  if (el.textContent.trim() && deviceLockUntil > Date.now()) el.dataset.lockMessage = '1';
});
setMode(mode, { focus: false });
// Drop ?mode=signup etc. so a refresh shows the normal screen.
if (window.location.search.includes('mode=')) {
  const url = new URL(window.location.href);
  url.searchParams.delete('mode');
  window.history.replaceState(null, '', url.pathname + url.search);
}
