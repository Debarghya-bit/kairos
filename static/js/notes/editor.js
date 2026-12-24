import { getNote, resolveNoteByTitle, updateNote } from './api.js';
import { renderPropertiesPanel, resolveEmbedsInContainer } from './editor_helpers.js';
import { findHeading, renderMarkdownToElement } from './markdown.js';
import {
  applyEdit, continueBlock, formatEdit, indentLines, keepLinkable, pairKey, scrollToPosition, TASK_RE, toggleTask,
} from './text_edit.js';
import { isMotionEnabled } from '../prefs.js';
import { localDateString } from '../task-format.js';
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
  let latestSnapshot = null; // the newest text that was taken to be saved
  let inFlightPromise = null;
  let openToken = 0;
  let mode = localStorage.getItem('routine.notes.mode') || 'split';
  let conflictServerNote = null;
  let saveError = '';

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

  /** Reading and back to the way you were editing. */
  let editingMode = mode === 'reading' ? 'split' : mode;
  const toggleReading = () => {
    if (mode !== 'reading') editingMode = mode;
    setMode(mode === 'reading' ? editingMode : 'reading');
    if (mode !== 'reading') textarea.focus();
  };

  const performSave = async (snap, { keepalive = false } = {}) => {
    if (!snap || !snap.id) return;
    // Let an earlier save finish first and send the version it produced; otherwise typing
    // during a save raises a false conflict. An unload save cannot wait, so it goes without a version.
    const unversioned = keepalive && inFlightPromise;
    if (!keepalive && inFlightPromise) await inFlightPromise;
    let expected = activeNote && activeNote.id === snap.id ? expectedUpdatedAt : snap.expectedUpdatedAt;
    if (unversioned) expected = null;
    saveError = '';
    setStatus('Saving…');
    try {
      const save = () => updateNote(snap.id, { title: snap.title, content: snap.content }, expected, { keepalive });
      const saved = await save().catch(err => {
        const now = err.status === 409 && err.data.server_note;
        if (!now || activeNote?.id !== snap.id || now.title !== activeNote.title || now.content !== activeNote.content) throw err;
        expected = now.updated_at; // only its pin, folder or project changed, not the text
        return save();
      });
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
      if (snap !== latestSnapshot) return; // newer text is about to be saved, or the note was let go
      if (err.status === 409) {
        conflictServerNote = err.data.server_note;
        conflictBar.hidden = false;
        saveError = 'It was changed somewhere else.';
        setStatus('Save conflict detected', true);
      } else {
        pendingSnapshot = snap;
        saveError = err instanceof TypeError ? 'Kairos did not answer.' : err.message; // fetch() reports a lost server as a TypeError
        setStatus(`Not saved: ${saveError} Click to try again.`, true);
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
    do { // again when something was typed during the save, also when the timer already sent it
      clearTimeout(timer);
      timer = null;
      if (pendingSnapshot) {
        const snap = pendingSnapshot;
        pendingSnapshot = null;
        await trackSave(performSave(snap, { keepalive }));
      } else {
        await inFlightPromise;
      }
    } while ((pendingSnapshot || inFlightPromise) && !saveError);
  };

  /** Text that could not be saved is only dropped when the user says so. False means: stay on this note. */
  const mayLeave = () => {
    if (!pendingSnapshot && !conflictServerNote) return true;
    if (!window.confirm(`“${titleEl.value.trim() || 'This note'}” is not saved. ${saveError}\n\nLeave it and lose what you typed?`)) return false;
    discard();
    return true;
  };

  const discard = () => {
    clearTimeout(timer);
    timer = null;
    pendingSnapshot = null;
    latestSnapshot = null;
    conflictServerNote = null;
    conflictBar.hidden = true;
  };

  /** Save before something replaces the open note; false when it has to stay. */
  const settle = async () => {
    await flush();
    return mayLeave();
  };

  const takeSnapshot = () => {
    latestSnapshot = { id: activeNote.id, title: titleEl.value, content: textarea.value, expectedUpdatedAt };
    return latestSnapshot;
  };

  const scheduleSave = () => {
    if (!activeNote || !activeNote.id) return;
    pendingSnapshot = takeSnapshot();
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

  // Edits go through the textarea like typing does, so its `input` listeners schedule the save.
  const wrapSelection = action => {
    if (activeNote) applyEdit(textarea, formatEdit(textarea.value, textarea.selectionStart, textarea.selectionEnd, action));
  };

  const insertText = text => {
    if (activeNote) applyEdit(textarea, { from: textarea.selectionStart, to: textarea.selectionEnd, text });
  };

  const loadNote = async id => {
    const token = ++openToken;
    let note;
    let savedAt;
    do { // again when something was typed while the note was on its way
      await flush();
      if (token !== openToken || !mayLeave()) return null;
      savedAt = expectedUpdatedAt;
      note = await getNote(id);
      if (token !== openToken) return null;
    } while (pendingSnapshot || inFlightPromise || savedAt !== expectedUpdatedAt);
    clearTimeout(derivedTimer);
    derivedTimer = null;
    activeNote = note;
    expectedUpdatedAt = note.updated_at;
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
    openToken++; // a note still on its way must not appear after this
    discard();
    clearTimeout(derivedTimer);
    derivedTimer = null;
    activeNote = null;
    expectedUpdatedAt = null;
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

  /** Go to a heading by its line, or by its text when the link only knows the name. */
  const jumpToHeading = (headingText, lineIdx = null) => {
    const line = lineIdx ?? findHeading(textarea.value, headingText)?.line;
    if (line == null) return;
    if (mode !== 'reading') {
      const offset = textarea.value.split('\n').slice(0, line).reduce((sum, l) => sum + l.length + 1, 0);
      textarea.focus({ preventScroll: true });
      textarea.setSelectionRange(offset, offset);
      scrollToPosition(textarea, offset);
    }
    if (mode !== 'source') {
      const match = [...previewEl.querySelectorAll(`[data-line="${line}"]`)].find(h => !h.closest('.note-embed'));
      match?.scrollIntoView({ behavior: isMotionEnabled() ? 'smooth' : 'auto', block: 'start' });
    }
  };

  titleEl.addEventListener('input', () => {
    keepLinkable(titleEl);
    scheduleSave();
  });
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
    applyEdit(textarea, { from: caret - m[0].length, to: caret, text: `@${localDateString(d)} ` });
  });
  // The suggestion list listens first and takes Enter, Tab and the arrows while it is open.
  textarea.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing || e.altKey) return;
    const { value, selectionStart: start, selectionEnd: end } = textarea;
    let edit = null;
    if (e.ctrlKey || e.metaKey) {
      const action = { b: 'bold', i: 'italic', l: 'link' }[e.key.toLowerCase()];
      if (action && !e.shiftKey) edit = formatEdit(value, start, end, action);
      else if (e.key === 'Enter') edit = toggleTask(value, start);
    } else if (e.key === 'Enter' && !e.shiftKey && start === end) edit = continueBlock(value, start);
    else if (e.key === 'Tab') edit = indentLines(value, start, end, e.shiftKey);
    else edit = pairKey(value, start, end, e.key);
    if (!edit) return;
    e.preventDefault();
    applyEdit(textarea, edit);
  });

  /** Follow [[target#heading]]; a note that does not exist yet is created. */
  const openLink = async (target, heading) => {
    if (target) {
      const res = await resolveNoteByTitle(target).catch(err => ({ error: err.message }));
      if (res.error) return setStatus(res.error, true);
      if (!res.note) return onCreateAndOpen(target);
      await onOpenNote(res.note.id);
    }
    if (heading) jumpToHeading(heading);
  };

  previewEl.addEventListener('click', async e => {
    const cb = e.target.closest('.md-task-checkbox');
    if (cb && activeNote) {
      const lines = textarea.value.split('\n');
      const lineNo = Number(cb.dataset.taskLine);
      const m = lines[lineNo]?.match(TASK_RE);
      if (m) {
        const at = lines.slice(0, lineNo).reduce((sum, l) => sum + l.length + 1, 0) + m[1].length;
        applyEdit(textarea, { from: at, to: at + 1, text: cb.checked ? 'x' : ' ' });
      }
      return;
    }
    const copy = e.target.closest('[data-copy-code]');
    if (copy) {
      await navigator.clipboard.writeText(copy.parentElement.querySelector('code')?.textContent || '')
        .then(() => { copy.textContent = 'Copied'; }, () => { copy.textContent = 'Copy failed'; });
      setTimeout(() => { copy.textContent = 'Copy'; }, 1500);
      return;
    }
    const wl = e.target.closest('a.wikilink');
    if (wl) {
      e.preventDefault();
      await openLink(wl.dataset.wikilinkTarget, wl.dataset.wikilinkHeading);
      return;
    }
    const tagBtn = e.target.closest('.inline-tag');
    if (tagBtn) onFilterTag(tagBtn.dataset.tag);
  });

  conflictBar.addEventListener('click', async e => {
    if (e.target.closest('[data-conflict="keep-mine"]') && activeNote && conflictServerNote) {
      expectedUpdatedAt = conflictServerNote.updated_at;
      discard();
      await trackSave(performSave(takeSnapshot()));
    } else if (e.target.closest('[data-conflict="keep-theirs"]') && conflictServerNote) {
      const { id } = conflictServerNote;
      discard();
      await loadNote(id);
    }
  });

  statusEl.addEventListener('click', () => {
    if (pendingSnapshot && statusEl.classList.contains('is-error')) flush();
  });

  setMode(mode);
  return {
    loadNote, reloadIfChanged, clear, flush, settle, setMode, toggleReading, getMode: () => mode, wrapSelection, insertText, jumpToHeading, openLink, setStatus,
    getActiveNote: () => activeNote, refreshPreview: renderPreview,
    renderTabs: (tabs, activeId) => {
      tabsEl.innerHTML = tabs
        .map(t => `<div class="note-tab ${t.id === activeId ? 'is-active' : ''}" data-tab-id="${t.id}"><button type="button" class="note-tab-open" data-tab-open="${t.id}">${escapeHtml(t.title)}</button><button type="button" class="note-tab-close" data-tab-close="${t.id}" aria-label="Close ${escapeHtml(t.title)}">×</button></div>`)
        .join('');
      const active = tabsEl.querySelector('.is-active');
      if (!active) return;
      // Scroll the strip only; scrollIntoView would move the page too.
      const over = active.offsetLeft + active.offsetWidth - tabsEl.clientWidth;
      tabsEl.scrollLeft = Math.max(over + 8, Math.min(tabsEl.scrollLeft, active.offsetLeft - 8));
    },
  };
}
