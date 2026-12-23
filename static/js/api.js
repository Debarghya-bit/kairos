const csrfToken = document.querySelector('meta[name="csrf-token"]')?.content || '';
// Opaque id of the account this page was rendered for (see app/security.py).
export const accountScope = document.querySelector('meta[name="account-scope"]')?.content || '';

/**
 * If the session expired, Flask-Login answers API calls with a redirect to /login,
 * which fetch() follows silently and returns as a 200 HTML page. Detect that and
 * send the user to the sign-in page instead of handing callers a `null` payload.
 */
export function redirectIfLoggedOut(response) {
  if (!response.redirected) return false;
  try {
    if (new URL(response.url).pathname === '/login') {
      window.location.assign('/login');
      return true;
    }
  } catch {}
  return false;
}

/**
 * Another account signed in from a different tab: this page belongs to the old
 * account, so the server refuses its requests. Reload to pick up the real state.
 */
export function reloadIfAccountChanged(response, data) {
  if (response.status === 409 && data?.code === 'account_changed') {
    window.location.reload();
    return true;
  }
  return false;
}

/** Headers every same-origin API call carries (CSRF for writes, account scope always). */
export function withAuthHeaders(headers, method) {
  if (accountScope) headers.set('X-Routine-Account', accountScope);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) headers.set('X-CSRFToken', csrfToken);
  return headers;
}

/** Tell the other parts of the page that something happened. */
export const emit = (name, detail) => document.dispatchEvent(new CustomEvent(`routine:${name}`, { detail }));

/** After tasks changed anywhere but in the view that shows them. */
export function tasksChanged() {
  emit('drilldown-changed');
  emit('tasks-changed');
}

/** Returns the JSON of the answer. A refused request throws an Error with the reason, its `status` and its `data`. */
export async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const method = (options.method || 'GET').toUpperCase();
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  withAuthHeaders(headers, method);
  const response = await fetch(path, { ...options, headers, credentials: 'same-origin' });
  if (redirectIfLoggedOut(response)) throw new Error('Session expired. Please sign in again.');
  const isJson = response.headers.get('content-type')?.includes('application/json');
  const data = isJson ? await response.json() : null;
  if (reloadIfAccountChanged(response, data)) throw new Error('Account changed. Reloading…');
  if (!response.ok) {
    throw Object.assign(new Error(data?.error || `Request failed (${response.status})`), { status: response.status, data });
  }
  return data;
}
