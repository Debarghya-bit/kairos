import { escapeHtml } from '../text.js';
import { renderCallouts } from './callouts.js';
import { fenceTracker, TASK_RE } from './text_edit.js';

let mdInstance = null;

function getMd() {
  if (mdInstance) return mdInstance;
  if (typeof window.markdownit === 'function') {
    mdInstance = window.markdownit({ html: false, linkify: true, breaks: true, typographer: false });
    // Headings remember their source line, so the outline can jump to the right one of two equal titles.
    mdInstance.renderer.rules.heading_open = (tokens, i, _options, env, self) => {
      tokens[i].attrSet('data-line', String(tokens[i].map[0] + env.offset));
      return self.renderToken(tokens, i);
    };
  } else {
    mdInstance = { render: s => `<pre>${escapeHtml(s)}</pre>` };
  }
  return mdInstance;
}

export function splitFrontmatter(markdown) {
  const text = String(markdown || '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return { properties: {}, body: text, bodyStartLine: 0 };
  const props = {};
  let currentKey = null;
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const lm = line.match(/^[ \t]+-\s+(.*)$/);
    if (lm && currentKey) {
      const val = lm[1].trim().replace(/^["']|["']$/g, '');
      if (!Array.isArray(props[currentKey])) props[currentKey] = props[currentKey] ? [props[currentKey]] : [];
      if (val) props[currentKey].push(val);
      continue;
    }
    const km = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!km) {
      currentKey = null;
      continue;
    }
    currentKey = km[1].trim();
    const raw = km[2].trim();
    if (raw.startsWith('[') && raw.endsWith(']')) {
      props[currentKey] = raw.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else if (raw === '') {
      props[currentKey] = [];
    } else {
      props[currentKey] = raw.replace(/^["']|["']$/g, '');
    }
  }
  const bodyStartLine = m[0].split(/\r?\n/).length - 1;
  return { properties: props, body: text.slice(m[0].length), bodyStartLine };
}

export function extractHeadings(markdown) {
  const { bodyStartLine } = splitFrontmatter(markdown);
  const inFence = fenceTracker();
  const headings = [];
  String(markdown || '').split(/\r?\n/).forEach((line, i) => {
    if (i < bodyStartLine || inFence(line)) return;
    const hm = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*$/);
    if (hm) headings.push({ level: hm[1].length, text: hm[2].trim(), line: i });
  });
  return headings;
}

const sameHeading = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const findHeading = (markdown, text) => extractHeadings(markdown).find(h => sameHeading(h.text, text)) || null;

/** The part of a note under one heading, or null when it has no such heading. */
export function sectionOf(markdown, text) {
  const headings = extractHeadings(markdown);
  const at = headings.findIndex(h => sameHeading(h.text, text));
  if (at === -1) return null;
  const end = headings.slice(at + 1).find(h => h.level <= headings[at].level)?.line;
  return String(markdown).split(/\r?\n/).slice(headings[at].line, end).join('\n');
}

/** Markdown marks removed, for showing a heading as plain text. */
export const plainText = md => md
  .replace(/!?\[\[([^\]|]*\|)?([^\]]+)\]\]/g, '$2')
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/(\*\*|__|==|~~|`)(.+?)\1/g, '$2')
  .replace(/(^|\W)[*_](\S(?:.*?\S)?)[*_](?=\W|$)/g, '$1$2');

/** What a link is looked up by: the server cuts titles after 100 characters. */
export const linkKey = title => [...title].slice(0, 100).join('').trim().toLowerCase();

/** Titles this note links to, in order and without repeats. */
export function extractLinks(markdown) {
  const inFence = fenceTracker();
  const seen = new Map();
  String(markdown || '').split(/\r?\n/).forEach(line => {
    if (inFence(line)) return;
    for (const [, inner] of line.replace(/`[^`]*`/g, '').matchAll(/(?<!\\)!?\[\[([^[\]\n]+?)\]\]/g)) {
      const title = inner.split('|')[0].split('#')[0].trim();
      if (title && !seen.has(title.toLowerCase())) seen.set(title.toLowerCase(), title);
    }
  });
  return [...seen.values()];
}

function sanitize(html) {
  if (window.DOMPurify?.sanitize) {
    return window.DOMPurify.sanitize(html, {
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus'],
      ADD_ATTR: ['data-wikilink-target', 'data-wikilink-heading', 'data-embed-target', 'data-tag', 'data-task-line', 'type', 'checked'],
    });
  }
  return escapeHtml(html);
}

/** What a tag can hold: letters, marks and digits of every language. The same rule as _tag_of() in app/notes/parser.py. */
export const TAG_CHARS = '\\p{L}\\p{M}\\p{N}\\u200c\\u200d_/-';
const TAG_RE = new RegExp(`(^|\\s)#([${TAG_CHARS}]*[\\p{L}_][${TAG_CHARS}]*)`, 'gu');

/** Turn every #tag into a button, passed through `wrap`. */
export const tagsToButtons = (text, wrap) => text.replace(TAG_RE, (_, pre, name) => {
  const tag = name.replace(/\/+$/, '');
  return `${pre}${wrap(`<button type="button" class="inline-tag" data-tag="${tag.toLowerCase()}">#${tag}</button>`)}`;
});

