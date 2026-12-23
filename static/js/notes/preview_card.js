// Page preview: rest the pointer on a [[link]] to read the note without opening it.
import { resolveEmbedsInContainer, resolveNoteCached } from './editor_helpers.js';
import { renderMarkdownToElement, sectionOf } from './markdown.js';

const OPEN_MS = 350;
const CLOSE_MS = 180;

export function createPreviewCard({ root, getKnownTitles, getOpenTitle, onOpenLink }) {
  const card = document.createElement('div');
  card.className = 'surface note-hover-card md-body';
  card.hidden = true;
  root.append(card);
  let link = null;
  let timer = null;

  const close = () => {
    clearTimeout(timer);
    link = null;
    card.hidden = true;
  };

  const place = () => {
    const at = link.getBoundingClientRect();
    const below = window.innerHeight - at.bottom;
    const height = Math.min(card.offsetHeight, 340);
    card.style.left = `${Math.max(8, Math.min(at.left, window.innerWidth - card.offsetWidth - 8))}px`;
    card.style.top = `${below > height + 12 ? at.bottom + 6 : Math.max(8, at.top - height - 6)}px`;
  };

  const open = async target => {
    const { wikilinkTarget: title, wikilinkHeading: heading } = target.dataset;
    if (!title || title.toLowerCase() === getOpenTitle()?.toLowerCase()) return;
    const res = await resolveNoteCached(title).catch(() => null);
    if (link !== target || !res?.note || !target.isConnected) return;
    const text = (heading && sectionOf(res.note.content, heading)) || res.note.content;
    renderMarkdownToElement(card, text.trim() ? text : '*This note is empty.*', getKnownTitles());
    card.querySelectorAll('.md-task-checkbox').forEach(box => { box.disabled = true; });
    const head = document.createElement('p');
    head.className = 'note-hover-title';
    head.textContent = res.note.title;
    card.prepend(head);
    card.hidden = false;
    card.scrollTop = 0;
    place();
    await resolveEmbedsInContainer(card, new Set([res.note.title.toLowerCase()]), 1, getKnownTitles);
  };

  root.addEventListener('pointerover', e => {
    if (e.pointerType === 'touch') return;
    if (e.target.closest('.note-hover-card')) return clearTimeout(timer);
    const next = e.target.closest('.wikilink:not(.is-unresolved)');
    if (next === link) return clearTimeout(timer);
    clearTimeout(timer);
    if (next) {
      link = next;
      card.hidden = true;
      timer = setTimeout(() => open(next), OPEN_MS);
    } else if (link) {
      timer = setTimeout(close, CLOSE_MS);
    }
  });
  root.addEventListener('pointerleave', close);
  root.addEventListener('keydown', close, true);
  root.addEventListener('scroll', e => { if (!card.contains(e.target)) close(); }, true);
  root.addEventListener('click', e => {
    const inside = card.contains(e.target) && e.target.closest('.wikilink');
    if (inside) {
      e.preventDefault();
      onOpenLink(inside.dataset.wikilinkTarget, inside.dataset.wikilinkHeading);
    }
    if (inside || !card.contains(e.target)) close();
  });

  return { close };
}
