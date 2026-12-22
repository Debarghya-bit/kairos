import { ApiConflictError, getNote, resolveNoteByTitle, updateNote } from './api.js';
import { applyMarkdownAction, renderPropertiesPanel, resolveEmbedsInContainer } from './editor_helpers.js';
import { extractHeadings, renderMarkdownToElement } from './markdown.js';
import { escapeHtml } from '../text.js';

export function createEditor({ elements, getKnownTitles, onSaved, onOpenNote, onCreateAndOpen, onFilterTag, onTitleDraft }) {
  const {
    shell, titleEl, textarea, previewEl, propsEl, propsBody,
    statusEl, wordCountEl, pinBtn, folderSelect, conflictBar, tabsEl,
  } = elements;

  let activeNote = null;
  let expectedUpdatedAt = null;
  let timer = null;
  let derivedTimer = null;
  let pendingSnapshot = null;
  let inFlightPromise = null;
  let openToken = 0;
  let mode = localStorage.getItem('routine.notes.mode') || 'split';
  let conflictServerNote = null;

  const statusWrap = statusEl.closest('.save-status-wrap');
  const setStatus = (msg, isError = false) => {
    statusEl.textContent = msg;
    statusEl.classList.toggle('is-error', Boolean(isError));
    if (statusWrap) {
      let state = 'idle';
      if (isError) state = 'error';
      else if (msg === 'Saving…' || msg === 'Unsaved changes…') state = 'saving';
      else if (msg === 'Saved' || String(msg).startsWith('Saved ·')) state = 'saved';
      statusWrap.dataset.saveState = state;
    }
  };

  const updateWordCount = text => {
    const body = String(text || '').trim();
    const words = body ? body.split(/\s+/).length : 0;
    const readMins = words ? Math.max(1, Math.ceil(words / 200)) : 0;
    wordCountEl.textContent = `${words} ${words === 1 ? 'word' : 'words'} · ${text.length} chars · ${readMins} min read`;
  };

  const renderPreview = async () => {
    if (mode === 'source' || !activeNote) return;
    renderMarkdownToElement(previewEl, textarea.value, getKnownTitles());
    await resolveEmbedsInContainer(previewEl, new Set([activeNote.title.toLowerCase()]), 1, getKnownTitles);
  };

  const setMode = nextMode => {
    if (!['source', 'split', 'reading'].includes(nextMode)) return;
    mode = nextMode;
    localStorage.setItem('routine.notes.mode', mode);
    shell.dataset.editorMode = mode;
    document.querySelectorAll('[data-notes-mode]').forEach(btn => {
      const active = btn.dataset.notesMode === mode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    renderPreview();
  };

  const performSave = async (snap, { keepalive = false } = {}) => {
    if (!snap || !snap.id) return;
    // Let an earlier save finish first and send the version it produced; otherwise typing
    // during a save raises a false conflict. An unload save cannot wait.
    if (!keepalive && inFlightPromise) await inFlightPromise;
    const expected = activeNote && activeNote.id === snap.id ? expectedUpdatedAt : snap.expectedUpdatedAt;
    setStatus('Saving…');
    try {
      const saved = await updateNote(snap.id, { title: snap.title, content: snap.content }, expected, { keepalive });
      if (activeNote && activeNote.id === saved.id) {
        activeNote = saved;
        expectedUpdatedAt = saved.updated_at;
        if (titleEl.value.trim() !== saved.title && document.activeElement !== titleEl) {
          titleEl.value = saved.title;
        }
        // A rename also rewrites links to the note inside itself; keep that, or the next save undoes it.
        if (saved.content !== snap.content && textarea.value === snap.content) textarea.value = saved.content;
        conflictBar.hidden = true;
        conflictServerNote = null;
      }
      const renameMsg = saved.updated_links_count
        ? `Saved · updated ${saved.updated_links_count} ${saved.updated_links_count === 1 ? 'link' : 'links'}`
        : 'Saved';
      setStatus(renameMsg);
      onSaved(saved);
    } catch (err) {
      if (err instanceof ApiConflictError) {
        conflictServerNote = err.serverNote;
        conflictBar.hidden = false;
        setStatus('Save conflict detected', true);
      } else {
        // A snapshot taken while this save was in flight is newer: keep it, not this one.
        if (!pendingSnapshot) pendingSnapshot = snap;
        setStatus('Save failed — retry', true);
      }
    }
  };

  // Only the latest save may clear the marker, so an older one finishing does not hide it.
  const trackSave = promise => {
    inFlightPromise = promise;
    promise.finally(() => { if (inFlightPromise === promise) inFlightPromise = null; });
    return promise;
  };

  const flush = async ({ keepalive = false } = {}) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pendingSnapshot) {
      const snap = pendingSnapshot;
      pendingSnapshot = null;
      await trackSave(performSave(snap, { keepalive }));
    } else if (inFlightPromise) {
      await inFlightPromise;
    }
  };

  const scheduleSave = () => {
    if (!activeNote || !activeNote.id) return;
    const snap = {
      id: activeNote.id,
      title: titleEl.value,
      content: textarea.value,
      expectedUpdatedAt,
    };
    pendingSnapshot = snap;
    // Re-rendering markdown, properties and outline on every keystroke is costly for
    // long notes (and embeds hit the network), so batch it into one pass per pause.
    clearTimeout(derivedTimer);
    const noteId = activeNote.id;
    derivedTimer = setTimeout(() => {
      derivedTimer = null;
      if (!activeNote || activeNote.id !== noteId) return;
      updateWordCount(textarea.value);
      renderPropertiesPanel(textarea.value, propsEl, propsBody);
      renderPreview();
      if (onTitleDraft) onTitleDraft(noteId, titleEl.value);
    }, 120);
    clearTimeout(timer);
    setStatus('Unsaved changes…');
    timer = setTimeout(() => {
      timer = null;
      const currentSnap = pendingSnapshot;
      pendingSnapshot = null;
      trackSave(performSave(currentSnap));
    }, 450);
  };

  const wrapSelection = action => {
    if (!activeNote) return;
    applyMarkdownAction(textarea, action);
    scheduleSave();
  };

  const loadNote = async id => {
    await flush();
    clearTimeout(derivedTimer);
    derivedTimer = null;
    const token = ++openToken;
    const note = await getNote(id);
    if (token !== openToken) return null;
    activeNote = note;
    expectedUpdatedAt = note.updated_at;
    conflictServerNote = null;
    conflictBar.hidden = true;
    titleEl.disabled = false;
    textarea.disabled = false;
    pinBtn.disabled = false;
    folderSelect.disabled = false;
    titleEl.value = note.title || '';
    textarea.value = note.content || '';
    pinBtn.classList.toggle('is-active', Boolean(note.pinned));
    pinBtn.setAttribute('aria-pressed', String(Boolean(note.pinned)));
    folderSelect.value = note.folder_id ? String(note.folder_id) : '';
    updateWordCount(textarea.value);
    renderPropertiesPanel(textarea.value, propsEl, propsBody);
    await renderPreview();
    setStatus('Saved');
    return note;
  };

  /** The calendar or a folder change may have rewritten the open note; pick that up before typing conflicts with it. */
  const reloadIfChanged = async () => {
    const busy = () => pendingSnapshot || inFlightPromise || conflictServerNote;
    if (!activeNote || busy()) return;
    const id = activeNote.id;
    const latest = await getNote(id).catch(() => null);
    if (latest && activeNote?.id === id && !busy() && latest.updated_at !== expectedUpdatedAt) await loadNote(id);
  };

  const clear = (msg = 'Choose or create a note.') => {
    clearTimeout(timer);
    timer = null;
    clearTimeout(derivedTimer);
    derivedTimer = null;
    pendingSnapshot = null;
    activeNote = null;
    expectedUpdatedAt = null;
    conflictServerNote = null;
    conflictBar.hidden = true;
    titleEl.value = '';
    textarea.value = '';
    titleEl.disabled = true;
    textarea.disabled = true;
    pinBtn.disabled = true;
    pinBtn.classList.remove('is-active');
    pinBtn.setAttribute('aria-pressed', 'false');
    folderSelect.value = '';
    folderSelect.disabled = true;
    previewEl.innerHTML = `<p class="notes-empty-preview">${escapeHtml(msg)}</p>`;
    propsEl.hidden = true;
    wordCountEl.textContent = '0 words · 0 chars · 0 min read';
    setStatus(msg);
  };

  const jumpToHeading = (headingText, lineIdx = null) => {
    let targetLine = lineIdx;
    if (targetLine == null && headingText) {
      const matchH = extractHeadings(textarea.value).find(
        h => h.text.toLowerCase() === headingText.toLowerCase()
      );
      targetLine = matchH ? matchH.line : 0;
    }
    if (mode !== 'reading') {
      const lines = textarea.value.split(/\r?\n/);
      let offset = 0;
      for (let i = 0; i < Math.min(targetLine || 0, lines.length); i++) offset += lines[i].length + 1;
      textarea.focus();
      textarea.setSelectionRange(offset, offset);
    }
    if (mode !== 'source') {
      const match = [...previewEl.querySelectorAll('h1,h2,h3,h4,h5,h6')].find(
        h => (h.dataset.headingText || '').toLowerCase() === headingText.toLowerCase()
      );
      match?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  titleEl.addEventListener('input', scheduleSave);
  textarea.addEventListener('input', scheduleSave);
  // "@today " / "@tomorrow " become a fixed date so a note task never moves by itself.
  textarea.addEventListener('input', e => {
    if (!e.inputType?.startsWith('insert')) return;
    const caret = textarea.selectionStart;
    const before = textarea.value.slice(0, caret);
    const m = before.match(/@(today|tomorrow|tmr) $/i);
    if (!m) return;
    const d = new Date();
    if (m[1].toLowerCase() !== 'today') d.setDate(d.getDate() + 1);
    const iso = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const start = caret - m[0].length;
    textarea.setRangeText(`@${iso} `, start, caret, 'end');
    scheduleSave();
  });
  textarea.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'b') { e.preventDefault(); wrapSelection('bold'); }
      else if (k === 'i') { e.preventDefault(); wrapSelection('italic'); }
      else if (k === 'l') { e.preventDefault(); wrapSelection('link'); }
    }
  });

  previewEl.addEventListener('click', async e => {
    const cb = e.target.closest('.md-task-checkbox');
    if (cb && activeNote) {
      const lineNo = Number(cb.dataset.taskLine);
      const lines = textarea.value.split(/\r?\n/);
      if (lines[lineNo] !== undefined) {
        lines[lineNo] = lines[lineNo].replace(/^([ \t]*[-*]\s+\[)[ xX](\])/, (_, a, b) => `${a}${cb.checked ? 'x' : ' '}${b}`);
        textarea.value = lines.join('\n');
        scheduleSave();
      }
      return;
    }
    const wl = e.target.closest('a.wikilink');
    if (wl) {
      e.preventDefault();
      const target = wl.dataset.wikilinkTarget;
      const heading = wl.dataset.wikilinkHeading;
      if (!target) return;
      const res = await resolveNoteByTitle(target);
      if (res.found && res.note) {
        await onOpenNote(res.note.id);
        if (heading) jumpToHeading(heading, null);
      } else {
        await onCreateAndOpen(target);
      }
      return;
    }
    const tagBtn = e.target.closest('.inline-tag');
    if (tagBtn) onFilterTag(tagBtn.dataset.tag);
  });

  conflictBar.addEventListener('click', async e => {
    if (e.target.closest('[data-conflict="keep-mine"]') && activeNote && conflictServerNote) {
      expectedUpdatedAt = conflictServerNote.updated_at;
      conflictBar.hidden = true;
      await performSave({ id: activeNote.id, title: titleEl.value, content: textarea.value, expectedUpdatedAt });
    } else if (e.target.closest('[data-conflict="keep-theirs"]') && conflictServerNote) {
      conflictBar.hidden = true;
      await loadNote(conflictServerNote.id);
    }
  });

  statusEl.addEventListener('click', () => {
    if (pendingSnapshot && statusEl.classList.contains('is-error')) flush();
  });

  setMode(mode);
  return {
    loadNote, reloadIfChanged, clear, flush, setMode, getMode: () => mode, wrapSelection, jumpToHeading,
    getActiveNote: () => activeNote, refreshPreview: renderPreview,
    renderTabs: (tabs, activeId) => {
      tabsEl.innerHTML = tabs
        .map(t => `<div class="note-tab ${t.id === activeId ? 'is-active' : ''}" data-tab-id="${t.id}"><button type="button" class="note-tab-open" data-tab-open="${t.id}">${escapeHtml(t.title)}</button><button type="button" class="note-tab-close" data-tab-close="${t.id}" aria-label="Close ${escapeHtml(t.title)}">×</button></div>`)
        .join('');
    },
  };
}
