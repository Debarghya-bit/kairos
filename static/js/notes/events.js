import { importNotesFiles } from './api.js';
import { DEFAULT_TEMPLATE, showActionPrompt, TEMPLATE_KEY } from './dialogs.js';

/** Every notes command. `shortcut` is both what the palette shows and the keys that run it; `also` is a second one. */
export function buildNotesCommands({
  root, editor, palette, toggleGraph, openToday, createAndOpen, newFolder, stepTrail, insertTemplate, openFind, closeTab,
  openReview, openTrash, search,
}) {
  return [
    { label: 'Open note…', shortcut: 'Ctrl+O', also: 'Ctrl+K', palette: true, run: () => palette.toggle('switcher') },
    { label: 'Command palette', shortcut: 'Ctrl+P', also: 'Ctrl+Shift+P', palette: true, run: () => palette.toggle('commands') },
    { label: 'New note', shortcut: 'Ctrl+N', run: () => createAndOpen() },
    { label: 'New folder', run: () => newFolder() },
    { label: "Open today's daily note", run: openToday },
    { label: 'Weekly review: this week', run: () => openReview(0) },
    { label: 'Weekly review: last week', run: () => openReview(-7) },
    { label: 'Insert template', run: insertTemplate },
    { label: 'Find in this note', shortcut: 'Ctrl+F', run: openFind },
    { label: 'Switch between editing and reading', shortcut: 'Ctrl+E', run: editor.toggleReading },
    { label: 'Show source and preview side by side', run: () => editor.setMode('split') },
    { label: 'Find notes that nothing links to', run: () => search('is:orphan') },
    { label: 'Find notes with broken links', run: () => search('is:broken') },
    { label: 'Graph view', shortcut: 'Ctrl+G', run: () => toggleGraph() },
    { label: 'Back', shortcut: 'Alt+←', run: () => stepTrail(-1) },
    { label: 'Forward', shortcut: 'Alt+→', run: () => stepTrail(1) },
    { label: 'Close this tab', shortcut: 'Ctrl+W', run: closeTab },
    { label: 'Export all notes (.zip)', run: () => { window.location.href = '/api/notes/export'; } },
    { label: 'Import .md or .zip notes', run: () => root.querySelector('#notes-import-input').click() },
    { label: 'Trash', run: openTrash },
    {
      label: 'Edit daily note template',
      run: async () => {
        const res = await showActionPrompt(root, {
          title: 'Daily note template ({{date}})',
          value: localStorage.getItem(TEMPLATE_KEY) || DEFAULT_TEMPLATE,
          confirmLabel: 'Save template',
          isTextarea: true,
        });
        if (res.ok) localStorage.setItem(TEMPLATE_KEY, res.value);
      },
    },
  ];
}

