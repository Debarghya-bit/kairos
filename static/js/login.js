import { applyPrefs, getPrefs } from './prefs.js';
import { bindPrefs, settingsMarkup } from './settings.js';

applyPrefs(getPrefs(), false);

const popover = document.querySelector('#appearance-popover');
const loginForm = document.querySelector('#login-form');
const signupForm = document.querySelector('#signup-form');

function toggleAppearance() {
  if (!popover) return;
  popover.hidden = !popover.hidden;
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
    popover.hidden = true;
  }

  const tab = event.target.closest('[data-auth-tab]');
  if (tab) {
    const isSignup = tab.dataset.authTab === 'signup';
    loginForm.hidden = isSignup;
    signupForm.hidden = !isSignup;
    document.querySelectorAll('[data-auth-tab]').forEach(btn => {
      const selected = btn === tab;
      btn.classList.toggle('is-active', selected);
      btn.setAttribute('aria-selected', String(selected));
    });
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
    popover.hidden = true;
  }
});

loginForm?.addEventListener('submit', event => {
  const errEl = loginForm.querySelector('.field-error');
  const username = loginForm.elements.username.value.trim();
  const password = loginForm.elements.password.value;
  if (!username || !password) {
    event.preventDefault();
    if (errEl) errEl.textContent = 'Enter both your username and password.';
  } else if (errEl) {
    errEl.textContent = '';
  }
});

signupForm?.addEventListener('submit', event => {
  const errEl = signupForm.querySelector('.field-error');
  const username = signupForm.elements.username.value.trim();
  const password = signupForm.elements.password.value;
  const confirm = signupForm.elements.confirm_password.value;
  let message = '';
  if (!username || !password || !confirm) {
    message = 'Enter a username, password and confirmation.';
  } else if (!/^[a-zA-Z0-9_]{3,32}$/.test(username)) {
    message = 'Use 3–32 letters, numbers or underscores for your username.';
  } else if (password.length < 8) {
    message = 'Use a password with at least 8 characters.';
  } else if (password !== confirm) {
    message = 'Passwords do not match.';
  }
  if (message) {
    event.preventDefault();
    if (errEl) errEl.textContent = message;
  } else if (errEl) {
    errEl.textContent = '';
  }
});
