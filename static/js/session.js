/**
 * Keeps the signed-in session tied to the app actually being open.
 *
 * - A heartbeat every 30 s keeps the server-side session alive while a page is
 *   open; the server revokes sessions that stop hearing from any page.
 * - When the last open Routine page is closed, a beacon asks the server to end
 *   the session (after a short grace period, so a reload does not sign you out).
 * - Pages in other tabs learn about logout / account switches immediately.
 *
 * The server is the only authority: this module never decides on its own that a
 * user is signed in; it only reacts to what the server answers.
 */
import { accountScope, withAuthHeaders } from './api.js';

const HEARTBEAT_MS = 30_000;
const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || '';

let channel = null;
try {
  channel = new BroadcastChannel('routine-session');
} catch {}

const pageId = crypto.getRandomValues(new Uint32Array(2)).join('-');
const otherPages = new Set();
let leaving = false;

function goToLogin() {
  if (leaving) return;
  leaving = true;
  window.location.replace('/login');
}

async function heartbeat() {
  if (leaving) return;
  try {
    const headers = withAuthHeaders(new Headers(), 'POST');
    const response = await fetch('/api/auth/heartbeat', {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      redirect: 'manual',
    });
    // 204 = still signed in. A redirect (opaque) or 401 = session gone;
    // 409 = a different account is signed in now.
    if (response.status === 409) {
      window.location.reload();
    } else if (response.type === 'opaqueredirect' || response.status === 401 || response.status === 302) {
      goToLogin();
    }
  } catch {
    // Offline / server stopped: the next successful heartbeat decides.
  }
}

function sendClosingBeacon() {
  if (otherPages.size > 0 || !navigator.sendBeacon) return;
  const body = new FormData();
  body.append('csrf_token', csrfToken);
  navigator.sendBeacon('/api/auth/closing', body);
}

export function initSession() {
  if (!accountScope) return;

  channel?.addEventListener('message', ({ data }) => {
    if (!data || typeof data !== 'object') return;
    if (data.type === 'hello' && data.scope === accountScope) {
      otherPages.add(data.id);
      channel.postMessage({ type: 'here', id: pageId, scope: accountScope });
    } else if (data.type === 'here' && data.scope === accountScope) {
      otherPages.add(data.id);
    } else if (data.type === 'bye') {
      otherPages.delete(data.id);
    } else if (data.type === 'signed-out') {
      goToLogin();
    } else if (data.type === 'signed-in') {
      // Someone signed in (maybe as another account) in another tab: re-check now.
      heartbeat();
    }
  });
  channel?.postMessage({ type: 'hello', id: pageId, scope: accountScope });

  heartbeat();
  window.setInterval(heartbeat, HEARTBEAT_MS);
  document.addEventListener('visibilitychange', () => {
    // After sleep or a long time in the background, find out right away.
    if (document.visibilityState === 'visible') heartbeat();
  });

  window.addEventListener('pagehide', () => {
    channel?.postMessage({ type: 'bye', id: pageId });
    if (!leaving) sendClosingBeacon();
  });

  document.querySelector('#logout-form')?.addEventListener('submit', () => {
    leaving = true;
    channel?.postMessage({ type: 'signed-out' });
  });
}
