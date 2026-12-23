import { escapeHtml } from '../text.js';

const KEY_NAMES = { ArrowLeft: '←', ArrowRight: '→' };

function fuzzyScore(text, query) {
  if (!query) return 1;
  const t = text.toLowerCase();
  const q = query.toLowerCase();
  if (t === q) return 1000;
  if (t.startsWith(q)) return 500;
  const idx = t.indexOf(q);
  if (idx !== -1) return 200 - idx;
  let ti = 0;
  let qi = 0;
  let score = 0;
  while (ti < t.length && qi < q.length) {
    if (t[ti] === q[qi]) {
      score += 10;
      qi++;
    }
    ti++;
  }
  return qi === q.length ? score : -1;
}

export function createPalette({ overlayEl, inputEl, listEl, hintEl, getNotes, onOpenNote, onCreateNote, getCommands }) {
  let mode = null; // 'switcher' | 'commands' | 'pick'
  let opener = null; // what had the focus before the palette opened
  let choices = []; // for 'pick': [{label, run}]
  let items = [];
  let selectedIdx = 0;

  const isNotesViewActive = () => {
    const view = document.querySelector('#view-notes');
    const anyDialogOpen = document.querySelector('dialog[open]');
    return Boolean(view?.classList.contains('is-active') && !anyDialogOpen);
  };

  const close = () => {
    if (mode) opener?.focus({ preventScroll: true });
    mode = null;
    items = [];
    overlayEl.hidden = true;
    inputEl.value = '';
    listEl.innerHTML = '';
  };

  const render = () => {
    const q = inputEl.value.trim();
    if (mode === 'switcher') {
      const notes = getNotes() || [];
      items = notes
        .map(n => {
          const best = Math.max(
            fuzzyScore(n.title, q),
            ...(n.aliases || []).map(a => fuzzyScore(a, q))
          );
          return { kind: 'note', note: n, score: best };
        })
        .filter(x => x.score >= 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 15);
      hintEl.textContent = 'Enter to open · Shift+Enter to create · Esc to close';
    } else {
      items = (mode === 'pick' ? choices : getCommands())
        .map(c => ({ kind: 'cmd', cmd: c, score: fuzzyScore(c.label, q) }))
        .filter(x => x.score >= 0)
        .sort((a, b) => b.score - a.score);
      hintEl.textContent = `Enter to ${mode === 'pick' ? 'choose' : 'run command'} · Esc to close`;
    }

    if (selectedIdx >= items.length) selectedIdx = 0;
    if (!items.length) {
      listEl.innerHTML = mode === 'switcher' && q
        ? `<div class="palette-empty">No match. Press Shift+Enter to create “${escapeHtml(q)}”.</div>`
        : '<div class="palette-empty">No matching results.</div>';
      return;
    }

    listEl.innerHTML = items
      .map((item, idx) => {
        const cls = idx === selectedIdx ? 'palette-item is-selected' : 'palette-item';
        if (item.kind === 'note') {
          const aliases = (item.note.aliases || []).length ? `<small>${escapeHtml(item.note.aliases.join(', '))}</small>` : '';
          return `<button type="button" class="${cls}" data-palette-idx="${idx}"><span>${escapeHtml(item.note.title)}</span>${aliases}</button>`;
        }
        return `<button type="button" class="${cls}" data-palette-idx="${idx}"><span>${escapeHtml(item.cmd.label)}</span>${item.cmd.shortcut ? `<kbd>${escapeHtml(item.cmd.shortcut)}</kbd>` : ''}</button>`;
      })
      .join('');
    listEl.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
  };

  const open = (nextMode, placeholder = nextMode === 'switcher' ? 'Jump to note or create…' : 'Type a command…') => {
    mode = nextMode;
    selectedIdx = 0;
    if (overlayEl.hidden) opener = document.activeElement;
    inputEl.value = '';
    inputEl.placeholder = placeholder;
    overlayEl.hidden = false;
    render();
    inputEl.focus();
  };

  const runSelected = async (shiftKey = false) => {
    if (mode === 'switcher' && shiftKey && inputEl.value.trim()) {
      const title = inputEl.value.trim();
      close();
      await onCreateNote(title);
      return;
    }
    const item = items[selectedIdx];
    if (!item) {
      if (mode === 'switcher' && inputEl.value.trim()) {
        const title = inputEl.value.trim();
        close();
        await onCreateNote(title);
      }
      return;
    }
    close();
    if (item.kind === 'note') await onOpenNote(item.note.id);
    else await item.cmd.run();
  };

  inputEl.addEventListener('input', () => {
    selectedIdx = 0;
    render();
  });

  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (items.length) {
        selectedIdx = (selectedIdx + 1) % items.length;
        render();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length) {
        selectedIdx = (selectedIdx - 1 + items.length) % items.length;
        render();
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runSelected(e.shiftKey);
    }
  });

  listEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-palette-idx]');
    if (!btn) return;
    selectedIdx = Number(btn.dataset.paletteIdx);
    runSelected(false);
  });

  overlayEl.addEventListener('click', e => {
    if (e.target === overlayEl) close();
  });

  const toggle = nextMode => (mode === nextMode ? close() : open(nextMode));

  /** Every notes shortcut is the `shortcut` of a command, so the palette always shows the real keys. */
  document.addEventListener('keydown', e => {
    if (!isNotesViewActive() || e.isComposing) return;
    const keys = [(e.ctrlKey || e.metaKey) && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', KEY_NAMES[e.key] || e.key.toUpperCase()];
    const pressed = keys.filter(Boolean).join('+');
    const cmd = getCommands().find(c => c.shortcut === pressed || c.also === pressed);
    // Behind an open palette or question nothing may act; the palette's own keys still close it.
    const overlay = overlayEl.parentElement.querySelector('.notes-overlay:not([hidden])');
    if (!cmd || (overlay && !(overlay === overlayEl && cmd.palette))) return;
    e.preventDefault();
    cmd.run();
  });

  return {
    open,
    close,
    toggle,
    pick: (placeholder, list) => { choices = list; open('pick', placeholder); },
  };
}