export function bindNotesDomEvents({
  root, editor, graph, palette, sidebar, createAndOpen, newFolder, openToday, toggleGraph, stepTrail,
  openNoteById, refreshLists, closeTabById, changeNote, togglePin, openReview, openTrash,
}) {
  const $ = sel => root.querySelector(sel);
  const workspace = $('#notes-workspace');
  const focusBtn = $('#notes-focus-toggle');
  const rightToggleBtn = $('#notes-right-toggle');

  const closeAllMenus = (restoreFocusBtn = null) => {
    root.querySelectorAll('.notes-dropdown-menu').forEach(menu => {
      if (!menu.hidden) menu.hidden = true;
    });
    root.querySelectorAll('[data-notes-menu-toggle]').forEach(btn => {
      btn.setAttribute('aria-expanded', 'false');
    });
    restoreFocusBtn?.focus();
  };

  const setFocusMode = active => {
    if (!workspace) return;
    workspace.classList.toggle('is-focus-mode', active);
    if (focusBtn) {
      focusBtn.classList.toggle('is-active', active);
      focusBtn.setAttribute('aria-pressed', String(active));
    }
  };

  const setRightCollapsed = collapsed => {
    if (!workspace) return;
    workspace.classList.toggle('is-right-collapsed', collapsed);
    if (rightToggleBtn) {
      rightToggleBtn.setAttribute('aria-expanded', String(!collapsed));
    }
  };

  root.addEventListener('click', async e => {
    const menuToggle = e.target.closest('[data-notes-menu-toggle]');
    if (menuToggle) {
      const targetMenu = root.querySelector(`#${menuToggle.dataset.notesMenuToggle}`);
      const willOpen = Boolean(targetMenu?.hidden);
      closeAllMenus();
      if (targetMenu && willOpen) {
        targetMenu.hidden = false;
        menuToggle.setAttribute('aria-expanded', 'true');
      }
      return;
    }

    if (e.target.closest('.notes-dropdown-menu .notes-menu-item')) {
      closeAllMenus();
    } else if (!e.target.closest('.notes-menu-wrap')) {
      closeAllMenus();
    }

    if (e.target.closest('[data-action="toggle-focus-mode"]')) {
      setFocusMode(!workspace?.classList.contains('is-focus-mode'));
      return;
    }
    if (e.target.closest('[data-action="toggle-right-panel"]')) {
      setRightCollapsed(!workspace?.classList.contains('is-right-collapsed'));
      return;
    }
    if (e.target.closest('[data-action="collapse-right-panel"]')) {
      setRightCollapsed(true);
      return;
    }

    if (e.target.closest('[data-action="new-note"]')) return createAndOpen();
    if (e.target.closest('[data-action="new-folder"]')) return newFolder();
    if (e.target.closest('[data-action="toggle-folders"]')) return sidebar.toggleAll();
    if (e.target.closest('#note-back')) return stepTrail(-1);
    if (e.target.closest('#note-forward')) return stepTrail(1);
    if (e.target.closest('[data-action="daily-note"]')) return openToday();
    if (e.target.closest('[data-action="weekly-review"]')) return openReview(0);
    if (e.target.closest('[data-action="notes-trash"]')) return openTrash();
    if (e.target.closest('[data-action="toggle-graph"]')) return toggleGraph();
    if (e.target.closest('[data-action="quick-switcher"]')) return palette.open('switcher');
    if (e.target.closest('[data-action="command-palette"]')) return palette.open('commands');
    if (e.target.closest('[data-action="export-notes"]')) { window.location.href = '/api/notes/export'; return; }
    if (e.target.closest('[data-action="import-notes"]')) { $('#notes-import-input').click(); return; }
    if (e.target.closest('[data-action="toggle-notes-sidebar"]')) {
      setFocusMode(false);
      workspace.classList.toggle('is-sidebar-open');
      return;
    }
    if (e.target.closest('[data-action="toggle-notes-backlinks"]')) {
      setFocusMode(false);
      setRightCollapsed(false);
      workspace.classList.toggle('is-right-open');
      return;
    }

    const modeBtn = e.target.closest('[data-notes-mode]');
    if (modeBtn) return editor.setMode(modeBtn.dataset.notesMode);
    const fmtBtn = e.target.closest('[data-md-action]');
    if (fmtBtn) return editor.wrapSelection(fmtBtn.dataset.mdAction);

    if (e.target.closest('#note-pin-btn')) {
      const cur = editor.getActiveNote();
      return cur && togglePin(cur.id);
    }

    const tabOpen = e.target.closest('[data-tab-open]');
    if (tabOpen) return openNoteById(Number(tabOpen.dataset.tabOpen));
    const tabClose = e.target.closest('[data-tab-close]');
    if (tabClose) return closeTabById(Number(tabClose.dataset.tabClose));

    if (e.target.closest('#graph-zoom-in')) graph.zoomBy(1.35);
    if (e.target.closest('#graph-zoom-out')) graph.zoomBy(1 / 1.35);
    if (e.target.closest('#graph-reset')) graph.fit();
    const cog = e.target.closest('#graph-settings-toggle');
    if (cog) {
      const panel = $('#graph-settings');
      panel.hidden = !panel.hidden;
      cog.setAttribute('aria-expanded', String(!panel.hidden));
    }
  });

  $('#note-folder-select').addEventListener('change', e => {
    const cur = editor.getActiveNote();
    if (cur) changeNote(cur.id, { folder_id: e.target.value ? Number(e.target.value) : null });
  });

  $('#notes-import-input').addEventListener('change', async e => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    if (!files.length) return;
    const fd = new FormData();
    files.forEach(f => fd.append('files', f));
    try {
      const res = await importNotesFiles(fd);
      await refreshLists();
      if (res.notes?.[0]) await openNoteById(res.notes[0].id);
      $('#save-status').textContent = `Imported ${res.count} notes`;
    } catch (err) {
      $('#save-status').textContent = err.message || 'Import failed';
    }
  });

  document.addEventListener('click', e => {
    if (!e.target.closest('#view-notes .notes-menu-wrap')) closeAllMenus();
  });

  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !root.classList.contains('is-active')) return;
    const openMenu = root.querySelector('.notes-dropdown-menu:not([hidden])');
    if (openMenu) {
      const toggleBtn = root.querySelector(`[data-notes-menu-toggle="${openMenu.id}"]`);
      closeAllMenus(toggleBtn);
      return;
    }
    const hasOverlay =
      !$('#notes-palette-overlay')?.hidden ||
      !$('#notes-action-modal')?.hidden ||
      !$('#notes-folder-delete-modal')?.hidden ||
      !$('#wikilink-autocomplete')?.hidden ||
      Boolean(document.querySelector('dialog[open]'));
    if (!hasOverlay && workspace?.classList.contains('is-focus-mode')) {
      setFocusMode(false);
    }
  });
}
