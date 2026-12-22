import { escapeHtml } from '../text.js';

let mdInstance = null;

function getMd() {
  if (mdInstance) return mdInstance;
  if (typeof window.markdownit === 'function') {
    mdInstance = window.markdownit({ html: false, linkify: true, breaks: true, typographer: false });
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
  const lines = String(markdown || '').split(/\r?\n/);
  const headings = [];
  let fence = null;
  for (let i = bodyStartLine; i < lines.length; i++) {
    const line = lines[i];
    const fm = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fm) {
      if (!fence) fence = fm[1][0];
      else if (line.trim().startsWith(fence.repeat(3))) fence = null;
      continue;
    }
    if (fence) continue;
    const hm = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (hm) {
      headings.push({ level: hm[1].length, text: hm[2].trim(), line: i });
    }
  }
  return headings;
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

function transformInlineTokens(text, knownTitlesSet, phPrefix, allPlaceholders) {
  const stash = html => {
    const token = `${phPrefix}${allPlaceholders.length}@@`;
    allPlaceholders.push(html);
    return token;
  };
  let out = text.replace(/\\(\[\[|#)/g, (_, ch) => stash(escapeHtml(ch)));
  out = out.replace(/==([^=\n]+)==/g, (_, inner) => stash(`<mark class="md-highlight">${escapeHtml(inner)}</mark>`));
  out = out.replace(/(!?)\[\[([^\[\]\n]+?)\]\]/g, (_, bang, inner) => {
    const [targetPart, displayPart] = inner.split('|');
    const [rawTarget, rawHeading] = (targetPart || '').split('#');
    const target = (rawTarget || '').trim();
    const heading = (rawHeading || '').trim();
    if (!target) return escapeHtml(inner);
    if (bang === '!') {
      return stash(`<div class="note-embed" data-embed-target="${escapeHtml(target)}" data-embed-heading="${escapeHtml(heading)}">Loading ${escapeHtml(target)}…</div>`);
    }
    const label = (displayPart || (heading ? `${target} › ${heading}` : target)).trim();
    const resolved = knownTitlesSet.has(target.toLowerCase());
    const cls = resolved ? 'wikilink' : 'wikilink is-unresolved';
    return stash(`<a href="#" class="${cls}" data-wikilink-target="${escapeHtml(target)}" data-wikilink-heading="${escapeHtml(heading)}">${escapeHtml(label)}</a>`);
  });
  out = out.replace(/(^|[\s(])#([A-Za-z0-9_/-]*[A-Za-z_][A-Za-z0-9_/-]*)/g, (_, pre, tag) => {
    const clean = tag.replace(/\/+$/, '');
    return `${pre}${stash(`<button type="button" class="inline-tag" data-tag="${escapeHtml(clean.toLowerCase())}">#${escapeHtml(clean)}</button>`)}`;
  });
  out = out.replace(/\[\^([A-Za-z0-9_-]+)\]/g, (_, fid) => stash(`<sup class="md-footnote-ref">[${escapeHtml(fid)}]</sup>`));
  return out;
}

function preprocessMarkdown(rawBody, bodyStartLine, knownTitlesSet, phPrefix) {
  const lines = rawBody.split(/\r?\n/);
  const footnotes = {};
  const processedLines = [];
  let fence = null;
  const allPlaceholders = [];

  for (let idx = 0; idx < lines.length; idx++) {
    let line = lines[idx];
    const fm = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fm) {
      if (!fence) fence = fm[1][0];
      else if (line.trim().startsWith(fence.repeat(3))) fence = null;
      processedLines.push(line);
      continue;
    }
    if (fence) {
      processedLines.push(line);
      continue;
    }
    const fnDef = line.match(/^\[\^([A-Za-z0-9_-]+)\]:\s*(.*)$/);
    if (fnDef) {
      footnotes[fnDef[1]] = fnDef[2];
      continue;
    }
    const parts = line.split(/(`+[^`]*`+)/g);
    for (let p = 0; p < parts.length; p++) {
      if (p % 2 === 1) continue;
      if (p === 0) {
        const taskM = parts[p].match(/^([ \t]*[-*]\s+)\[([ xX])\]\s+(.*)$/);
        if (taskM) {
          const checked = taskM[2].toLowerCase() === 'x';
          const absLine = bodyStartLine + idx;
          const cbToken = `${phPrefix}${allPlaceholders.length}@@`;
          allPlaceholders.push(`<input type="checkbox" class="md-task-checkbox" data-task-line="${absLine}"${checked ? ' checked' : ''}>`);
          parts[p] = `${taskM[1]}${cbToken} ${taskM[3]}`;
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

/** Split a rendered "[!type] Title<br>body" paragraph, or null if it is not a callout. */
export function parseCallout(html) {
  // [\s\S]: markdown-it puts a newline after each <br>, which "." would not match.
  const m = html.match(/^\[!(note|tip|warning|danger|info)\]\s*([\s\S]*)$/i);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  const [title, ...body] = m[2].split('<br>');
  return { kind, title: title.trim() || kind.toUpperCase(), body: body.join('<br>').trim() };
}

function postprocessCalloutsAndHeadings(container) {
  // Style > [!type] Title callouts
  container.querySelectorAll('blockquote').forEach(bq => {
    const firstP = bq.querySelector('p');
    if (!firstP) return;
    const callout = parseCallout(firstP.innerHTML);
    if (!callout) return;
    const { kind, title, body } = callout;
    bq.classList.add('md-callout', `callout-${kind}`);
    firstP.innerHTML = `<strong class="callout-title">${title}</strong>${body ? `<span class="callout-body">${body}</span>` : ''}`;
  });

  // Add heading anchors & block unsafe hrefs
  container.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach(h => {
    h.dataset.headingText = (h.textContent || '').trim();
  });
  container.querySelectorAll('a').forEach(a => {
    const href = (a.getAttribute('href') || '').trim();
    if (/^(javascript|vbscript|data):/i.test(href)) {
      a.removeAttribute('href');
    } else if (href && href !== '#' && !a.classList.contains('wikilink')) {
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
    }
  });
}

export function renderMarkdownToElement(container, markdown, knownTitlesSet = new Set()) {
  const phPrefix = `@@NPH${Math.random().toString(36).slice(2, 8)}_`;
  const { body, bodyStartLine } = splitFrontmatter(markdown);
  const { mdText, placeholders } = preprocessMarkdown(body, bodyStartLine, knownTitlesSet, phPrefix);
  let html = getMd().render(mdText);
  const phRe = new RegExp(`${phPrefix}(\\d+)@@`, 'g');
  html = html.replace(phRe, (_, idx) => placeholders[Number(idx)] ?? '');
  container.innerHTML = sanitize(html);
  postprocessCalloutsAndHeadings(container);
}
