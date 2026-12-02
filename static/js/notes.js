import { api } from './api.js';

const ALLOWED_TAGS = new Set(['P', 'BR', 'STRONG', 'B', 'EM', 'I', 'U', 'UL', 'OL', 'LI', 'A', 'DIV']);

function sanitizeHtml(raw) {
  if (window.DOMPurify?.sanitize) {
    return window.DOMPurify.sanitize(raw);
  }
  const doc = new DOMParser().parseFromString(raw || '', 'text/html');
  const cleanNode = node => {
    [...node.children].forEach(child => {
      if (!ALLOWED_TAGS.has(child.tagName)) {
        child.replaceWith(document.createTextNode(child.textContent || ''));
        return;
      }
      [...child.attributes].forEach(attr => {
        const name = attr.name.toLowerCase();
        if (child.tagName === 'A' && name === 'href' && !/^javascript:/i.test(attr.value.trim())) {
          return;
        }
        child.removeAttribute(attr.name);
      });
      cleanNode(child);
    });
  };
  cleanNode(doc.body);
  return doc.body.innerHTML;
}

function applyInlineFormat(editor, action) {
  editor.focus();
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!editor.contains(range.commonAncestorContainer)) return;

  if (action === 'insertUnorderedList') {
    const ul = document.createElement('ul');
    const li = document.createElement('li');
    const content = range.extractContents();
    if (content.textContent.trim()) {
      li.appendChild(content);
    } else {
      li.textContent = 'List item';
    }
    ul.appendChild(li);
    range.insertNode(ul);
    selection.collapse(li, li.childNodes.length);
    return;
  }

  const tag = action === 'bold' ? 'strong' : 'em';
  const wrapper = document.createElement(tag);
  if (range.collapsed) {
    wrapper.textContent = action === 'bold' ? 'bold' : 'italic';
    range.insertNode(wrapper);
    selection.selectAllChildren(wrapper);
  } else {
    wrapper.appendChild(range.extractContents());
    range.insertNode(wrapper);
    selection.collapse(wrapper, wrapper.childNodes.length);
  }
}

export function initNotes() {
  const list = document.querySelector('#note-list');
  const title = document.querySelector('#note-title');
  const editor = document.querySelector('#notepad');
  const status = document.querySelector('#save-status');
  const toolbar = document.querySelector('.editor-tools');
  if (!list || !title || !editor || !status) return;

  let activeId = null;
  let timer = null;
  let pendingSnapshot = null;
  let openToken = 0;
  let order = [];

  const setStatus = text => {
    status.textContent = text;
  };

  const render = notes => {
    order = notes;
    list.innerHTML = notes
      .map(
        note => `
        <div class="note-item ${note.id === activeId ? 'is-active' : ''}">
          <button type="button" class="note-select" data-note-id="${note.id}">${escapeHtml(note.title)}</button>
          <button type="button" class="icon-button delete-note" data-delete-note="${note.id}" aria-label="Delete ${escapeHtml(note.title)}">Delete</button>
        </div>`
      )
      .join('');
  };

  const syncSelection = () => {
    list.querySelectorAll('.note-item').forEach(item => {
      const btn = item.querySelector('[data-note-id]');
      const id = Number(btn?.dataset.noteId);
      const match = order.find(n => n.id === id);
      if (match && btn) btn.textContent = match.title;
      item.classList.toggle('is-active', id === activeId);
    });
  };

  const save = async (id, text, content) => {
    if (!id) return;
    setStatus('Saving…');
    try {
      await api(`/api/notes/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ title: text, content }),
      });
      setStatus('Saved');
      const existing = order.find(note => note.id === id);
      if (existing) existing.title = text.trim() || 'Untitled note';
      syncSelection();
    } catch {
      setStatus('Save failed — retry');
    }
  };

  const flush = async () => {
    if (!timer || !pendingSnapshot) return;
    clearTimeout(timer);
    timer = null;
    const snap = pendingSnapshot;
    pendingSnapshot = null;
    await save(snap.id, snap.title, snap.content);
  };

  const open = async id => {
    await flush();
    const token = ++openToken;
    const note = await api(`/api/notes/${id}`);
    if (token !== openToken) return;
    activeId = id;
    title.value = note.title;
    editor.innerHTML = sanitizeHtml(note.content);
    syncSelection();
    setStatus('Saved');
  };

  const loadList = async () => {
    const notes = await api('/api/notes');
    render(notes);
    if (!activeId && notes[0]) {
      await open(notes[0].id);
    }
  };

  const schedule = () => {
    if (!activeId) return;
    const snap = { id: activeId, title: title.value, content: editor.innerHTML };
    pendingSnapshot = snap;
    clearTimeout(timer);
    setStatus('Unsaved changes…');
    timer = setTimeout(() => {
      timer = null;
      pendingSnapshot = null;
      save(snap.id, snap.title, snap.content);
    }, 650);
  };

  list.addEventListener('click', async event => {
    const deletion = event.target.closest('[data-delete-note]');
    if (deletion) {
      const id = Number(deletion.dataset.deleteNote);
      if (id === activeId) {
        clearTimeout(timer);
        timer = null;
        pendingSnapshot = null;
        activeId = null;
        title.value = '';
        editor.innerHTML = '';
        setStatus('Note deleted.');
      } else {
        await flush();
      }
      await api(`/api/notes/${id}`, { method: 'DELETE' });
      await loadList();
      return;
    }

    const row = event.target.closest('[data-note-id]');
    if (row) {
      await open(Number(row.dataset.noteId));
    }
  });

  toolbar?.addEventListener('click', event => {
    const btn = event.target.closest('[data-format]');
    if (!btn || !activeId) return;
    applyInlineFormat(editor, btn.dataset.format);
    schedule();
  });

  title.addEventListener('input', schedule);
  editor.addEventListener('input', schedule);

  document.addEventListener('click', async event => {
    if (!event.target.closest('[data-action="new-note"]')) return;
    await flush();
    const note = await api('/api/notes', { method: 'POST', body: '{}' });
    await loadList();
    await open(note.id);
  });

  loadList().catch(() => setStatus('Could not load notes.'));
}

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = value;
  return span.innerHTML;
}