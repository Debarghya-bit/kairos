import { escapeHtml } from './markdown.js';

export function createWikilinkAutocomplete({ textarea, popup, getNotes, onInsert, onCreateTarget }) {
  let active = false;
  let startOffset = -1;
  let query = '';
  let items = [];
  let selectedIdx = 0;

  const close = () => {
    active = false;
    startOffset = -1;
    query = '';
    items = [];
    popup.hidden = true;
    popup.innerHTML = '';
  };

  const render = () => {
    if (!active) return;
    const qLow = query.trim().toLowerCase();
    const notes = getNotes() || [];
    const matches = [];
    for (const n of notes) {
      const titleHit = n.title.toLowerCase().includes(qLow);
      const aliasHit = (n.aliases || []).find(a => a.toLowerCase().includes(qLow));
      if (!qLow || titleHit || aliasHit) {
        matches.push({ kind: 'note', title: n.title, alias: !titleHit && aliasHit ? aliasHit : null });
      }
      if (matches.length >= 12) break;
    }
    const exactMatch = qLow && notes.some(n => n.title.toLowerCase() === qLow || (n.aliases || []).some(a => a.toLowerCase() === qLow));
    if (qLow && !exactMatch) {
      matches.push({ kind: 'create', title: query.trim() });
    }
    items = matches;
    if (!items.length) {
      close();
      return;
    }
    if (selectedIdx >= items.length) selectedIdx = 0;
    popup.innerHTML = items
      .map((item, idx) => {
        const cls = idx === selectedIdx ? 'wikilink-option is-selected' : 'wikilink-option';
        if (item.kind === 'create') {
          return `<button type="button" class="${cls}" data-wl-idx="${idx}">Create “${escapeHtml(item.title)}”</button>`;
        }
        const sub = item.alias ? `<small>alias: ${escapeHtml(item.alias)}</small>` : '';
        return `<button type="button" class="${cls}" data-wl-idx="${idx}"><span>${escapeHtml(item.title)}</span>${sub}</button>`;
      })
      .join('');
    popup.hidden = false;
  };

  const detectTrigger = () => {
    const pos = textarea.selectionStart;
    if (pos !== textarea.selectionEnd) return close();
    const before = textarea.value.slice(0, pos);
    const openIdx = before.lastIndexOf('[[');
    if (openIdx === -1) return close();
    if (openIdx > 0 && before[openIdx - 1] === '\\') return close();
    const between = before.slice(openIdx + 2);
    if (/[\]\n\r]/.test(between)) return close();
    active = true;
    startOffset = openIdx;
    query = between;
    selectedIdx = 0;
    render();
  };

  const acceptItem = idx => {
    const item = items[idx];
    if (!item) return;
    const pos = textarea.selectionStart;
    const after = textarea.value.slice(pos);
    const hasClosing = after.startsWith(']]');
    const replacement = `[[${item.title}]]`;
    const endPos = hasClosing ? pos + 2 : pos;
    textarea.focus();
    textarea.value = textarea.value.slice(0, startOffset) + replacement + textarea.value.slice(endPos);
    const nextCursor = startOffset + replacement.length;
    textarea.setSelectionRange(nextCursor, nextCursor);
    close();
    onInsert();
    if (item.kind === 'create' && onCreateTarget) {
      onCreateTarget(item.title);
    }
  };

  textarea.addEventListener('input', detectTrigger);
  textarea.addEventListener('click', detectTrigger);
  textarea.addEventListener('keydown', event => {
    if (!active) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      selectedIdx = (selectedIdx + 1) % items.length;
      render();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      selectedIdx = (selectedIdx - 1 + items.length) % items.length;
      render();
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      if (items.length) {
        event.preventDefault();
        acceptItem(selectedIdx);
      }
    }
  });

  popup.addEventListener('mousedown', event => {
    const btn = event.target.closest('[data-wl-idx]');
    if (!btn) return;
    event.preventDefault();
    acceptItem(Number(btn.dataset.wlIdx));
  });

  return { close, isOpen: () => active };
}
