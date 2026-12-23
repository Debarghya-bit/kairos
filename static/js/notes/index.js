import {
  createFolder, createNote, deleteFolder, deleteNote, getNote,
  listFolders, listNotes, listTags, openDailyNote, updateFolder, updateNote,
  deleteForever, emptyTrash, listTrash, openWeeklyReview, restoreNote,
} from './api.js';
import { createBacklinksPanel } from './backlinks.js';
import {
  ACTIVE_KEY, createDailyCalendarHook, DEFAULT_TEMPLATE,
  showActionPrompt, showFolderDeleteModal, TABS_KEY, TEMPLATE_KEY,
} from './dialogs.js';
import { createEditor } from './editor.js';
import { bindNotesDomEvents, buildNotesCommands } from './events.js';
import { createFindBar } from './find.js';
import { createGraphView } from './graph.js';
import { createGraphSettings } from './graph_settings.js';
import { createContextMenu } from './menu.js';
import { createPalette } from './palette.js';
import { createPreviewCard } from './preview_card.js';
import { createSearchController } from './search.js';
import { createSidebar } from './sidebar.js';
import { localDateString } from '../task-format.js';
import { keepLinkable, TITLE_MARKS } from './text_edit.js';
import { createWikilinkAutocomplete } from './wikilinks.js';

