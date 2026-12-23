import { accountKey } from '../account-storage.js';
import { accents } from '../prefs.js';
import { escapeHtml } from '../text.js';

const KEY = accountKey('routine.notes.graph');
const DEFAULTS = {
  q: '', tags: false, existing: false, orphans: true, local: false, depth: 1,
  groups: [],
  arrows: false, fade: 0, size: 1, thickness: 1,
  center: 0.4, repel: 0.5, link: 0.6, distance: 55,
};
// What has to be redone when a setting changes.
const EFFECT = {
  local: 'data', depth: 'data', q: 'model', tags: 'model', existing: 'model', orphans: 'model', size: 'model', groups: 'model',
  center: 'forces', repel: 'forces', link: 'forces', distance: 'forces',
};
const NOT_SAVED = { q: '', local: false }; // a forgotten filter would look like missing notes

/** The graph's settings panel. `onChange(what)` is told what to redo. */
export function createGraphSettings({ panel, groupsEl, onChange }) {
  let settings = { ...DEFAULTS };
  try {
    settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}'), ...NOT_SAVED };
  } catch {}
  if (!Array.isArray(settings.groups)) settings.groups = [];

  const save = what => {
    localStorage.setItem(KEY, JSON.stringify(settings));
    onChange(what);
  };

  const renderGroups = () => {
    groupsEl.innerHTML = settings.groups
      .map((g, i) => `
        <div class="graph-group">
          <input type="search" value="${escapeHtml(g.query)}" data-group-query="${i}" placeholder="#tag, path:folder or words" aria-label="Group ${i + 1} search">
          <input type="color" value="${escapeHtml(g.color)}" data-group-color="${i}" aria-label="Group ${i + 1} colour">
          <button type="button" class="icon-button" data-group-remove="${i}" aria-label="Remove group ${i + 1}">×</button>
        </div>`)
      .join('');
  };

  const render = () => {
    panel.querySelectorAll('[data-graph-setting]').forEach(el => {
      const value = settings[el.dataset.graphSetting];
      if (el.type === 'checkbox') el.checked = value;
      else el.value = value;
    });
    panel.querySelector('[data-graph-setting="depth"]').disabled = !settings.local;
    renderGroups();
  };

  panel.addEventListener('input', e => {
    const key = e.target.dataset.graphSetting;
    const group = settings.groups[e.target.dataset.groupQuery ?? e.target.dataset.groupColor];
    if (group) {
      if (e.target.type === 'color') group.color = e.target.value;
      else group.query = e.target.value;
      save('model');
    } else if (key) {
      settings[key] = e.target.type === 'checkbox' ? e.target.checked : typeof DEFAULTS[key] === 'number' ? Number(e.target.value) : e.target.value;
      if (key === 'local') panel.querySelector('[data-graph-setting="depth"]').disabled = !settings.local;
      save(EFFECT[key] || 'look');
    }
  });

  panel.addEventListener('click', e => {
    const remove = e.target.closest('[data-group-remove]');
    if (remove) settings.groups.splice(Number(remove.dataset.groupRemove), 1);
    else if (e.target.closest('[data-graph-add-group]')) {
      settings.groups.push({ query: '', color: accents[(settings.groups.length + 1) % accents.length].color });
    } else if (e.target.closest('[data-graph-defaults]')) settings = { ...DEFAULTS, groups: [] };
    else return;
    render();
    save('model');
    if (e.target.closest('[data-graph-defaults]')) onChange('data'); // Local may have been on
    if (!remove) groupsEl.querySelector('.graph-group:last-child input')?.focus();
  });

  render();
  return { get: () => settings };
}
