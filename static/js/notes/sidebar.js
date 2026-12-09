import { accountKey } from '../account-storage.js';
import { escapeHtml } from './markdown.js';

function formatRelativeTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function createSidebar({
  treeEl, tagsEl, filterChipEl, sortEl, folderSelect,
  onSelectNote, onDeleteNote, onPinNote, onCreateFolder, onRenameFolder,
  onDeleteFolderRequest, onMoveNoteToFolder, onMoveFolder, onToggleTag, onClearFilters, onSortChange,
}) {
  const collapsed = new Set(JSON.parse(localStorage.getItem(accountKey('routine.notes.collapsedFolders')) || '[]'));
  let folders = [];
  let notes = [];
  let tags = [];
  let activeId = null;
  let activeFolder = null;
  let activeTag = null;
  let dragPayload = null;

  const saveCollapsed = () => {
    localStorage.setItem(accountKey('routine.notes.collapsedFolders'), JSON.stringify([...collapsed]));
  };

  const renderFilterChip = () => {
    const parts = [];
    if (activeFolder !== null) {
      const fName = activeFolder === 'root' ? 'Root' : (folders.find(f => f.id === activeFolder)?.name || 'Folder');
      parts.push(`Folder: ${fName}`);
    }
    if (activeTag) parts.push(`#${activeTag}`);
    if (!parts.length) {
      filterChipEl.hidden = true;
      filterChipEl.innerHTML = '';
      return;
    }
    filterChipEl.hidden = false;
    filterChipEl.innerHTML = `<span>${escapeHtml(parts.join(' · '))}</span><button type="button" class="icon-button" data-clear-filters aria-label="Clear filters">Clear</button>`;
  };

  const renderFolderSelect = () => {
    const cur = folderSelect.value;
    folderSelect.innerHTML = '<option value="">No folder</option>' +
      folders.map(f => `<option value="${f.id}">${escapeHtml(f.name)}</option>`).join('');
    if (cur) folderSelect.value = cur;
  };

  const noteItemHtml = note => {
    const pinBadge = note.pinned ? '<span class="note-pin-badge" title="Pinned">★</span>' : '';
    const relTime = formatRelativeTime(note.updated_at);
    const metaHtml = relTime ? `<div class="note-item-meta">${escapeHtml(relTime)}</div>` : '';
    const snippetHtml = (note.snippet || []).length
      ? `<div class="note-snippet">${note.snippet.map(s => s.match ? `<mark>${escapeHtml(s.text)}</mark>` : escapeHtml(s.text)).join('')}</div>`
      : '';
    return `
      <div class="note-item ${note.id === activeId ? 'is-active' : ''}" data-note-row="${note.id}" draggable="true">
        <button type="button" class="note-select" data-note-id="${note.id}" title="${escapeHtml(note.title)}">
          ${pinBadge}<span class="note-item-title">${escapeHtml(note.title)}</span>
        </button>
        <div class="note-item-actions">
          <button type="button" class="icon-button note-pin-btn ${note.pinned ? 'is-pinned' : ''}" data-pin-note="${note.id}" title="${note.pinned ? 'Unpin' : 'Pin'}" aria-label="Pin ${escapeHtml(note.title)}">★</button>
          <button type="button" class="icon-button delete-note" data-delete-note="${note.id}" aria-label="Delete ${escapeHtml(note.title)}">×</button>
        </div>
        ${metaHtml}
        ${snippetHtml}
      </div>`;
  };

  const renderFolderBranch = (parentId, byParent, notesByFolder, depth = 0) => {
    const children = byParent.get(parentId) || [];
    return children
      .map(f => {
        const isCollapsed = collapsed.has(f.id);
        const fNotes = notesByFolder.get(f.id) || [];
        const hasChildren = (byParent.get(f.id) || []).length > 0 || fNotes.length > 0;
        const inner = isCollapsed
          ? ''
          : `${renderFolderBranch(f.id, byParent, notesByFolder, depth + 1)}${fNotes.map(noteItemHtml).join('')}`;
        return `
          <div class="folder-branch" data-folder-branch="${f.id}" style="--folder-depth:${depth}">
            <div class="folder-row ${activeFolder === f.id ? 'is-active' : ''}" data-folder-drop="${f.id}" draggable="true" data-folder-drag="${f.id}">
              <button type="button" class="icon-button folder-toggle" data-toggle-folder="${f.id}" aria-label="Toggle ${escapeHtml(f.name)}">${hasChildren ? (isCollapsed ? '▸' : '▾') : '·'}</button>
              <button type="button" class="folder-name-btn" data-select-folder="${f.id}">${escapeHtml(f.name)}</button>
              <div class="folder-actions">
                <button type="button" class="icon-button" data-rename-folder="${f.id}" title="Rename folder" aria-label="Rename ${escapeHtml(f.name)}">✎</button>
                <button type="button" class="icon-button" data-delete-folder="${f.id}" title="Delete folder" aria-label="Delete ${escapeHtml(f.name)}">×</button>
              </div>
            </div>
            <div class="folder-children" ${isCollapsed ? 'hidden' : ''}>${inner}</div>
          </div>`;
      })
      .join('');
  };

  const renderTree = () => {
    renderFilterChip();
    renderFolderSelect();
    if (activeFolder !== null || activeTag) {
      treeEl.innerHTML = notes.length ? notes.map(noteItemHtml).join('') : '<p class="notes-empty">No matching notes.</p>';
      return;
    }
    const byParent = new Map();
    folders.forEach(f => {
      const pid = f.parent_id ?? null;
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(f);
    });
    const folderIds = new Set(folders.map(f => f.id));
    const notesByFolder = new Map();
    notes.forEach(n => {
      const fid = n.folder_id && folderIds.has(n.folder_id) ? n.folder_id : null;
      if (!notesByFolder.has(fid)) notesByFolder.set(fid, []);
      notesByFolder.get(fid).push(n);
    });
    const rootNotes = notesByFolder.get(null) || [];
    const html = renderFolderBranch(null, byParent, notesByFolder, 0) +
      `<div class="root-drop-zone" data-folder-drop="root">${rootNotes.map(noteItemHtml).join('')}</div>`;
    treeEl.innerHTML = html || '<p class="notes-empty">No notes yet.</p>';
  };

  const renderTags = () => {
    if (!tags.length) {
      tagsEl.innerHTML = '<span class="notes-empty">No tags yet</span>';
      return;
    }
    tagsEl.innerHTML = tags
      .map(t => `<button type="button" class="tag-pill ${activeTag === t.name ? 'is-active' : ''}" data-tag-filter="${escapeHtml(t.name)}">#${escapeHtml(t.name)} <span>${t.count}</span></button>`)
      .join('');
  };

  const syncSelection = () => {
    treeEl.querySelectorAll('[data-note-row]').forEach(row => {
      const id = Number(row.dataset.noteRow);
      row.classList.toggle('is-active', id === activeId);
      const match = notes.find(n => n.id === id);
      const titleSpan = row.querySelector('.note-item-title');
      if (match && titleSpan && titleSpan.textContent !== match.title) {
        titleSpan.textContent = match.title;
      }
      const metaEl = row.querySelector('.note-item-meta');
      if (match && metaEl) {
        const relTime = formatRelativeTime(match.updated_at);
        if (relTime && metaEl.textContent !== relTime) metaEl.textContent = relTime;
      }
    });
  };

  treeEl.addEventListener('click', e => {
    const del = e.target.closest('[data-delete-note]');
    if (del) return onDeleteNote(Number(del.dataset.deleteNote));
    const pin = e.target.closest('[data-pin-note]');
    if (pin) return onPinNote(Number(pin.dataset.pinNote));
    const noteBtn = e.target.closest('[data-note-id]');
    if (noteBtn) return onSelectNote(Number(noteBtn.dataset.noteId));

    const tog = e.target.closest('[data-toggle-folder]');
    if (tog) {
      const fid = Number(tog.dataset.toggleFolder);
      collapsed.has(fid) ? collapsed.delete(fid) : collapsed.add(fid);
      saveCollapsed();
      renderTree();
      return;
    }
    const selF = e.target.closest('[data-select-folder]');
    if (selF) {
      const fid = Number(selF.dataset.selectFolder);
      activeFolder = activeFolder === fid ? null : fid;
      onClearFilters({ folder: activeFolder, tag: activeTag });
      return;
    }
    const renF = e.target.closest('[data-rename-folder]');
    if (renF) return onRenameFolder(Number(renF.dataset.renameFolder));
    const delF = e.target.closest('[data-delete-folder]');
    if (delF) return onDeleteFolderRequest(Number(delF.dataset.deleteFolder));
  });

  treeEl.addEventListener('dragstart', e => {
    const noteRow = e.target.closest('[data-note-row]');
    if (noteRow) {
      dragPayload = { type: 'note', id: Number(noteRow.dataset.noteRow) };
      e.dataTransfer.effectAllowed = 'move';
      return;
    }
    const folderRow = e.target.closest('[data-folder-drag]');
    if (folderRow) {
      dragPayload = { type: 'folder', id: Number(folderRow.dataset.folderDrag) };
      e.dataTransfer.effectAllowed = 'move';
    }
  });

  treeEl.addEventListener('dragover', e => {
    const zone = e.target.closest('[data-folder-drop]');
    if (!zone || !dragPayload) return;
    e.preventDefault();
    zone.classList.add('is-drop-target');
  });

  treeEl.addEventListener('dragleave', e => {
    e.target.closest('[data-folder-drop]')?.classList.remove('is-drop-target');
  });

  treeEl.addEventListener('drop', e => {
    const zone = e.target.closest('[data-folder-drop]');
    if (!zone || !dragPayload) return;
    e.preventDefault();
    zone.classList.remove('is-drop-target');
    const targetFid = zone.dataset.folderDrop === 'root' ? null : Number(zone.dataset.folderDrop);
    if (dragPayload.type === 'note') onMoveNoteToFolder(dragPayload.id, targetFid);
    else if (dragPayload.type === 'folder' && dragPayload.id !== targetFid) onMoveFolder(dragPayload.id, targetFid);
    dragPayload = null;
  });

  treeEl.addEventListener('dragend', () => {
    dragPayload = null;
    treeEl.querySelectorAll('.is-drop-target').forEach(el => el.classList.remove('is-drop-target'));
  });

  tagsEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-tag-filter]');
    if (btn) onToggleTag(btn.dataset.tagFilter);
  });

  filterChipEl.addEventListener('click', e => {
    if (e.target.closest('[data-clear-filters]')) {
      activeFolder = null;
      activeTag = null;
      onClearFilters({ folder: null, tag: null });
    }
  });

  sortEl.addEventListener('change', () => onSortChange(sortEl.value));

  return {
    setData: ({ notes: nextNotes, folders: nextFolders, tags: nextTags }) => {
      if (nextNotes !== undefined) notes = nextNotes;
      if (nextFolders !== undefined) folders = nextFolders;
      if (nextTags !== undefined) tags = nextTags;
      renderTree();
      renderTags();
    },
    setActiveId: id => { activeId = id; syncSelection(); },
    setFilters: ({ folder, tag }) => { activeFolder = folder; activeTag = tag; renderTree(); renderTags(); },
    updateNoteInPlace: updated => {
      const item = notes.find(n => n.id === updated.id);
      if (item) {
        item.title = updated.title;
        item.pinned = updated.pinned;
        item.folder_id = updated.folder_id;
        if (updated.updated_at !== undefined) item.updated_at = updated.updated_at;
        syncSelection();
      }
    },
    getNotes: () => notes,
    getFolders: () => folders,
  };
}