function transformInlineTokens(text, knownTitlesSet, phPrefix, allPlaceholders) {
  const stash = html => {
    const token = `${phPrefix}${allPlaceholders.length}@@`;
    allPlaceholders.push(html);
    return token;
  };
  let out = text.replace(/\\(\[\[|#)/g, (_, ch) => stash(escapeHtml(ch)));
  out = out.replace(/(!?)\[\[([^\[\]\n]+?)\]\]/g, (_, bang, inner) => {
    const [targetPart, displayPart] = inner.split('|');
    const [rawTarget, rawHeading] = (targetPart || '').split('#');
    const target = (rawTarget || '').trim();
    const heading = (rawHeading || '').trim();
    if (!target && !heading) return `[[${inner}]]`;
    if (bang === '!' && target) {
      return stash(`<div class="note-embed" data-embed-target="${escapeHtml(target)}" data-embed-heading="${escapeHtml(heading)}">Loading ${escapeHtml(target)}…</div>`);
    }
    const label = (displayPart || [target, heading].filter(Boolean).join(' › ')).trim();
    const resolved = !target || knownTitlesSet.has(linkKey(target)); // [[#Heading]] stays in this note
    const cls = resolved ? 'wikilink' : 'wikilink is-unresolved';
    return stash(`<a href="#" class="${cls}" data-wikilink-target="${escapeHtml(target)}" data-wikilink-heading="${escapeHtml(heading)}">${escapeHtml(label)}</a>`);
  });
  out = out.replace(/==(?=\S)([^=\n]*[^=\s])==/g, (_, inner) => `${stash('<mark class="md-highlight">')}${inner}${stash('</mark>')}`);
  out = tagsToButtons(out, stash);
  out = out.replace(/\[\^([A-Za-z0-9_-]+)\]/g, (_, fid) => stash(`<sup class="md-footnote-ref">[${escapeHtml(fid)}]</sup>`));
  return out;
}

function preprocessMarkdown(rawBody, bodyStartLine, knownTitlesSet, phPrefix) {
  const lines = rawBody.split(/\r?\n/);
  const footnotes = {};
  const processedLines = [];
  const inFence = fenceTracker();
  let inComment = false;
  const allPlaceholders = [];

  for (let idx = 0; idx < lines.length; idx++) {
    let line = lines[idx];
    // %%comments%% are only for the writer. A lone %% with no partner stays as text.
    if (inComment) {
      const end = line.indexOf('%%');
      if (end !== -1) inComment = false;
      processedLines.push(end === -1 ? '' : line.slice(end + 2));
      continue;
    }
    if (inFence(line)) {
      processedLines.push(line);
      continue;
    }
    if (line.includes('%%')) {
      line = line.replace(/%%.*?%%/g, '');
      const start = line.indexOf('%%');
      if (start !== -1 && lines.slice(idx + 1).some(l => l.includes('%%'))) {
        inComment = true;
        line = line.slice(0, start);
      }
    }
    const fnDef = line.match(/^\[\^([A-Za-z0-9_-]+)\]:\s*(.*)$/);
    if (fnDef) {
      footnotes[fnDef[1]] = fnDef[2];
      processedLines.push(''); // keep the line count, headings report their line
      continue;
    }
    const parts = line.split(/(`+[^`]*`+)/g);
    for (let p = 0; p < parts.length; p++) {
      if (p % 2 === 1) continue;
      if (p === 0) {
        const taskM = parts[p].match(TASK_RE);
        if (taskM) {
          const checked = taskM[2] !== ' ';
          const absLine = bodyStartLine + idx;
          const cbToken = `${phPrefix}${allPlaceholders.length}@@`;
          allPlaceholders.push(`<input type="checkbox" class="md-task-checkbox" data-task-line="${absLine}"${checked ? ' checked' : ''}>`);
          parts[p] = `${taskM[1].slice(0, -1)}${cbToken}${parts[p].slice(taskM[0].length)}`;
        }
      }
      parts[p] = transformInlineTokens(parts[p], knownTitlesSet, phPrefix, allPlaceholders);
    }
    processedLines.push(parts.join(''));
  }

  let mdText = processedLines.join('\n');
  const fnEntries = Object.entries(footnotes);
  if (fnEntries.length) {
    const fnHtml = '<ol class="md-footnotes">' + fnEntries.map(([id, text]) => `<li><strong>[${escapeHtml(id)}]</strong> ${getMd().renderInline(text)}</li>`).join('') + '</ol>';
    const fnToken = `${phPrefix}${allPlaceholders.length}@@`;
    allPlaceholders.push(fnHtml);
    mdText += `\n\n---\n${fnToken}`;
  }
  return { mdText, placeholders: allPlaceholders };
}

function postprocess(container) {
  renderCallouts(container);
  container.querySelectorAll('.md-task-checkbox').forEach(box => {
    const item = box.closest('li');
    item?.classList.add('md-task-item');
    item?.classList.toggle('is-done', box.checked);
  });
  container.querySelectorAll('pre').forEach(pre => {
    pre.insertAdjacentHTML('beforeend', '<button type="button" class="code-copy" data-copy-code>Copy</button>');
  });

  // Block unsafe hrefs
  container.querySelectorAll('a').forEach(a => {
    const href = (a.getAttribute('href') || '').trim();
    if (/^(javascript|vbscript|data):/i.test(href)) {
      a.removeAttribute('href');
    } else if (href && !href.startsWith('#')) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

export function renderMarkdownToElement(container, markdown, knownTitlesSet = new Set()) {
  const phPrefix = `@@NPH${Math.random().toString(36).slice(2, 8)}_`;
  const { body, bodyStartLine } = splitFrontmatter(markdown);
  const { mdText, placeholders } = preprocessMarkdown(body, bodyStartLine, knownTitlesSet, phPrefix);
  const html = getMd().render(mdText, { offset: bodyStartLine });
  const phRe = new RegExp(`${phPrefix}(\\d+)@@`, 'g');
  // A placeholder can stand inside another one, for example a \# in the text of a link.
  const fill = part => part.replace(phRe, (_, idx) => fill(placeholders[Number(idx)] ?? ''));
  container.innerHTML = sanitize(fill(html));
  postprocess(container);
}
