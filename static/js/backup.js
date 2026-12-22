import { api, redirectIfLoggedOut, withAuthHeaders } from './api.js';

/** Settings → Backup: download an encrypted backup, or replace everything from one. */
export function initBackup() {
  const status = (form, text) => {
    const el = form.closest('.backup-card')?.querySelector('[data-backup-status]');
    if (el) el.textContent = text;
  };

  document.addEventListener('submit', async event => {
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
