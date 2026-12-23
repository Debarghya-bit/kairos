import { accountKey } from '../account-storage.js';
import { escapeHtml, formatRelativeTime } from '../text.js';

export function createSidebar({
  treeEl, tagsEl, filterChipEl, sortEl, folderSelect,
  onSelectNote, onNoteMenu, onFolderMenu, onMoveNoteToFolder, onMoveFolder, onToggleTag, onClearFilters, onSortChange,
}) {
  const collapsed = new Set(JSON.parse(localStorage.getItem(accountKey('routine.notes.collapsedFolders')) || '[]'));
  let folders = [];
  let notes = [];
  let tags = [];
  let activeId = null;
  let activeFolder = null;
  let activeTag = null;
  let searching = false;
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

  const MORE_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';
  const CHEVRON = '<svg class="folder-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
  const PIN_ICON = '<svg class="note-pin-badge" width="11" height="11" viewBox="0 0 24 24" fill="currentColor" role="img" aria-label="Pinned"><path d="M9 3h6l-1 6 4 4v2h-5v6l-1 1-1-1v-6H6v-2l4-4z"/></svg>';

  const noteItemHtml = note => {
    const title = escapeHtml(note.title);
    const snippetHtml = (note.snippet || []).length
      ? `<div class="note-snippet">${note.snippet.map(s => (s.match ? `<mark>${escapeHtml(s.text)}</mark>` : escapeHtml(s.text))).join('')}</div>`
      : '';
    return `
      <div class="note-item ${note.id === activeId ? 'is-active' : ''}" data-note-row="${note.id}" draggable="true">
        <button type="button" class="note-select" data-note-id="${note.id}" title="${title}">
          <span class="note-item-title">${title}</span>${note.pinned ? PIN_ICON : ''}
        </button>
        <span class="note-item-meta">${escapeHtml(formatRelativeTime(note.updated_at))}</span>
        <button type="button" class="icon-button row-menu-btn" data-note-menu="${note.id}" aria-haspopup="menu" aria-label="Actions for ${title}">${MORE_ICON}</button>
        ${snippetHtml}
      </div>`;
  };

  const renderFolderBranch = (parentId, byParent, notesByFolder) => (byParent.get(parentId) || [])
    .map(f => {
      const open = !collapsed.has(f.id);
      const name = escapeHtml(f.name);
      const inner = open
        ? renderFolderBranch(f.id, byParent, notesByFolder) + (notesByFolder.get(f.id) || []).map(noteItemHtml).join('')
        : '';
      return `
        <div class="folder-branch" data-folder-branch="${f.id}">
          <div class="folder-row" data-folder-drop="${f.id}" draggable="true" data-folder-drag="${f.id}">
            <button type="button" class="folder-name-btn" data-toggle-folder="${f.id}" aria-expanded="${open}" title="${name}">${CHEVRON}<span>${name}</span></button>
            <button type="button" class="icon-button row-menu-btn" data-folder-menu="${f.id}" aria-haspopup="menu" aria-label="Actions for folder ${name}">${MORE_ICON}</button>
          </div>
          <div class="folder-children" ${open ? '' : 'hidden'}>${inner || '<p class="folder-empty">Empty</p>'}</div>
        </div>`;
    })
    .join('');

  const renderTree = () => {
    renderFilterChip();
    renderFolderSelect();
    // A flat list: inside the tree, a hit in a closed folder would stay hidden.
    if (activeFolder !== null || activeTag || searching) {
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
    treeEl.innerHTML = folders.length || notes.length
      ? `${renderFolderBranch(null, byParent, notesByFolder)}<div class="root-drop-zone" data-folder-drop="root">${rootNotes.map(noteItemHtml).join('')}</div>`
      : '<p class="notes-empty">No notes yet.</p>';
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

  const setCollapsed = (fid, closed) => {
    closed ? collapsed.add(fid) : collapsed.delete(fid);
    saveCollapsed();
  };

  treeEl.addEventListener('click', e => {
    const menuBtn = e.target.closest('[data-note-menu], [data-folder-menu]');
    if (menuBtn) {
      const box = menuBtn.getBoundingClientRect();
      const { noteMenu, folderMenu } = menuBtn.dataset;
      if (noteMenu) onNoteMenu(Number(noteMenu), box.left, box.bottom + 4, menuBtn);
      else onFolderMenu(Number(folderMenu), box.left, box.bottom + 4, menuBtn);
      return;
    }
    const noteBtn = e.target.closest('[data-note-id]');
    if (noteBtn) return onSelectNote(Number(noteBtn.dataset.noteId));
    const toggle = e.target.closest('[data-toggle-folder]');
    if (toggle) {
      const fid = Number(toggle.dataset.toggleFolder);
      setCollapsed(fid, !collapsed.has(fid));
      renderTree();
      treeEl.querySelector(`[data-toggle-folder="${fid}"]`)?.focus({ preventScroll: true });
    }
  });

  treeEl.addEventListener('contextmenu', e => {
    const note = e.target.closest('[data-note-row]');
    const folder = e.target.closest('[data-folder-drag]');
    if (!note && !folder) return;
    e.preventDefault();
    if (note) onNoteMenu(Number(note.dataset.noteRow), e.clientX, e.clientY, note.querySelector('.note-select'));
    else onFolderMenu(Number(folder.dataset.folderDrag), e.clientX, e.clientY, folder.querySelector('.folder-name-btn'));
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
    setData: ({ notes: nextNotes, folders: nextFolders, tags: nextTags, searching: nextSearching = searching }) => {
      searching = nextSearching;
      if (nextNotes !== undefined) notes = nextNotes;
      if (nextFolders !== undefined) folders = nextFolders;
      if (nextTags !== undefined) tags = nextTags;
      renderTree();
      renderTags();
    },
    setActiveId: id => { activeId = id; syncSelection(); },
    setFilters: ({ folder, tag }) => { activeFolder = folder; activeTag = tag; renderTree(); renderTags(); },
    updateNoteInPlace: ({ id, title, pinned, folder_id, updated_at }) => {
      const item = notes.find(n => n.id === id);
      if (!item) return;
      Object.assign(item, { title, pinned, folder_id, updated_at });
      syncSelection();
    },
    /** The title being typed, shown before it is saved. The note itself is untouched until then. */
    showDraftTitle: (id, title) => {
      const span = treeEl.querySelector(`[data-note-row="${id}"] .note-item-title`);
      if (span) span.textContent = title;
    },
    /** Open the folders around a note and bring it into view. */
    reveal: id => {
      let fid = notes.find(n => n.id === id)?.folder_id;
      let changed = false;
      while (fid) {
        if (collapsed.has(fid)) {
          setCollapsed(fid, false);
          changed = true;
        }
        fid = folders.find(f => f.id === fid)?.parent_id;
      }
      if (changed) renderTree();
      treeEl.querySelector(`[data-note-row="${id}"]`)?.scrollIntoView({ block: 'nearest' });
    },
    /** Close every folder, or open them all when they are all closed. */
    toggleAll: () => {
      const allClosed = folders.every(f => collapsed.has(f.id));
      folders.forEach(f => (allClosed ? collapsed.delete(f.id) : collapsed.add(f.id)));
      saveCollapsed();
      renderTree();
    },
  };
}
