// What the graph shows: raw notes and links in, filtered nodes and links out. No drawing here.

/** Search text for the filter and the colour groups: words, #tag, tag:name or path:folder. */
export function matchesQuery(node, query, folderPath = '') {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const tag = q.match(/^(?:tag:\s*#?|#)(.*)$/);
  if (tag) return node.tags.some(t => t.startsWith(tag[1]));
  if (q.startsWith('path:')) return folderPath.toLowerCase().includes(q.slice(5).trim());
  return node.title.toLowerCase().includes(q) || node.tags.some(t => t.includes(q));
}

export function buildModel(raw, settings, pathOf = () => '') {
  const kept = new Map();
  for (const n of raw.nodes) if (!settings.existing || !n.ghost) kept.set(n.id, { ...n, degree: 0 });

  // A→B and B→A are one line on screen; `both` puts an arrow on each end.
  const links = new Map();
  for (const { source, target } of raw.edges) {
    if (!kept.has(source) || !kept.has(target)) continue;
    const back = links.get(`${target}|${source}`);
    if (back) back.both = true;
    else links.set(`${source}|${target}`, { source, target, both: false });
  }
  if (settings.tags) {
    for (const n of [...kept.values()]) {
      for (const name of n.tags) {
        const id = `tag:${name}`;
        if (!kept.has(id)) kept.set(id, { id, title: `#${name}`, tags: [name], degree: 0, tag: true });
        links.set(`${n.id}|${id}`, { source: n.id, target: id, both: false });
      }
    }
  }
  for (const l of links.values()) {
    kept.get(l.source).degree++;
    kept.get(l.target).degree++;
  }

  const query = settings.q || '';
  const shown = new Map();
  for (const n of kept.values()) {
    if (n.tag || (n.degree === 0 && !settings.orphans)) continue;
    if (matchesQuery(n, query, pathOf(n.folder_id))) shown.set(n.id, n);
  }
  // A tag is shown while one of its notes is.
  for (const l of links.values()) {
    const tag = kept.get(l.target);
    if (tag.tag && shown.has(l.source)) shown.set(tag.id, tag);
  }

  const near = new Map([...shown.keys()].map(id => [id, new Set()]));
  const shownLinks = [...links.values()].filter(l => shown.has(l.source) && shown.has(l.target));
  for (const l of shownLinks) {
    near.get(l.source).add(l.target);
    near.get(l.target).add(l.source);
  }
  const nodes = [...shown.values()].map(n => ({
    ...n,
    r: Math.min(15, 3.6 + Math.sqrt(n.degree) * 1.5) * settings.size,
    color: n.tag ? null : settings.groups.find(g => g.query.trim() && matchesQuery(n, g.query, pathOf(n.folder_id)))?.color || null,
  }));
  return { nodes, links: shownLinks, near };
}
