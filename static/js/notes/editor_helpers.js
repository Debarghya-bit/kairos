import { resolveNoteByTitle } from './api.js';
import { renderMarkdownToElement, sectionOf, splitFrontmatter } from './markdown.js';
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
export function resolveNoteCached(title) {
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
      const res = await resolveNoteCached(target);
      if (!res.found || !res.note) {
        el.innerHTML = `<p class="embed-missing">Missing note: ${escapeHtml(target)}</p>`;
        continue;
      }
      const nextVisited = new Set(visited);
      nextVisited.add(key);
      const header = document.createElement('div');
      header.className = 'embed-title';
      const heading = el.dataset.embedHeading;
      header.innerHTML = `<a href="#" class="wikilink" data-wikilink-target="${escapeHtml(res.note.title)}" data-wikilink-heading="${escapeHtml(heading)}"></a>`;
      header.firstChild.textContent = heading ? `${res.note.title} › ${heading}` : res.note.title;
      const body = document.createElement('div');
      body.className = 'embed-body';
      const section = heading ? sectionOf(res.note.content, heading) : res.note.content || '';
      renderMarkdownToElement(body, section ?? `*No heading “${heading}” in this note.*`, getKnownTitles());
      // Their line numbers belong to the other note, so ticking them here would edit this one.
      body.querySelectorAll('.md-task-checkbox').forEach(box => { box.disabled = true; });
      el.innerHTML = '';
      el.append(header, body);
      await resolveEmbedsInContainer(body, nextVisited, depth + 1, getKnownTitles);
    } catch {
      el.textContent = `Could not load embed: ${target}`;
    }
  }
}
