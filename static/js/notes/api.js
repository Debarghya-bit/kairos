import { api } from '../api.js';

export const listNotes = (params = {}) => {
  const qs = new URLSearchParams();
  if (params.q) qs.set('q', params.q);
  if (params.folder) qs.set('folder', String(params.folder));
  if (params.tag) qs.set('tag', params.tag);
  if (params.sort) qs.set('sort', params.sort);
  const query = qs.toString();
  return api(`/api/notes${query ? `?${query}` : ''}`);
};

export const getNote = id => api(`/api/notes/${id}`);
export const createNote = (payload = {}) => api('/api/notes', { method: 'POST', body: JSON.stringify(payload) });

export const updateNote = (id, payload, expectedUpdatedAt = null, { keepalive = false } = {}) => {
  const body = JSON.stringify(payload);
  return api(`/api/notes/${id}`, {
    method: 'PATCH',
    headers: expectedUpdatedAt ? { 'If-Match': expectedUpdatedAt } : {},
    body,
    // keepalive lets a save survive page unload, but browsers cap keepalive bodies at 64 KB (bytes, not characters).
    keepalive: keepalive && new Blob([body]).size <= 60000,
  });
};

export const deleteNote = id => api(`/api/notes/${id}`, { method: 'DELETE' });
export const getBacklinks = id => api(`/api/notes/${id}/backlinks`);
export const getRelated = id => api(`/api/notes/${id}/related`);
export const listProjects = () => api('/api/projects');
export const linkUnlinkedMention = (targetId, sourceId, occurrenceIndex) =>
  api(`/api/notes/${targetId}/link-mention`, {
    method: 'POST',
    body: JSON.stringify({ source_id: sourceId, occurrence_index: occurrenceIndex }),
  });

export const resolveNoteByTitle = title => api(`/api/notes/resolve?title=${encodeURIComponent(title)}`);
export const openDailyNote = (dateStr, template) =>
  api('/api/notes/daily', { method: 'POST', body: JSON.stringify({ date: dateStr, template }) });
export const openWeeklyReview = (today, date) =>
  api('/api/notes/weekly', { method: 'POST', body: JSON.stringify({ today, date }) });
export const listTrash = () => api('/api/trash');
export const emptyTrash = () => api('/api/trash', { method: 'DELETE' });
export const restoreNote = id => api(`/api/trash/${id}`, { method: 'POST' });
export const deleteForever = id => api(`/api/trash/${id}`, { method: 'DELETE' });
export const getDailyDates = () => api('/api/notes/daily-dates');

export const listTags = () => api('/api/tags');
export const listFolders = () => api('/api/folders');
export const createFolder = (name, parentId = null) =>
  api('/api/folders', { method: 'POST', body: JSON.stringify({ name, parent_id: parentId }) });
export const updateFolder = (id, payload) =>
  api(`/api/folders/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
export const deleteFolder = (id, mode = 'move') =>
  api(`/api/folders/${id}?mode=${encodeURIComponent(mode)}`, { method: 'DELETE' });

export const fetchGraph = (centerId = null, depth = 1) => {
  const qs = new URLSearchParams();
  if (centerId) {
    qs.set('center', String(centerId));
    qs.set('depth', String(depth));
  }
  const s = qs.toString();
  return api(`/api/graph${s ? `?${s}` : ''}`);
};

export const importNotesFiles = formData => api('/api/notes/import', { method: 'POST', body: formData });
