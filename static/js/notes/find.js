// Find in the open note. The desktop window has no Ctrl+F of its own.
import { scrollToPosition } from './text_edit.js';

// İ is the one letter that gets longer in lower case, which would shift every place after it.
const lower = text => text.replace(/İ/g, 'i').toLowerCase();

/** Where `query` stands in `text`, whatever the case. */
export const allMatches = (text, query) => {
  const [inside, q] = [lower(text), lower(query)];
  const out = [];
  for (let at = inside.indexOf(q); at !== -1; at = inside.indexOf(q, at + q.length)) out.push(at);
  return out;
};

export function createFindBar({ bar, textarea, previewEl, getMode }) {
  const input = bar.querySelector('input');
  const countEl = bar.querySelector('[data-find-count]');
  let current = 0;
  let spots = [];
  let ranges = [];

  const clearMarks = () => {
    CSS.highlights?.delete('note-find');
    CSS.highlights?.delete('note-find-current');
  };

  const search = () => {
    const q = input.value;
    spots = q && getMode() !== 'reading' ? allMatches(textarea.value, q) : [];
    ranges = [];
    if (q && getMode() !== 'source') {
      const walker = document.createTreeWalker(previewEl, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        for (const at of allMatches(node.data, q)) {
          const range = new Range();
          range.setStart(node, at);
          range.setEnd(node, at + q.length);
          ranges.push(range);
        }
      }
    }
  };

  /** Select match number `current`; the reading pane and the source are counted apart. */
  const show = () => {
    const total = spots.length || ranges.length;
    current = total ? (current + total) % total : 0;
    countEl.textContent = input.value ? (total ? `${current + 1} of ${total}` : 'No matches') : '';
    clearMarks();
    if (!total) return;
    if (spots.length) {
      textarea.setSelectionRange(spots[current], spots[current] + input.value.length);
      scrollToPosition(textarea, spots[current]);
    }
    const here = ranges[Math.min(current, ranges.length - 1)];
    if (here && CSS.highlights) {
      CSS.highlights.set('note-find', new Highlight(...ranges));
      if (!spots.length) CSS.highlights.set('note-find-current', new Highlight(here));
    }
    if (here && !spots.length) here.startContainer.parentElement.scrollIntoView({ block: 'center' });
  };

  const step = by => {
    search(); // the note may have changed since the last step
    current += by;
    show();
  };

  const close = () => {
    if (bar.hidden) return;
    bar.hidden = true;
    clearMarks();
    if (getMode() !== 'reading') textarea.focus();
  };

  const open = () => {
    const picked = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd);
    if (picked && !picked.includes('\n')) input.value = picked;
    bar.hidden = false;
    input.focus();
    input.select();
    search();
    current = Math.max(0, spots.findIndex(at => at >= textarea.selectionStart));
    show();
  };

  input.addEventListener('input', () => { current = 0; step(0); });
  bar.addEventListener('keydown', e => {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && e.target === input) step(e.shiftKey ? -1 : 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  bar.addEventListener('click', e => {
    const btn = e.target.closest('[data-find]');
    if (btn?.dataset.find === 'close') close();
    else if (btn) step(btn.dataset.find === 'prev' ? -1 : 1);
  });

  return { open, close };
}
