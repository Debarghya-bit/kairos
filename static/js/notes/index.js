import {
  createFolder, createNote, deleteFolder, deleteNote,
  listFolders, listNotes, listTags, openDailyNote, updateFolder, updateNote,
} from './api.js';
import { createBacklinksPanel } from './backlinks.js';
import {
  ACTIVE_KEY, createDailyCalendarHook, DEFAULT_TEMPLATE, localToday,
  showActionPrompt, showFolderDeleteModal, TABS_KEY, TEMPLATE_KEY,
} from './dialogs.js';
import { createEditor } from './editor.js';
import { bindNotesDomEvents, buildNotesCommands } from './events.js';
import { createGraphView } from './graph.js';
import { createPalette } from './palette.js';
import { createSearchController } from './search.js';
import { createSidebar } from './sidebar.js';
import { createWikilinkAutocomplete } from './wikilinks.js';

export function initNotes() {
  const root = document.querySelector('#view-notes');
  if (!root) return;
  const $ = sel => root.querySelector(sel);

  let allNotes = [];
  let folders = [];
  let tags = [];
  let filter = { q: '', folder: null, tag: null, sort: 'modified' };
  let openTabs = JSON.parse(localStorage.getItem(TABS_KEY) || '[]');
  let graphVisible = false;
  const dailyHook = createDailyCalendarHook();

  const knownTitles = () => {
    const s = new Set();
    allNotes.forEach(n => {
      s.add(n.title.toLowerCase());
      (n.aliases || []).forEach(a => s.add(String(a).toLowerCase()));
    });
    return s;
  };

  let sidebar;
  let backlinks;
  let graph;
  let editor;

  // Secondary refreshes after autosave are batched and only run for what changed.
  let savedRefreshTimer = null;
  let pendingSavedRefresh = { tags: false, backlinks: false, daily: false, noteId: null };
  const runSavedRefresh = async () => {
    savedRefreshTimer = null;
    const work = pendingSavedRefresh;
    pendingSavedRefresh = { tags: false, backlinks: false, daily: false, noteId: null };
    if (work.backlinks && work.noteId && editor.getActiveNote()?.id === work.noteId) {
      backlinks.refreshBacklinks(work.noteId);
    }
    if (work.daily) dailyHook.refresh();
    if (graphVisible) graph.refresh();
    if (work.tags) {
      try {
        tags = await listTags();
        sidebar.setData({ tags });
      } catch {}
    }
    document.dispatchEvent(new CustomEvent('routine:notes-changed'));
  };

  const syncTabs = note => {
    if (note && !openTabs.some(t => t.id === note.id)) {
      openTabs.push({ id: note.id, title: note.title });
    } else if (note) {
      const t = openTabs.find(x => x.id === note.id);
      if (t) t.title = note.title;
    }
    const valid = new Set(allNotes.map(n => n.id));
    if (allNotes.length) openTabs = openTabs.filter(t => valid.has(t.id));
    const activeId = editor.getActiveNote()?.id || note?.id || null;
    localStorage.setItem(TABS_KEY, JSON.stringify(openTabs));
    if (activeId) localStorage.setItem(ACTIVE_KEY, String(activeId));
    else localStorage.removeItem(ACTIVE_KEY);
    editor.renderTabs(openTabs, activeId);
  };

  const refreshLists = async (isTokenValid = () => true) => {
    const [filtered, full, fList, tList] = await Promise.all([
      listNotes({ q: filter.q, folder: filter.folder, tag: filter.tag, sort: filter.sort }),
      (filter.q || filter.folder || filter.tag) ? listNotes({ sort: filter.sort }) : Promise.resolve(null),
      listFolders(),
      listTags(),
    ]);
    if (!isTokenValid()) return;
    folders = fList;
    allNotes = full || filtered;
    tags = tList;
    sidebar.setData({ notes: filtered, folders, tags });
    syncTabs(editor.getActiveNote());
    document.dispatchEvent(new CustomEvent('routine:notes-changed'));
  };

  const openNoteById = async id => {
    if (!id) return;
    const note = await editor.loadNote(id);
    if (!note) return;
    sidebar.setActiveId(note.id);
    syncTabs(note);
    backlinks.refreshBacklinks(note.id);
    backlinks.refreshOutline(note.content);
    if (graphVisible) graph.refresh();
  };

  const createAndOpen = async (title = 'Untitled note') => {
    await editor.flush();
    const note = await createNote({ title, folder_id: typeof filter.folder === 'number' ? filter.folder : null });
    await refreshLists();
    await openNoteById(note.id);
    dailyHook.refresh();
    $('#note-title').focus();
  };

  editor = createEditor({
    elements: {
      shell: $('#notes-workspace'), titleEl: $('#note-title'), textarea: $('#notepad'),
      previewEl: $('#note-preview'), propsEl: $('#note-properties'), propsBody: $('#note-properties-body'),
      statusEl: $('#save-status'), wordCountEl: $('#note-word-count'), pinBtn: $('#note-pin-btn'),
      folderSelect: $('#note-folder-select'), conflictBar: $('#note-conflict-bar'), tabsEl: $('#note-tabs'),
    },
    getKnownTitles: knownTitles,
    onOpenNote: openNoteById,
    onCreateAndOpen: createAndOpen,
    onFilterTag: tag => {
      filter.tag = filter.tag === tag ? null : tag;
      sidebar.setFilters({ folder: filter.folder, tag: filter.tag });
      refreshLists();
    },
    onTitleDraft: (id, draft) => {
      sidebar.updateNoteInPlace({ id, title: draft.trim() || 'Untitled note' });
      backlinks.refreshOutline($('#notepad').value);
    },
    onSaved: saved => {
      // Autosave fires every pause in typing, so only refresh what this save can affect
      // (previously every save re-fetched tags, backlinks, daily dates and the graph).
      const idx = allNotes.findIndex(n => n.id === saved.id);
      const prev = idx !== -1 ? allNotes[idx] : null;
      const same = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
      const titleChanged = !prev || prev.title !== saved.title;
      const aliasesChanged = !prev || !same(prev.aliases, saved.aliases);
      const tagsChanged = !prev || !same(prev.tags, saved.tags);
      if (idx !== -1) allNotes[idx] = { ...allNotes[idx], ...saved };
      sidebar.updateNoteInPlace(saved);
      syncTabs(saved);
      backlinks.refreshOutline(saved.content);
      pendingSavedRefresh.tags ||= tagsChanged;
      pendingSavedRefresh.backlinks ||= titleChanged || aliasesChanged;
      pendingSavedRefresh.daily ||= titleChanged;
      pendingSavedRefresh.noteId = saved.id;
      clearTimeout(savedRefreshTimer);
      savedRefreshTimer = setTimeout(runSavedRefresh, 800);
    },
  });

  sidebar = createSidebar({
    treeEl: $('#note-list'), tagsEl: $('#notes-tag-list'), filterChipEl: $('#notes-active-filter'),
    sortEl: $('#notes-sort'), folderSelect: $('#note-folder-select'),
    onSelectNote: openNoteById,
    onDeleteNote: async id => {
      const wasActive = editor.getActiveNote()?.id === id;
      if (wasActive) editor.clear('Deleting…');
      else await editor.flush();
      await deleteNote(id);
      openTabs = openTabs.filter(t => t.id !== id);
      await refreshLists();
      if (wasActive) {
        const next = openTabs[0]?.id || allNotes[0]?.id;
        if (next) await openNoteById(next);
        else editor.clear('Note deleted. Create a note to begin.');
      }
      dailyHook.refresh();
    },
    onPinNote: async id => {
      const n = allNotes.find(x => x.id === id);
      if (!n) return;
      await editor.flush();
      await updateNote(id, { pinned: !n.pinned }, editor.getActiveNote()?.id === id ? editor.getActiveNote().updated_at : null);
      if (editor.getActiveNote()?.id === id) await editor.loadNote(id);
      await refreshLists();
      sidebar.setActiveId(editor.getActiveNote()?.id || null);
    },
    onCreateFolder: async () => {
      const res = await showActionPrompt(root, { title: 'New folder', placeholder: 'Folder name', confirmLabel: 'Create' });
      if (!res.ok || !res.value.trim()) return;
      await createFolder(res.value.trim(), typeof filter.folder === 'number' ? filter.folder : null);
      await refreshLists();
    },
    onRenameFolder: async fid => {
      const f = folders.find(x => x.id === fid);
      const res = await showActionPrompt(root, { title: 'Rename folder', value: f?.name || '', confirmLabel: 'Rename' });
      if (!res.ok || !res.value.trim()) return;
      await updateFolder(fid, { name: res.value.trim() });
      await refreshLists();
    },
    onDeleteFolderRequest: async fid => {
      const f = folders.find(x => x.id === fid);
      const choice = await showFolderDeleteModal(root, f?.name);
      if (!choice) return;
      await editor.flush();
      await deleteFolder(fid, choice);
      if (filter.folder === fid) filter.folder = null;
      await refreshLists();
      if (choice === 'move') await editor.reloadIfChanged();
      if (editor.getActiveNote() && !allNotes.some(n => n.id === editor.getActiveNote().id)) {
        if (allNotes[0]) await openNoteById(allNotes[0].id);
        else editor.clear('Folder deleted.');
      }
    },
    onMoveNoteToFolder: async (noteId, targetFid) => {
      await editor.flush();
      await updateNote(noteId, { folder_id: targetFid });
      if (editor.getActiveNote()?.id === noteId) await editor.loadNote(noteId);
      await refreshLists();
    },
    onMoveFolder: async (fid, targetParentId) => {
      await updateFolder(fid, { parent_id: targetParentId });
      await refreshLists();
    },
    onToggleTag: tag => {
      filter.tag = filter.tag === tag ? null : tag;
      sidebar.setFilters({ folder: filter.folder, tag: filter.tag });
      refreshLists();
    },
    onClearFilters: ({ folder, tag }) => {
      filter.folder = folder;
      filter.tag = tag;
      sidebar.setFilters({ folder, tag });
      refreshLists();
    },
    onSortChange: sort => { filter.sort = sort; refreshLists(); },
  });

  backlinks = createBacklinksPanel({
    root: $('#notes-right-panel'), linkedEl: $('#backlinks-linked'),
    unlinkedEl: $('#backlinks-unlinked'), outlineEl: $('#notes-outline-list'),
    onOpenNote: openNoteById,
    onJumpHeading: (text, line) => editor.jumpToHeading(text, line),
    onLinkedMention: async sourceId => {
      if (editor.getActiveNote()?.id === sourceId) await editor.loadNote(sourceId);
      await refreshLists();
    },
  });

  createSearchController({
    inputEl: $('#notes-search'), clearBtn: $('#notes-search-clear'),
    onResults: async (q, isValid) => { filter.q = q; await refreshLists(isValid); },
  });

  createWikilinkAutocomplete({
    textarea: $('#notepad'), popup: $('#wikilink-autocomplete'), getNotes: () => allNotes,
    onInsert: () => $('#notepad').dispatchEvent(new Event('input', { bubbles: true })),
    onCreateTarget: async title => { await createNote({ title }); await refreshLists(); },
  });

  graph = createGraphView({
    root: $('#notes-graph-panel'), canvas: $('#notes-graph-canvas'), tooltipEl: $('#notes-graph-tooltip'),
    filterEl: $('#graph-filter'), orphansEl: $('#graph-orphans'), localEl: $('#graph-local'),
    depthEl: $('#graph-depth'), getActiveNoteId: () => editor.getActiveNote()?.id || null,
    onOpenNode: async node => {
      if (node.ghost) await createAndOpen(node.title);
      else await openNoteById(node.id);
      toggleGraph(false);
    },
  });

  const toggleGraph = async force => {
    graphVisible = force !== undefined ? force : !graphVisible;
    $('#notes-graph-toggle').classList.toggle('is-active', graphVisible);
    $('#notes-editor-shell').hidden = graphVisible;
    if (graphVisible) await graph.show();
    else graph.hide();
  };

  const openToday = async () => {
    await editor.flush();
    const res = await openDailyNote(localToday(), localStorage.getItem(TEMPLATE_KEY) || DEFAULT_TEMPLATE);
    await refreshLists();
    await openNoteById(res.note.id);
    dailyHook.refresh();
  };

  const palette = createPalette({
    overlayEl: $('#notes-palette-overlay'), inputEl: $('#notes-palette-input'),
    listEl: $('#notes-palette-list'), hintEl: $('#notes-palette-hint'),
    getNotes: () => allNotes, onOpenNote: openNoteById, onCreateNote: createAndOpen,
    getCommands: () => buildNotesCommands({ root, editor, toggleGraph, openToday, createAndOpen, refreshLists }),
  });

  const closeTabById = async cid => {
    openTabs = openTabs.filter(t => t.id !== cid);
    if (editor.getActiveNote()?.id === cid) {
      const nextId = openTabs[openTabs.length - 1]?.id || null;
      if (nextId) await openNoteById(nextId);
      else { editor.clear(); syncTabs(null); }
    } else syncTabs(editor.getActiveNote());
  };

  bindNotesDomEvents({
    root, editor, graph, palette, createAndOpen, openToday, toggleGraph, openNoteById, refreshLists, closeTabById,
  });

  document.addEventListener('routine:open-note', async event => {
    const id = Number(event.detail?.id);
    if (!id) return;
    await editor.flush();
    await openNoteById(id);
  });

  document.addEventListener('routine:view-changed', event => {
    if (event.detail?.view === 'notes') editor.reloadIfChanged();
  });

  document.addEventListener('routine:open-daily-note', () => {
    openToday();
  });

  document.addEventListener('routine:create-note', () => {
    createAndOpen();
  });

  // keepalive lets the final save complete even though the page is going away.
  window.addEventListener('pagehide', () => { editor.flush({ keepalive: true }); });

  (async () => {
    await refreshLists();
    const savedActive = Number(localStorage.getItem(ACTIVE_KEY));
    const initialId = allNotes.some(n => n.id === savedActive) ? savedActive : (allNotes[0]?.id || null);
    if (initialId) await openNoteById(initialId);
    else editor.clear('Create your first note to start.');
    dailyHook.refresh();
  })().catch(() => editor.clear('Could not load notes.'));
}
