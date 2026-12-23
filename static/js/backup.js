import { api, redirectIfLoggedOut, withAuthHeaders } from './api.js';
import { escapeHtml } from './text.js';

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
    chosen = new FormData();
    chosen.append('file', file);
    chosen.append('password', password);
    const preview = form.parentElement.querySelector('[data-backup-preview]');
    preview.hidden = true;
    status(form, 'Checking the backup…');
    try {
      const found = await api('/api/backup/preview', { method: 'POST', body: chosen });
      const rows = [['tasks', 'Tasks'], ['notes', 'Notes'], ['habits', 'Habits'], ['projects', 'Projects']];
      preview.innerHTML = `
        <p>${found.made ? `Made on ${escapeHtml(new Date(found.made).toLocaleString())}` : 'Date unknown'}${found.account ? ` by ${escapeHtml(found.account)}` : ''}, backup version ${escapeHtml(String(found.version))}.</p>
        <table class="report-table"><thead><tr><th></th><th>In the backup</th><th>Now in Kairos</th></tr></thead><tbody>
          ${rows.map(([key, label]) => `<tr><th scope="row">${label}</th><td>${found.backup[key]}</td><td>${found.current[key]}</td></tr>`).join('')}</tbody></table>
        ${found.ignored.length ? `<p>Not restored, because this version of Kairos does not know it: ${escapeHtml(found.ignored.join(', '))}.</p>` : ''}
        <p><strong>Restoring replaces all your current tasks, notes, habits, projects, focus history and cycle log.</strong> What you have now is saved to a recovery file first.</p>
        <button type="button" class="keycap danger-btn" data-restore-now>Replace everything with this backup</button>`;
      preview.hidden = false;
      status(form, 'The backup is complete and the password is right. Nothing has changed yet.');
    } catch (err) {
      status(form, err.message);
    }
  });

  let chosen = null; // the checked file and its password, until it is restored
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-restore-now]');
    if (!button || !window.confirm('Replace everything in this account with the backup?')) return;
    const preview = button.closest('[data-backup-preview]');
    button.disabled = true;
    status(preview, 'Restoring…');
    try {
      const done = await api('/api/backup/restore', { method: 'POST', body: chosen });
      preview.innerHTML = `<p>Your earlier data is in <code>${escapeHtml(done.recovery)}</code>, locked with the password you just used.</p><button type="button" class="keycap primary" data-reload>Show the restored data</button>`;
      preview.querySelector('[data-reload]').addEventListener('click', () => window.location.reload());
      status(preview, `Restored. Tasks: ${done.tasks}, notes: ${done.notes}, habits: ${done.habits}, projects: ${done.projects}.`);
    } catch (err) {
      status(preview, err.message);
      button.disabled = false;
    }
  });
}
