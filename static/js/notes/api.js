import { redirectIfLoggedOut, reloadIfAccountChanged, withAuthHeaders } from '../api.js';

export class ApiConflictError extends Error {
  constructor(message, serverNote) {
    super(message);
    this.name = 'ApiConflictError';
    this.status = 409;
    this.serverNote = serverNote;
  }
}

export async function notesApi(path, options = {}) {
  const headers = new Headers(options.headers || {});
  const method = (options.method || 'GET').toUpperCase();
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (options.body && !isFormData && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  withAuthHeaders(headers, method);
  const fetchOptions = { ...options, headers, credentials: 'same-origin' };
  // keepalive lets a save survive page unload, but browsers cap keepalive bodies at 64 KB (bytes, not characters).
  if (fetchOptions.keepalive && typeof fetchOptions.body === 'string' && new Blob([fetchOptions.body]).size > 60000) {
    delete fetchOptions.keepalive;
  }
  const resp = await fetch(path, fetchOptions);
  if (redirectIfLoggedOut(resp)) throw new Error('Session expired. Please sign in again.');
  const isJson = resp.headers.get('content-type')?.includes('application/json');
  const data = isJson ? await resp.json() : null;
  if (reloadIfAccountChanged(resp, data)) throw new Error('Account changed. Reloading…');
  if (resp.status === 409) {
    throw new ApiConflictError(data?.error || 'Conflict', data?.server_note || null);
  }
  if (!resp.ok) {
    throw new Error(data?.error || `Request failed (${resp.status})`);
  }
  return data;
}

export const listNotes = (params = {}) => {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (params.folder) qs.set('folder', String(params.folder));
  if (params.tag) qs.set('tag', params.tag);
  if (params.sort) qs.set('sort', params.sort);
  const query = qs.toString();
  return notesApi(`/api/notes${query ? `?${query}` : ''}`);
};

export const getNote = id => notesApi(`/api/notes/${id}`);
export const createNote = (payload = {}) => notesApi('/api/notes', { method: 'POST', body: JSON.stringify(payload) });

export const updateNote = (id, payload, expectedUpdatedAt = null, { keepalive = false } = {}) => {
  const headers = {};
  if (expectedUpdatedAt) headers['If-Match'] = expectedUpdatedAt;
  return notesApi(`/api/notes/${id}`, { method: 'PATCH', headers, body: JSON.stringify(payload), keepalive });
};

export const deleteNote = id => notesApi(`/api/notes/${id}`, { method: 'DELETE' });
export const getBacklinks = id => notesApi(`/api/notes/${id}/backlinks`);
export const getRelated = id => notesApi(`/api/notes/${id}/related`);
export const listProjects = () => notesApi('/api/projects');
export const linkUnlinkedMention = (targetId, sourceId, occurrenceIndex) =>
  notesApi(`/api/notes/${targetId}/link-mention`, {
    method: 'POST',
    body: JSON.stringify({ source_id: sourceId, occurrence_index: occurrenceIndex }),
  });

export const resolveNoteByTitle = title => notesApi(`/api/notes/resolve?title=${encodeURIComponent(title)}`);
export const openDailyNote = (dateStr, template) =>
  notesApi('/api/notes/daily', { method: 'POST', body: JSON.stringify({ date: dateStr, template }) });
export const openWeeklyReview = (today, date) =>
  notesApi('/api/notes/weekly', { method: 'POST', body: JSON.stringify({ today, date }) });
export const listTrash = () => notesApi('/api/trash');
export const emptyTrash = () => notesApi('/api/trash', { method: 'DELETE' });
export const restoreNote = id => notesApi(`/api/trash/${id}`, { method: 'POST' });
export const deleteForever = id => notesApi(`/api/trash/${id}`, { method: 'DELETE' });
export const getDailyDates = () => notesApi('/api/notes/daily-dates');

export const listTags = () => notesApi('/api/tags');
export const listFolders = () => notesApi('/api/folders');
export const createFolder = (name, parentId = null) =>
  notesApi('/api/folders', { method: 'POST', body: JSON.stringify({ name, parent_id: parentId }) });
export const updateFolder = (id, payload) =>
  notesApi(`/api/folders/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
export const deleteFolder = (id, mode = 'move') =>
  notesApi(`/api/folders/${id}?mode=${encodeURIComponent(mode)}`, { method: 'DELETE' });

export const fetchGraph = (centerId = null, depth = 1) => {
  const qs = new URLSearchParams();
  if (centerId) {
    qs.set('center', String(centerId));
    qs.set('depth', String(depth));
  }
  const s = qs.toString();
  return notesApi(`/api/graph${s ? `?${s}` : ''}`);
};

export const importNotesFiles = formData => notesApi('/api/notes/import', { method: 'POST', body: formData });
