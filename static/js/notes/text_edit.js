// Editing rules for the Markdown textarea. Each rule is a plain function that returns an
// edit {from, to, text, selFrom?, selTo?} or null, so it can be tested without a page.

const LIST_RE = /^([ \t]*)(?:([-*+])|(\d+)([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;
const QUOTE_RE = /^[ \t]*(?:>[ \t]?)+/;
const INDENT_RE = /^(?:\t| {1,4})/;
const PAIRS = { '(': ')', '[': ']', '{': '}', '"': '"', '`': '`' };
const WRAPS = { ...PAIRS, "'": "'", '*': '*', _: '_', '~': '~', '=': '=' };

/** A checkbox line, also inside quotes: (before)(mark)(after). */
export const TASK_RE = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])(\])(?=[ \t]|$)/;

/** Links read these as marks, [[Note#Heading|text]], so a title with one could never be linked. */
export const TITLE_MARKS = /[#|[\]]/g;

/** Take those marks out of a title field as they are typed, and say why. */
export function keepLinkable(input) {
  const clean = input.value.replace(TITLE_MARKS, '');
  input.setCustomValidity('');
  if (clean === input.value) return;
  const caret = input.value.slice(0, input.selectionStart).replace(TITLE_MARKS, '').length;
  input.value = clean;
  input.setSelectionRange(caret, caret);
  input.setCustomValidity("Titles can't contain # | [ or ], because links use them.");
  input.reportValidity();
}

/** Returns a function that says, line by line, whether a line belongs to a fenced code block. */
export function fenceTracker() {
  let open = null;
  return line => {
    const m = line.match(/^[ \t]{0,3}(`{3,}|~{3,})(.*)$/);
    if (!open) {
      if (m) open = m[1];
      return Boolean(m);
    }
    if (m && m[1][0] === open[0] && m[1].length >= open.length && !m[2].trim()) open = null;
    return true;
  };
}

function lineBounds(value, start, end = start) {
  const from = value.lastIndexOf('\n', start - 1) + 1;
  const nl = value.indexOf('\n', end);
  return [from, nl === -1 ? value.length : nl];
}

/** Enter inside a list or quote: carry the marker on, or leave when the item is empty. */
export function continueBlock(value, caret) {
  const [from, to] = lineBounds(value, caret);
  const line = value.slice(from, to);
  const list = line.match(LIST_RE);
  const prefix = list ? list[0] : line.match(QUOTE_RE)?.[0];
  if (!prefix || caret < from + prefix.length) return null;
  const inFence = fenceTracker();
  if (value.slice(0, to).split('\n').map(inFence).pop()) return null;
  if (!line.slice(prefix.length).trim()) {
    return { from, to, text: list?.[1] ? prefix.replace(INDENT_RE, '') : '' };
  }
  const marker = list && (list[2] || `${Number(list[3]) + 1}${list[4]}`);
  const next = list ? `${list[1]}${marker}${list[5]}${list[6] ? '[ ] ' : ''}` : prefix;
  return { from: caret, to: caret, text: `\n${next}` };
}

/** Tab / Shift+Tab. Null outside lists and multi-line selections, so Tab still moves the focus there. */
export function indentLines(value, start, end, outdent = false) {
  const [from, to] = lineBounds(value, start, end > start && value[end - 1] === '\n' ? end - 1 : end);
  const lines = value.slice(from, to).split('\n');
  if (lines.length === 1 && !LIST_RE.test(lines[0])) return null;
  const next = lines.map(line => (outdent ? line.replace(INDENT_RE, '') : line && `\t${line}`));
  const text = next.join('\n');
  if (text === value.slice(from, to)) return null;
  const selFrom = Math.max(from, start + next[0].length - lines[0].length);
  return { from, to, text, selFrom, selTo: start === end ? selFrom : end + text.length - (to - from) };
}

/** Brackets and quotes come in pairs; typed over a selection they wrap it. */
export function pairKey(value, start, end, key) {
  if (start !== end) {
    const close = WRAPS[key];
    return close
      ? { from: start, to: end, text: key + value.slice(start, end) + close, selFrom: start + 1, selTo: end + 1 }
      : null;
  }
  const prev = value[start - 1] || '';
  const next = value[start] || '';
  if (key === 'Backspace') return PAIRS[prev] && PAIRS[prev] === next ? { from: start - 1, to: start + 1, text: '' } : null;
  if (next === key && Object.values(PAIRS).includes(key)) return { from: start, to: start, text: '', selFrom: start + 1 };
  const close = PAIRS[key];
  if (!close || !/^(?:$|[\s)\]}"'`.,;:!?])/.test(next)) return null;
  if (close === key && /[\w`"]/.test(prev)) return null; // the closing quote, or the third ` of a fence
  return { from: start, to: start, text: key + close, selFrom: start + 1 };
}

const INLINE = {
  bold: ['**', '**', 'bold'],
  italic: ['*', '*', 'italic'],
  highlight: ['==', '==', 'highlight'],
  code: ['`', '`', 'code'],
};

const lineKind = rest => {
  if (/^#{1,6}[ \t]/.test(rest)) return 'heading';
  if (/^>/.test(rest)) return 'quote';
  if (/^[-*+][ \t]+\[[ xX]\]/.test(rest)) return 'task';
  if (/^[-*+][ \t]/.test(rest)) return 'ul';
  return /^\d+[.)][ \t]/.test(rest) ? 'ol' : '';
};
const stripMark = rest => rest.replace(/^(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/, '');
const lineMark = (kind, i) => ({ heading: '## ', quote: '> ', task: '- [ ] ', ul: '- ', ol: `${i + 1}. ` })[kind];

/** A toolbar button or shortcut. Using it again on the same text takes the format off. */
export function formatEdit(value, start, end, action) {
  const sel = value.slice(start, end);
  if (action === 'link') {
    const text = sel || 'link text';
    const urlAt = start + text.length + 3;
    return {
      from: start, to: end, text: `[${text}](https://)`,
      ...(sel ? { selFrom: urlAt, selTo: urlAt + 8 } : { selFrom: start + 1, selTo: start + 1 + text.length }),
    };
  }
  if (INLINE[action]) {
    let [pre, post, placeholder] = INLINE[action];
    if (action === 'code' && sel.includes('\n')) [pre, post] = ['```\n', '\n```'];
    const outside = value.slice(start - pre.length, start) === pre && value.slice(end, end + post.length) === post;
    // One * around **bold** is part of the bold marks, not italic.
    const isBoldEdge = action === 'italic' && value[start - 2] === '*' && value[start - 3] !== '*';
    if (outside && !isBoldEdge) {
      return { from: start - pre.length, to: end + post.length, text: sel, selFrom: start - pre.length, selTo: end - pre.length };
    }
    const inner = sel || placeholder;
    return { from: start, to: end, text: pre + inner + post, selFrom: start + pre.length, selTo: start + pre.length + inner.length };
  }
  if (!lineMark(action, 0)) return null;
  const [from, to] = lineBounds(value, start, end);
  const lines = value.slice(from, to).split('\n').map(line => line.match(/^([ \t]*)(.*)$/).slice(1));
  const filled = lines.filter(([, rest]) => rest);
  const remove = filled.length > 0 && filled.every(([, rest]) => lineKind(rest) === action);
  const text = lines
    .map(([indent, rest], i) => (!rest && lines.length > 1 ? indent : indent + (remove ? '' : lineMark(action, i)) + stripMark(rest)))
    .join('\n');
  const grown = text.length - (to - from);
  return start === end || lines.length === 1
    ? { from, to, text, selFrom: Math.max(from, start + grown), selTo: Math.max(from, end + grown) }
    : { from, to, text, selFrom: from, selTo: from + text.length };
}

/** Ctrl+Enter: tick, untick, or turn the line into a checkbox. */
export function toggleTask(value, caret) {
  const [from, to] = lineBounds(value, caret);
  const m = value.slice(from, to).match(TASK_RE);
  if (!m) return formatEdit(value, caret, caret, 'task');
  const at = from + m[1].length;
  return { from: at, to: at + 1, text: m[2] === ' ' ? 'x' : ' ', selFrom: caret };
}

/** Apply an edit the way typing would, so Ctrl+Z still works and `input` listeners run. */
export function applyEdit(textarea, edit) {
  if (!edit) return false;
  const { from, to, text } = edit;
  textarea.focus({ preventScroll: true });
  if (from !== to || text) {
    textarea.setSelectionRange(from, to);
    // execCommand is the only way to edit a textarea without wiping its undo history.
    const done = document.activeElement === textarea && document.execCommand(text ? 'insertText' : 'delete', false, text);
    if (!done) { // e.g. the editor is hidden in Reading mode
      textarea.setRangeText(text, from, to, 'end');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  const selFrom = edit.selFrom ?? from + text.length;
  textarea.setSelectionRange(selFrom, edit.selTo ?? selFrom);
  return true;
}

const MIRRORED = [
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontFamily', 'fontSize', 'fontWeight',
  'lineHeight', 'letterSpacing', 'tabSize', 'overflowWrap', 'wordBreak',
];

/** Where a character sits inside the textarea's scrolled content, in pixels. */
export function caretPosition(textarea, pos) {
  const cs = getComputedStyle(textarea);
  const mirror = document.createElement('div');
  MIRRORED.forEach(k => { mirror.style[k] = cs[k]; });
  Object.assign(mirror.style, {
    position: 'absolute', top: '0', left: '0', visibility: 'hidden', whiteSpace: 'pre-wrap',
    boxSizing: 'border-box', width: `${textarea.clientWidth}px`,
  });
  mirror.textContent = textarea.value.slice(0, pos);
  const mark = document.createElement('span');
  mark.textContent = '\u200b';
  mirror.append(mark);
  textarea.parentElement.append(mirror);
  const spot = { top: mark.offsetTop, left: mark.offsetLeft, height: mark.offsetHeight };
  mirror.remove();
  return spot;
}

/** Bring a character into view without moving the focus. */
export function scrollToPosition(textarea, pos) {
  const { top } = caretPosition(textarea, pos);
  textarea.scrollTop = Math.max(0, top - textarea.clientHeight / 3);
}
