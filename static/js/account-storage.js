// Keys are per account so notes, goals and timers never leak to another account on this device.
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