export function initNotes() {
  const root = document.querySelector('#view-notes');
  if (!root) return;
  const $ = sel => root.querySelector(sel);

  let allNotes = [];
  let listed = false; // whether allNotes has been read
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
  let localGraph;
  let editor;

  /** Run an action and show its error in the status bar instead of losing it. */
  const guarded = action => async (...args) => {
    try {
      return await action(...args);
    } catch (err) {
      editor.setStatus(err.message || 'That did not work.', true);
    }
  };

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
    graph.refresh();
    localGraph.refresh();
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
    if (listed) openTabs = openTabs.filter(t => valid.has(t.id));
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
    listed = true;
    tags = tList;
    sidebar.setData({ notes: filtered, folders, tags, searching: Boolean(filter.q) });
    syncTabs(editor.getActiveNote());
    document.dispatchEvent(new CustomEvent('routine:notes-changed'));
  };

  const showList = guarded(() => refreshLists());

  // Notes visited, for Back and Forward.
  let trail = [];
  let trailAt = -1;
  const syncTrail = () => {
    $('#note-back').disabled = trailAt <= 0;
    $('#note-forward').disabled = trailAt >= trail.length - 1;
  };

  /** `at` is the note's place in the trail when Back or Forward opens it. */
  const openNoteById = guarded(async (id, { at } = {}) => {
    if (!id) return;
    const note = await editor.loadNote(id);
    if (!note) return;
    toggleGraph(false);
    if (at !== undefined) trailAt = at;
    else if (trail[trailAt] !== note.id) {
      trail = [...trail.slice(0, trailAt + 1), note.id].slice(-60);
      trailAt = trail.length - 1;
    }
    syncTrail();
    sidebar.setActiveId(note.id);
    sidebar.reveal(note.id);
    syncTabs(note);
    backlinks.refreshBacklinks(note.id);
    backlinks.showProject(note);
    backlinks.refreshOutline(note.content);
    localGraph.refresh();
  });

  const stepTrail = by => {
    const known = new Set(allNotes.map(n => n.id));
    let at = trailAt + by;
    while (trail[at] !== undefined && !known.has(trail[at])) at += by; // deleted since
    if (trail[at] === undefined) return;
    return openNoteById(trail[at], { at });
  };

  const createAndOpen = guarded(async (title = 'Untitled note', folderId = typeof filter.folder === 'number' ? filter.folder : null) => {
    if (!(await editor.settle())) return;
    const note = await createNote({ title: title.replace(TITLE_MARKS, ''), folder_id: folderId });
    await refreshLists();
    await openNoteById(note.id);
    dailyHook.refresh();
    $('#note-title').focus();
    $('#note-title').select();
  });

  const newFolder = guarded(async (parentId = typeof filter.folder === 'number' ? filter.folder : null) => {
    const res = await showActionPrompt(root, { title: 'New folder', placeholder: 'Folder name', confirmLabel: 'Create' });
    if (!res.ok || !res.value.trim()) return;
    await createFolder(res.value.trim(), parentId);
    await refreshLists();
  });

  /** The folder and all folders around it, outermost first. */
  const folderChain = id => {
    const chain = [];
    for (let f = folders.find(x => x.id === id); f && chain.length < 20; f = folders.find(x => x.id === f.parent_id)) chain.unshift(f);
    return chain;
  };
  const folderPath = id => folderChain(id).map(f => f.name).join('/');

  const filterByTag = tag => {
    filter.tag = filter.tag === tag ? null : tag;
    sidebar.setFilters({ folder: filter.folder, tag: filter.tag });
    showList();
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
    onFilterTag: filterByTag,
    onTitleDraft: (id, draft) => {
      sidebar.showDraftTitle(id, draft.trim() || 'Untitled note');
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

  /** No note is open: the panel beside the editor shows nothing either. */
  const showNoNote = message => {
    editor.clear(message);
    backlinks.refreshBacklinks(null);
    localGraph.refresh();
  };

  const deleteById = guarded(async id => {
    const note = allNotes.find(n => n.id === id);
    if (!note || !window.confirm(`Move “${note.title}” to the trash? You can restore it for 30 days.`)) return;
    const wasActive = editor.getActiveNote()?.id === id;
    if (wasActive && !(await editor.settle())) return; // the trash must hold the newest text
    await deleteNote(id);
    if (wasActive) editor.clear('Note moved to the trash.');
    openTabs = openTabs.filter(t => t.id !== id);
    await refreshLists();
    if (wasActive) {
      const next = openTabs[0]?.id || allNotes[0]?.id;
      if (next) await openNoteById(next);
      else showNoNote('Note moved to the trash. Create a note to begin.');
    }
    dailyHook.refresh();
  });

  /** Change a note from outside the editor, then show the result in both places. */
  const changeNote = guarded(async (id, change) => {
    const open = editor.getActiveNote()?.id === id;
    if (open && !(await editor.settle())) return;
    await updateNote(id, change);
    if (open) await editor.loadNote(id);
    await refreshLists();
    sidebar.setActiveId(editor.getActiveNote()?.id || null);
    if ('title' in change) await editor.reloadIfChanged(); // links in the open note were rewritten
  });

  const togglePin = id => changeNote(id, { pinned: !allNotes.find(n => n.id === id)?.pinned });

  const renameNote = async id => {
    const res = await showActionPrompt(root, { title: 'Rename note', value: allNotes.find(n => n.id === id)?.title, confirmLabel: 'Rename', onInput: keepLinkable });
    if (res.ok && res.value.trim()) await changeNote(id, { title: res.value.trim() });
  };

  const moveNote = id => palette.pick('Move to folder…', [
    { label: 'No folder', run: () => changeNote(id, { folder_id: null }) },
    ...folders.map(f => ({ label: folderPath(f.id), run: () => changeNote(id, { folder_id: f.id }) })),
  ]);

  const renameFolder = guarded(async fid => {
    const res = await showActionPrompt(root, { title: 'Rename folder', value: folders.find(x => x.id === fid)?.name || '', confirmLabel: 'Rename' });
    if (!res.ok || !res.value.trim()) return;
    await updateFolder(fid, { name: res.value.trim() });
    await refreshLists();
  });

  const removeFolder = guarded(async fid => {
    const choice = await showFolderDeleteModal(root, folders.find(x => x.id === fid)?.name);
    if (!choice) return;
    await editor.flush();
    const holdsOpenNote = folderChain(editor.getActiveNote()?.folder_id).some(f => f.id === fid);
    if (choice === 'delete' && holdsOpenNote && !(await editor.settle())) return;
    await deleteFolder(fid, choice);
    if (filter.folder === fid) sidebar.setFilters({ folder: (filter.folder = null), tag: filter.tag });
    await refreshLists();
    if (choice === 'move') await editor.reloadIfChanged();
    if (editor.getActiveNote() && !allNotes.some(n => n.id === editor.getActiveNote().id)) {
      showNoNote('Folder deleted.');
      if (allNotes[0]) await openNoteById(allNotes[0].id);
    }
  });

  const menu = createContextMenu(root);

  sidebar = createSidebar({
    treeEl: $('#note-list'), tagsEl: $('#notes-tag-list'), filterChipEl: $('#notes-active-filter'),
    sortEl: $('#notes-sort'), folderSelect: $('#note-folder-select'),
    onSelectNote: openNoteById,
    onNoteMenu: (id, x, y, from) => menu.open(x, y, [
      { label: allNotes.find(n => n.id === id)?.pinned ? 'Unpin' : 'Pin', run: () => togglePin(id) },
      { label: 'Rename…', run: () => renameNote(id) },
      { label: 'Move to…', run: () => moveNote(id) },
      null,
      { label: 'Delete…', danger: true, run: () => deleteById(id) },
    ], from),
    onFolderMenu: (id, x, y, from) => menu.open(x, y, [
      { label: 'New note here', run: () => createAndOpen(undefined, id) },
      { label: 'New folder here…', run: () => newFolder(id) },
      { label: 'Show only this folder', run: () => {
        filter.folder = id;
        sidebar.setFilters({ folder: id, tag: filter.tag });
        showList();
      } },
      null,
      { label: 'Rename…', run: () => renameFolder(id) },
      { label: 'Delete…', danger: true, run: () => removeFolder(id) },
    ], from),
    onMoveNoteToFolder: (noteId, folder_id) => changeNote(noteId, { folder_id }),
    onMoveFolder: guarded(async (fid, targetParentId) => {
      await updateFolder(fid, { parent_id: targetParentId });
      await refreshLists();
    }),
    onToggleTag: filterByTag,
    onClearFilters: ({ folder, tag }) => {
      filter.folder = folder;
      filter.tag = tag;
      sidebar.setFilters({ folder, tag });
      showList();
    },
    onSortChange: sort => { filter.sort = sort; showList(); },
  });

  backlinks = createBacklinksPanel({
    root: $('#notes-right-panel'), linkedEl: $('#backlinks-linked'),
    unlinkedEl: $('#backlinks-unlinked'), outgoingEl: $('#outgoing-links'), outlineEl: $('#notes-outline-list'),
    getKnownTitles: knownTitles,
    onOpenNote: openNoteById,
    onOpenLink: editor.openLink,
    onProject: async (id, project_id) => {
      await changeNote(id, { project_id });
      backlinks.refreshBacklinks(id);
    },
    onTab: tab => (tab === 'graph' ? localGraph.show() : localGraph.hide()),
    onJumpHeading: (text, line) => editor.jumpToHeading(text, line),
    onLinkedMention: async sourceId => {
      if (editor.getActiveNote()?.id === sourceId) await editor.loadNote(sourceId);
      await refreshLists();
    },
  });

  createSearchController({
    inputEl: $('#notes-search'), clearBtn: $('#notes-search-clear'),
    onResults: guarded(async (q, isValid) => { filter.q = q; await refreshLists(isValid); }),
  });

  createWikilinkAutocomplete({
    textarea: $('#notepad'), popup: $('#wikilink-autocomplete'), getNotes: () => allNotes, getTags: () => tags,
    onCreateTarget: guarded(async title => {
      await createNote({ title });
      await refreshLists();
      editor.refreshPreview();
    }),
  });

  const graphSettings = createGraphSettings({
    panel: $('#graph-settings'), groupsEl: $('#graph-groups'),
    onChange: what => {
      graph.update(what);
      localGraph.update(what);
    },
  });
  const openNode = async node => {
    if (node.tag) {
      toggleGraph(false);
      if (filter.tag !== node.tags[0]) filterByTag(node.tags[0]);
    } else if (node.ghost) await createAndOpen(node.title);
    else await openNoteById(node.id);
  };
  const activeId = () => editor.getActiveNote()?.id || null;
  graph = createGraphView({
    canvas: $('#notes-graph-canvas'), tooltipEl: $('#notes-graph-tooltip'), countEl: $('#graph-count'),
    getSettings: graphSettings.get, getActiveNoteId: activeId, getFolderPath: folderPath, onOpenNode: openNode,
  });
  // The right panel's graph: the open note and what it touches, in the same style.
  localGraph = createGraphView({
    canvas: $('#notes-local-graph'), getActiveNoteId: activeId, getFolderPath: folderPath, onOpenNode: openNode,
    getSettings: () => ({ ...graphSettings.get(), local: true, depth: 1, q: '', orphans: true, distance: 45 }),
  });

  const toggleGraph = guarded(async (force = !graphVisible) => {
    if (force === graphVisible) return;
    graphVisible = force;
    $('#notes-graph-toggle').classList.toggle('is-active', force);
    $('#notes-graph-toggle').setAttribute('aria-pressed', String(force));
    $('#notes-editor-shell').hidden = force;
    $('#notes-graph-panel').hidden = !force;
    if (force) await graph.show();
    else graph.hide();
  });

  const findBar = createFindBar({
    bar: $('#note-find'), textarea: $('#notepad'), previewEl: $('#note-preview'), getMode: editor.getMode,
  });

  createPreviewCard({
    root, getKnownTitles: knownTitles, getOpenTitle: () => editor.getActiveNote()?.title, onOpenLink: editor.openLink,
  });

  /** Insert a note from the "Templates" folder at the caret. */
  const insertTemplate = () => {
    const ids = new Set(folders.filter(f => f.name.toLowerCase() === 'templates').map(f => f.id));
    const list = allNotes.filter(n => ids.has(n.folder_id));
    if (!editor.getActiveNote()) return editor.setStatus('Open a note first.', true);
    if (!list.length) return editor.setStatus('Put notes in a folder named “Templates” to use them here.', true);
    palette.pick('Insert template…', list.map(n => ({
      label: n.title,
      run: guarded(async () => {
        const { content } = await getNote(n.id);
        const values = { date: localDateString(), time: new Date().toTimeString().slice(0, 5), title: $('#note-title').value };
        if (editor.getMode() === 'reading') editor.setMode('split');
        editor.insertText(content.replace(/\{\{(date|time|title)\}\}/g, (_, key) => values[key]));
      }),
    })));
  };

  const openToday = guarded(async () => {
    if (!(await editor.settle())) return;
    const res = await openDailyNote(localDateString(), localStorage.getItem(TEMPLATE_KEY) || DEFAULT_TEMPLATE);
    await refreshLists();
    await openNoteById(res.note.id);
    dailyHook.refresh();
  });

  /** The review of the week `daysAgo` days from today: 0 for this week, -7 for the last one. */
  const openReview = guarded(async offset => {
    if (!(await editor.settle())) return;
    const day = new Date();
    day.setDate(day.getDate() + offset);
    const res = await openWeeklyReview(localDateString(), localDateString(day));
    await refreshLists();
    await openNoteById(res.note.id);
  });

  const openTrash = guarded(async () => {
    const trash = await listTrash();
    const erase = (question, remove) => guarded(async () => {
      if (window.confirm(`${question} This cannot be undone.`)) await remove();
      await openTrash();
    });
    palette.pick(trash.length ? 'Trash: choose a note…' : 'The trash is empty', [
      ...trash.map(n => ({
        label: `${n.title} · ${n.days_left} ${n.days_left === 1 ? 'day' : 'days'} left`,
        run: () => palette.pick(`“${n.title}”…`, [
          { label: 'Restore', run: guarded(async () => {
            const note = await restoreNote(n.id);
            await refreshLists();
            await openNoteById(note.id);
          }) },
          { label: 'Delete forever…', run: erase(`Delete “${n.title}” forever?`, () => deleteForever(n.id)) },
          { label: 'Back to the trash', run: openTrash },
        ]),
      })),
      ...(trash.length ? [{ label: 'Empty the trash…', run: erase('Delete every note in the trash forever?', emptyTrash) }] : []),
    ]);
  });

  const palette = createPalette({
    overlayEl: $('#notes-palette-overlay'), inputEl: $('#notes-palette-input'),
    listEl: $('#notes-palette-list'), hintEl: $('#notes-palette-hint'),
    getNotes: () => allNotes, onOpenNote: openNoteById, onCreateNote: createAndOpen,
    getCommands: () => commands,
  });
  const commands = buildNotesCommands({
    root, editor, palette, toggleGraph, openToday, createAndOpen, newFolder, stepTrail, insertTemplate, openReview, openTrash,
    search: q => {
      $('#notes-search').value = q;
      $('#notes-search').dispatchEvent(new Event('input'));
    },
    openFind: () => { if (!graphVisible) findBar.open(); },
    closeTab: () => { if (activeId()) closeTabById(activeId()); },
  });

  const closeTabById = async cid => {
    const isOpen = editor.getActiveNote()?.id === cid;
    if (isOpen && !(await editor.settle())) return;
    openTabs = openTabs.filter(t => t.id !== cid);
    if (isOpen) {
      const nextId = openTabs[openTabs.length - 1]?.id || null;
      if (nextId) await openNoteById(nextId);
      else { showNoNote(); syncTabs(null); }
    } else syncTabs(editor.getActiveNote());
  };

  bindNotesDomEvents({
    root, editor, graph, palette, sidebar, createAndOpen, newFolder, openToday, toggleGraph, stepTrail,
    openNoteById, refreshLists, closeTabById, changeNote, togglePin, openReview, openTrash,
  });

  // Notes load when they are first needed, not at start-up. `openLast` is false when the
  // caller opens a note of its own right after.
  let loading = null;
  const ensureLoaded = ({ openLast = true } = {}) => {
    loading ??= (async () => {
      await refreshLists();
      if (!openLast) return;
      const savedActive = Number(localStorage.getItem(ACTIVE_KEY));
      const initialId = allNotes.some(n => n.id === savedActive) ? savedActive : (allNotes[0]?.id || null);
      if (initialId) await openNoteById(initialId);
      else editor.clear('Create your first note to start.');
    })().catch(() => {
      loading = null; // opening Notes again retries
      editor.clear('Could not load notes.');
    });
    return loading;
  };

  document.addEventListener('routine:open-note', async event => {
    const id = Number(event.detail?.id);
    if (!id) return;
    await ensureLoaded({ openLast: false });
    if (!allNotes.some(n => n.id === id)) await showList(); // made on another page
    await openNoteById(id);
  });

  document.addEventListener('routine:view-changed', event => {
    if (event.detail?.view === 'notes') {
      if (loading) editor.reloadIfChanged();
      else ensureLoaded();
    }
    if (event.detail?.view === 'tasks') dailyHook.refresh(); // dots in the mini calendar
  });
  // The morning question about overdue tasks can open on top of a note and rewrite its lines.
  document.addEventListener('routine:tasks-changed', () => {
    if (loading && document.querySelector('#view-notes').classList.contains('is-active')) editor.reloadIfChanged();
  });

  document.addEventListener('routine:open-daily-note', async () => {
    await ensureLoaded({ openLast: false });
    openToday();
  });

  document.addEventListener('routine:create-note', async () => {
    await ensureLoaded({ openLast: false });
    createAndOpen();
  });

  // keepalive lets the final save complete even though the page is going away.
  window.addEventListener('pagehide', () => { editor.flush({ keepalive: true }); });

  editor.clear('Loading notes…'); // nothing can be typed until a note is open
}
