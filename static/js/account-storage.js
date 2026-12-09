/**
 * Per-account browser storage keys.
 *
 * Several features keep account-specific state in localStorage (open note tabs,
 * the daily-note template, Pomodoro counts, goals). On a device with several
 * accounts those must not leak from one account to another, so they are stored
 * under a key suffixed with the opaque account scope the server rendered into
 * the page. Pure UI preferences (theme, layout) stay device-wide.
 */
import { accountScope } from './api.js';

const ACCOUNT_KEYS = [
  'routine.pomo',
  'routine.dailyGoal',
  'routine.calView',
  'routine.notes.tabs',
  'routine.notes.activeId',
  'routine.notes.dailyTemplate',
  'routine.notes.collapsedFolders',
];

export function accountKey(key) {
  return accountScope ? `${key}@${accountScope}` : key;
}

// One-time migration: values saved before storage was per-account move to the
// first account that opens the app, and the shared copy is removed.
if (accountScope) {
  try {
    for (const key of ACCOUNT_KEYS) {
      const legacy = localStorage.getItem(key);
      if (legacy === null) continue;
      if (localStorage.getItem(accountKey(key)) === null) localStorage.setItem(accountKey(key), legacy);
      localStorage.removeItem(key);
    }
  } catch {}
}
