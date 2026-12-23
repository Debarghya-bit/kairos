import { escapeHtml } from '../text.js';
import { resolveNoteCached } from './editor_helpers.js';
import { extractHeadings, TAG_CHARS } from './markdown.js';
import { applyEdit, caretPosition } from './text_edit.js';

const MAX_ITEMS = 12;
const TYPED_TAG = new RegExp(`(?:^|\\s)#([${TAG_CHARS}]+)$`, 'u');

/** What the text before the caret is asking for: a note, a heading of a note, or a tag. */
export function findTrigger(before) {
  const at = before.lastIndexOf('[[');
  if (at !== -1 && before[at - 1] !== '\\') {
    const typed = before.slice(at + 2);
    if (!/[\]\n|]/.test(typed)) {
      const hash = typed.indexOf('#');
      return hash === -1
        ? { kind: 'note', start: at, query: typed.trim().toLowerCase(), typed: typed.trim() }
        : { kind: 'heading', start: at, target: typed.slice(0, hash).trim(), query: typed.slice(hash + 1).trim().toLowerCase() };
    }
  }
  const tag = before.match(TYPED_TAG);
  return tag ? { kind: 'tag', start: before.length - tag[1].length - 1, query: tag[1].toLowerCase() } : null;
}

/** How much text after the caret still belongs to the link it is in. */
export const linkRest = after => after.match(/^[^[\]\n]*\]\]/)?.[0].length || 0;

/** Suggestions while typing [[note]], [[note#heading]] and #tag. */
export function createWikilinkAutocomplete({ textarea, popup, getNotes, getTags, onCreateTarget }) {
  let trigger = null;
  let items = [];
  let selectedIdx = 0;
  let token = 0;

  const close = () => {
    token++;
    trigger = null;
    items = [];
    popup.hidden = true;
    popup.innerHTML = '';
  };

  const noteItems = ({ query, typed }) => {
    const found = [];
    const exact = n => n.title.toLowerCase() === query || (n.aliases || []).some(a => a.toLowerCase() === query);
    const notes = getNotes();
    for (const n of notes) {
      const inTitle = n.title.toLowerCase().includes(query);
      const alias = !inTitle && (n.aliases || []).find(a => a.toLowerCase().includes(query));
      if (inTitle || alias) {
        found.push({ label: n.title, hint: alias ? `alias: ${alias}` : '', text: alias ? `[[${n.title}|${alias}]]` : `[[${n.title}]]` });
      }
      if (found.length >= MAX_ITEMS) break;
    }
    if (query && !notes.some(exact)) found.push({ label: `Create “${typed}”`, text: `[[${typed}]]`, create: typed });
    return found;
  };

  const headingItems = async ({ target, query }) => {
    const content = target ? (await resolveNoteCached(target).catch(() => null))?.note?.content : textarea.value;
    return extractHeadings(content)
      .filter(h => h.text.toLowerCase().includes(query))
      .slice(0, MAX_ITEMS)
      .map(h => ({ label: h.text, hint: `H${h.level}`, text: `[[${target}#${h.text}]]` }));
  };

  const tagItems = ({ query }) => {
    const found = getTags().filter(t => t.name.includes(query)).slice(0, MAX_ITEMS);
    // The tag is already complete: leave Enter to start a new line.
    if (found.length === 1 && found[0].name === query) return [];
    return found.map(t => ({ label: `#${t.name}`, hint: String(t.count), text: `#${t.name} ` }));
  };

  const place = () => {
    const spot = caretPosition(textarea, trigger.start);
    const top = spot.top - textarea.scrollTop + spot.height + 6;
    const fits = top + popup.offsetHeight < textarea.clientHeight;
    popup.style.left = `${Math.max(8, Math.min(spot.left, textarea.clientWidth - popup.offsetWidth - 8))}px`;
    popup.style.top = `${fits ? top : Math.max(4, spot.top - textarea.scrollTop - popup.offsetHeight - 4)}px`;
  };

  const render = () => {
    popup.innerHTML = items
      .map((item, idx) => `<button type="button" class="wikilink-option${idx === selectedIdx ? ' is-selected' : ''}" data-wl-idx="${idx}"><span>${escapeHtml(item.label)}</span>${item.hint ? `<small>${escapeHtml(item.hint)}</small>` : ''}</button>`)
      .join('');
    popup.hidden = false;
    place();
    popup.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
  };

  const detect = async () => {
    const pos = textarea.selectionStart;
    const next = pos === textarea.selectionEnd ? findTrigger(textarea.value.slice(Math.max(0, pos - 300), pos)) : null;
    if (!next) return close();
    next.start += Math.max(0, pos - 300);
    const mine = ++token;
    const found = next.kind === 'note' ? noteItems(next) : next.kind === 'tag' ? tagItems(next) : await headingItems(next);
    if (mine !== token) return;
    if (!found.length) return close();
    trigger = next;
    items = found;
    selectedIdx = 0;
    render();
  };

  const accept = idx => {
    const item = items[idx];
    if (!item) return;
    const pos = textarea.selectionStart;
    const rest = trigger.kind === 'tag' ? 0 : linkRest(textarea.value.slice(pos));
    const from = trigger.start;
    close();
    applyEdit(textarea, { from, to: pos + rest, text: item.text });
    close(); // the edit itself asked for suggestions again
    if (item.create) onCreateTarget(item.create);
  };

  textarea.addEventListener('input', detect);
  textarea.addEventListener('click', detect);
  textarea.addEventListener('blur', close);
  // Capture: this list handles its keys before the editor's own Enter and Tab rules.
  textarea.addEventListener('keydown', event => {
    if (!items.length) return;
    if (event.key === 'Escape') close();
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      selectedIdx = (selectedIdx + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render();
    } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.ctrlKey && !event.metaKey) accept(selectedIdx);
    else {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) close();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }, true);

  popup.addEventListener('mousedown', event => {
    event.preventDefault(); // keep the caret in the note
    const btn = event.target.closest('[data-wl-idx]');
    if (btn) accept(Number(btn.dataset.wlIdx));
  });
}
