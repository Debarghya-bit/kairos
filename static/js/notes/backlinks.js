import { getBacklinks, getRelated, linkUnlinkedMention, listProjects } from './api.js';
import { extractHeadings, extractLinks, linkKey, plainText } from './markdown.js';
import { api, emit } from '../api.js';
import { escapeHtml } from '../text.js';

export function createBacklinksPanel({
  root, linkedEl, unlinkedEl, outgoingEl, outlineEl, getKnownTitles, onOpenNote, onOpenLink, onJumpHeading, onLinkedMention, onTab, onProject,
}) {
  const projectEl = root.querySelector('#note-project-select');
  let currentNoteId = null;
  let fetchToken = 0;

  const emptyStateHtml = (iconSvg, title, hint) => `
    <div class="notes-empty-state">
      <span class="notes-empty-icon" aria-hidden="true">${iconSvg}</span>
      <p class="notes-empty">${escapeHtml(title)}</p>
      <p class="notes-empty-hint">${escapeHtml(hint)}</p>
    </div>`;

  const LINK_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
  const MENTION_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
  const OUTLINE_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>';

  const setTab = tab => {
    root.querySelectorAll('[data-right-tab]').forEach(btn => {
      const active = btn.dataset.rightTab === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    root.querySelectorAll('[data-right-pane]').forEach(pane => {
      pane.hidden = pane.dataset.rightPane !== tab;
    });
    onTab(tab);
  };

  root.addEventListener('click', async e => {
    const tabBtn = e.target.closest('[data-right-tab]');
    if (tabBtn) {
      setTab(tabBtn.dataset.rightTab);
      return;
    }
    const outBtn = e.target.closest('.wikilink');
    if (outBtn) {
      e.preventDefault();
      onOpenLink(outBtn.dataset.wikilinkTarget, '');
      return;
    }
    const taskBtn = e.target.closest('[data-open-task]');
    if (taskBtn) {
      const task = await api(`/api/tasks/${taskBtn.dataset.openTask}`).catch(() => null);
      if (task) emit('open-task-modal', { task });
      return;
    }
    const openBtn = e.target.closest('[data-open-source-note]');
    if (openBtn) {
      onOpenNote(Number(openBtn.dataset.openSourceNote));
      return;
    }
    const linkBtn = e.target.closest('[data-link-mention]');
    if (linkBtn && currentNoteId) {
      const sourceId = Number(linkBtn.dataset.sourceId);
      const occ = Number(linkBtn.dataset.occIndex);
      linkBtn.disabled = true;
      try {
        const res = await linkUnlinkedMention(currentNoteId, sourceId, occ);
        renderBacklinks(res.backlinks);
        if (onLinkedMention) onLinkedMention(sourceId);
      } catch {
        linkBtn.disabled = false;
      }
      return;
    }
    const hdBtn = e.target.closest('[data-outline-line]');
    if (hdBtn) {
      onJumpHeading(hdBtn.dataset.outlineText, Number(hdBtn.dataset.outlineLine));
    }
  });

  const renderBacklinks = data => {
    const linked = data?.linked || [];
    const unlinked = data?.unlinked || [];
    linkedEl.innerHTML = linked.length
      ? linked
          .map(
            item => `
            <div class="backlink-card">
              <button type="button" class="backlink-title" data-open-source-note="${item.source_id}">${escapeHtml(item.source_title)}</button>
              ${(item.snippets || []).map(s => `<p class="backlink-snippet">${escapeHtml(s)}</p>`).join('')}
            </div>`
          )
          .join('')
      : emptyStateHtml(LINK_ICON, 'No linked mentions yet.', 'Type [[ in a note to link it here.');

    unlinkedEl.innerHTML = unlinked.length
      ? unlinked
          .map(
            item => `
            <div class="backlink-card">
              <div class="backlink-card-head">
                <button type="button" class="backlink-title" data-open-source-note="${item.source_id}">${escapeHtml(item.source_title)}</button>
                <button type="button" class="keycap mini-keycap" data-link-mention="1" data-source-id="${item.source_id}" data-occ-index="${item.occurrence_index}">Link it</button>
              </div>
              <p class="backlink-snippet">${escapeHtml(item.snippet)}</p>
            </div>`
          )
          .join('')
      : emptyStateHtml(MENTION_ICON, 'No unlinked mentions found.', 'Plain-text mentions of this note title appear here.');
  };

  /** Notes with much in common and the tasks that belong to this note. A group without content stays away. */
  const renderRelated = ({ related, tasks }) => {
    const show = (name, html) => {
      root.querySelector(`#note-${name}`).innerHTML = html;
      root.querySelector(`#note-${name}-group`).hidden = !html;
    };
    show('related', related.map(n => `
      <div class="backlink-card"><button type="button" class="backlink-title" data-open-source-note="${n.id}">${escapeHtml(n.title)}</button>
        <p class="backlink-snippet">${escapeHtml(n.why)}</p></div>`).join(''));
    show('tasks', tasks.map(t => `
      <div class="backlink-card ${t.completed ? 'is-complete' : ''}"><button type="button" class="backlink-title" data-open-task="${t.id}">${escapeHtml(t.content)}</button>
        <p class="backlink-snippet">${escapeHtml([t.date || 'No day', t.completed && 'done', t.written_here && 'written in this note'].filter(Boolean).join(' · '))}</p></div>`).join(''));
  };

  /** The project of the open note. */
  const showProject = async note => {
    const projects = await listProjects().catch(() => null);
    if (!projects || note.id !== currentNoteId) return;
    projectEl.innerHTML = `<option value="">No project</option>${projects.map(p => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join('')}`;
    projectEl.value = note.project_id || '';
    projectEl.disabled = false;
  };
  projectEl.addEventListener('change', () => onProject(currentNoteId, Number(projectEl.value) || null));

  const refreshBacklinks = async noteId => {
    currentNoteId = noteId;
    const tok = ++fetchToken;
    if (!noteId) {
      for (const el of [linkedEl, unlinkedEl, outgoingEl, outlineEl]) el.innerHTML = '';
      renderRelated({ related: [], tasks: [] });
      projectEl.value = '';
      projectEl.disabled = true;
      return;
    }
    try {
      const [data, related] = await Promise.all([getBacklinks(noteId), getRelated(noteId)]);
      if (tok !== fetchToken) return;
      renderBacklinks(data);
      renderRelated(related);
    } catch {
      if (tok === fetchToken) linkedEl.innerHTML = '<p class="notes-empty">Could not load backlinks.</p>';
    }
  };

  const refreshOutline = markdown => {
    const known = getKnownTitles();
    const links = extractLinks(markdown);
    outgoingEl.innerHTML = links.length
      ? links.map(t => `<a href="#" class="wikilink outgoing-link${known.has(linkKey(t)) ? '' : ' is-unresolved'}" data-wikilink-target="${escapeHtml(t)}" data-wikilink-heading="">${escapeHtml(t)}</a>`).join('')
      : '<p class="notes-empty">This note links to nothing yet.</p>';
    const headings = extractHeadings(markdown);
    outlineEl.innerHTML = headings.length
      ? headings
          .map(
            h => `<button type="button" class="outline-item depth-${h.level}" data-outline-line="${h.line}" data-outline-text="${escapeHtml(h.text)}">${escapeHtml(plainText(h.text))}</button>`
          )
          .join('')
      : emptyStateHtml(OUTLINE_ICON, 'No headings in this note.', 'Start a line with # or ## to build an outline.');
  };

  return { refreshBacklinks, refreshOutline, setTab, showProject };
}
