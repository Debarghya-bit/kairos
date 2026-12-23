// Obsidian-style callouts: > [!type]± Title. Colours per type are in notes.css.
const TYPES = {
  note: '', abstract: 'summary tldr', info: '', todo: '', tip: 'hint important', success: 'check done',
  question: 'help faq', warning: 'caution attention', failure: 'fail missing', danger: 'error', bug: '',
  example: '', quote: 'cite',
};
const ALIAS = Object.fromEntries(
  Object.entries(TYPES).flatMap(([type, more]) => [type, ...more.split(' ')].filter(Boolean).map(name => [name, type]))
);

const PATHS = {
  note: '<path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
  abstract: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2M9 12h6M9 16h6"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  todo: '<circle cx="12" cy="12" r="10"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  tip: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.4-.5-2-1-3-1.1-2.1-.2-4 2-6 .5 2.5 2 4.9 4 6.5s3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.2.4-2.3 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
  success: '<path d="M20 6 9 17l-5-5"/>',
  question: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>',
  warning: '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3M12 9v4M12 17h.01"/>',
  failure: '<path d="M18 6 6 18M6 6l12 12"/>',
  danger: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  bug: '<path d="m8 2 1.9 1.9M14.1 3.9 16 2M9 7.1v-1a3 3 0 1 1 6 0v1M12 20a6 6 0 0 1-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3a6 6 0 0 1-6 6M12 20v-9M6 13H2M22 13h-4M3 21c0-2.1 1.7-3.9 3.8-4M17.2 17c2.1.1 3.8 1.9 3.8 4"/>',
  example: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  quote: '<path d="M3 21c3 0 7-1 7-8V5H3v7h4c0 4-1 5-4 5zM14 21c3 0 7-1 7-8V5h-7v7h4c0 4-1 5-4 5z"/>',
};
const icon = kind => `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[kind]}</svg>`;

/** Split a rendered "[!type]± Title<br>body" paragraph, or null if it is not a callout. */
export function parseCallout(html) {
  // [\s\S]: markdown-it puts a newline after each <br>, which "." would not match.
  const m = html.match(/^\[!([\w-]+)\]([+-]?)\s*([\s\S]*)$/);
  if (!m) return null;
  const kind = ALIAS[m[1].toLowerCase()] || 'note'; // like Obsidian, an unknown type looks like a note
  const [title, ...body] = m[3].split('<br>');
  const name = m[1].toLowerCase();
  return { kind, fold: m[2], title: title.trim() || name[0].toUpperCase() + name.slice(1), body: body.join('<br>').trim() };
}

export function renderCallouts(container) {
  container.querySelectorAll('blockquote').forEach(quote => {
    const first = quote.querySelector(':scope > p');
    const callout = first && first === quote.firstElementChild && parseCallout(first.innerHTML);
    if (!callout) return;
    const box = document.createElement(callout.fold ? 'details' : 'div');
    box.className = `md-callout callout-${callout.kind}`;
    if (callout.fold === '+') box.open = true;
    const head = document.createElement(callout.fold ? 'summary' : 'div');
    head.className = 'callout-title';
    head.innerHTML = `${icon(callout.kind)}<span>${callout.title}</span>`; // already sanitized HTML
    const body = document.createElement('div');
    body.className = 'callout-body';
    if (callout.body) first.innerHTML = callout.body;
    else first.remove();
    body.append(...quote.childNodes);
    box.append(head);
    if (body.textContent.trim() || body.querySelector('input, img, hr')) box.append(body);
    quote.replaceWith(box);
  });
}
