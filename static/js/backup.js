import { api, redirectIfLoggedOut, withAuthHeaders } from './api.js';

/** Settings → Backup: the daily automatic copy. Called with an answer from the server, or to ask for one. */
export async function syncAutoBackup(state) {
  const form = document.querySelector('[data-auto-backup]');
  if (!form) return;
  state ??= await api('/api/backup/auto').catch(() => null);
  if (!state) return;
  form.elements.on.checked = state.on;
  form.elements.on.disabled = !state.has_password;
  form.querySelector('button').textContent = state.has_password ? 'Change password' : 'Turn on';
  const latest = state.latest ? `Latest copy: ${state.latest}.` : 'No copy yet.';
  form.parentElement.querySelector('[data-auto-status]').textContent = state.error
    || (state.has_password ? `${state.on ? 'On' : 'Paused'}. ${latest} Saved in ${state.folder}` : '');
}

async function saveAutoBackup(form, change) {
  try {
    await syncAutoBackup(await api('/api/backup/auto', { method: 'POST', body: JSON.stringify(change) }));
    form.elements.password.value = form.elements.confirm.value = '';
  } catch (err) {
    form.parentElement.querySelector('[data-auto-status]').textContent = err.message;
  }
}

/** Settings → Backup: download an encrypted backup, or replace everything from one. */
export function initBackup() {
  const status = (form, text) => {
    const el = form.closest('.backup-card')?.querySelector('[data-backup-status]');
    if (el) el.textContent = text;
  };

  document.addEventListener('change', event => {
    const form = event.target.closest('[data-auto-backup]');
    if (form && event.target.name === 'on') saveAutoBackup(form, { on: event.target.checked });
  });

  document.addEventListener('submit', async event => {
    const autoForm = event.target.closest('[data-auto-backup]');
    if (autoForm) {
      event.preventDefault();
      const { password, confirm } = autoForm.elements;
      if (password.value === confirm.value) await saveAutoBackup(autoForm, { password: password.value });
      else autoForm.parentElement.querySelector('[data-auto-status]').textContent = 'The two passwords do not match.';
      return;
    }
    const form = event.target.closest('[data-backup]');
    if (!form) return;
    event.preventDefault();
    const password = form.elements.password.value;

    if (form.dataset.backup === 'export') {
      if (password !== form.elements.confirm.value) {
        status(form, 'The two passwords do not match.');
        return;
      }
      status(form, 'Preparing backup…');
      // Plain fetch: the answer is a file, not JSON.
      const headers = withAuthHeaders(new Headers({ 'Content-Type': 'application/json' }), 'POST');
      const res = await fetch('/api/backup/export', {
        method: 'POST', headers, credentials: 'same-origin', body: JSON.stringify({ password }),
      }).catch(() => null);
      if (!res) {
        status(form, 'Could not reach Kairos. Check that the app is running and try again.');
        return;
      }
      // Otherwise the sign-in page would be saved as if it were the backup.
      if (redirectIfLoggedOut(res)) return;
      if (!res.ok) {
        status(form, (await res.json().catch(() => null))?.error || 'Could not make the backup.');
        return;
      }
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || 'kairos.kairos-backup';
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await res.blob());
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      form.reset();
      status(form, `Saved ${name}.`);
      return;
    }

    const file = form.elements.file.files[0];
    if (!file) return;
    const ok = window.confirm(
      'Restoring replaces ALL your current tasks, notes, habits and cycle log with the ones in the backup. '
      + 'Anything added since that backup will be lost. Continue?',
    );
    if (!ok) return;
    const body = new FormData();
    body.append('file', file);
    body.append('password', password);
    status(form, 'Restoring…');
    try {
      const counts = await api('/api/backup/restore', { method: 'POST', body });
      status(form, `Restored ${counts.tasks} tasks, ${counts.notes} notes and ${counts.habits} habits. Reloading…`);
      setTimeout(() => window.location.reload(), 1200);
    } catch (err) {
      status(form, err.message);
    }
  });
}
