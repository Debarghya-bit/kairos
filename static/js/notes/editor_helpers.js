import { resolveNoteByTitle } from './api.js';
import { renderMarkdownToElement, splitFrontmatter } from './markdown.js';
import { escapeHtml } from '../text.js';

export function renderPropertiesPanel(markdown, propsEl, propsBody) {
  const { properties } = splitFrontmatter(markdown);
  const entries = Object.entries(properties);
  if (!entries.length) {
    propsEl.hidden = true;
    propsBody.innerHTML = '';
    return;
  }
  propsEl.hidden = false;
  propsBody.innerHTML = entries
    .map(([k, v]) => {
      const val = Array.isArray(v)
        ? v.map(x => `<span class="prop-pill">${escapeHtml(x)}</span>`).join('')
        : `<span class="prop-val">${escapeHtml(v)}</span>`;
      return `<div class="prop-row"><span class="prop-key">${escapeHtml(k)}</span><div class="prop-values">${val}</div></div>`;
    })
    .join('');
}

// Preview re-renders while typing; without a cache each render re-fetched every embed.
const EMBED_CACHE_MS = 5000;
const embedCache = new Map();
function resolveEmbedCached(title) {
  const key = title.toLowerCase();
  const hit = embedCache.get(key);
  if (hit && Date.now() - hit.at < EMBED_CACHE_MS) return hit.promise;
  const promise = resolveNoteByTitle(title);
  embedCache.set(key, { at: Date.now(), promise });
  promise.catch(() => embedCache.delete(key));
  if (embedCache.size > 200) embedCache.delete(embedCache.keys().next().value);
  return promise;
}

export async function resolveEmbedsInContainer(container, visited, depth, getKnownTitles) {
  if (depth > 2) return;
  const embeds = [...container.querySelectorAll('.note-embed[data-embed-target]')];
  for (const el of embeds) {
    const target = (el.dataset.embedTarget || '').trim();
    const key = target.toLowerCase();
    if (!target || visited.has(key)) {
      el.innerHTML = `<p class="embed-cycle">Embed cycle or empty target: ${escapeHtml(target)}</p>`;
      continue;
    }
    try {
      const res = await resolveEmbedCached(target);
      if (!res.found || !res.note) {
        el.innerHTML = `<p class="embed-missing">Missing note: ${escapeHtml(target)}</p>`;
        continue;
      }
      const nextVisited = new Set(visited);
      nextVisited.add(key);
      const header = document.createElement('div');
      header.className = 'embed-title';
      header.textContent = res.note.title;
      const body = document.createElement('div');
      body.className = 'embed-body';
      renderMarkdownToElement(body, res.note.content || '', getKnownTitles());
      el.innerHTML = '';
      el.append(header, body);
      await resolveEmbedsInContainer(body, nextVisited, depth + 1, getKnownTitles);
    } catch {
      el.textContent = `Could not load embed: ${target}`;
    }
  }
}

export function applyMarkdownAction(textarea, action) {
  textarea.focus();
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  const val = textarea.value;
  const sel = val.slice(start, end);
  const wrap = (pre, post, placeholder) => {
    const inner = sel || placeholder;
    const rep = `${pre}${inner}${post}`;
    textarea.value = val.slice(0, start) + rep + val.slice(end);
    textarea.setSelectionRange(start + pre.length, start + pre.length + inner.length);
  };
  const prefixLine = prefix => {
    const lineStart = val.lastIndexOf('\n', start - 1) + 1;
    textarea.value = val.slice(0, lineStart) + prefix + val.slice(lineStart);
    textarea.setSelectionRange(start + prefix.length, end + prefix.length);
  };
  if (action === 'bold') wrap('**', '**', 'bold');
  else if (action === 'italic') wrap('*', '*', 'italic');
  else if (action === 'highlight') wrap('==', '==', 'highlight');
  else if (action === 'code') sel.includes('\n') ? wrap('```\n', '\n```', 'code') : wrap('`', '`', 'code');
  else if (action === 'link') wrap('[', '](https://)', 'link text');
  else if (action === 'heading') prefixLine('## ');
  else if (action === 'ul') prefixLine('- ');
  else if (action === 'ol') prefixLine('1. ');
  else if (action === 'task') prefixLine('- [ ] ');
  else if (action === 'quote') prefixLine('> ');
}
