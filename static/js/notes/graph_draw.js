export function isReducedMotion() {
  const h = document.documentElement;
  if (h.classList.contains('no-motion') || h.dataset.motion === 'off') return true;
  if (h.dataset.motion === 'system' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true;
  return false;
}

export function readThemePalette() {
  const s = getComputedStyle(document.documentElement);
  return {
    accent: s.getPropertyValue('--accent').trim() || '#c5480f',
    accentStrong: s.getPropertyValue('--accent-strong').trim() || '#8f3107',
    ink: s.getPropertyValue('--ink').trim() || '#24201b',
    muted: s.getPropertyValue('--muted').trim() || '#585148',
    line: s.getPropertyValue('--line').trim() || '#bfb4a2',
  };
}

export function drawGraphCanvas({ canvas, ctx, simNodes, simLinks, adj, hoveredNode, activeId, edgeAlpha, transform }) {
  const rect = canvas.parentElement.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(300, Math.floor(rect.width));
  const h = Math.max(320, Math.floor(rect.height));
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
  }

  const pal = readThemePalette();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.save();
  ctx.translate(w / 2 + transform.x, h / 2 + transform.y);
  ctx.scale(transform.k, transform.k);

  const neighbors = hoveredNode ? adj.get(hoveredNode.id) || new Set() : null;
  const isNeighbor = id => hoveredNode && (id === hoveredNode.id || neighbors.has(id));

  ctx.lineWidth = 1 / Math.max(0.5, transform.k);
  ctx.strokeStyle = pal.line;
  ctx.globalAlpha = (hoveredNode ? 0.14 : 0.48) * edgeAlpha;
  ctx.beginPath();
  for (let i = 0; i < simLinks.length; i++) {
    const e = simLinks[i];
    if (hoveredNode && (e.source.id === hoveredNode.id || e.target.id === hoveredNode.id)) continue;
    ctx.moveTo(e.source.x, e.source.y);
    ctx.lineTo(e.target.x, e.target.y);
  }
  ctx.stroke();

  if (hoveredNode) {
    ctx.strokeStyle = pal.accent;
    ctx.lineWidth = 1.8 / Math.max(0.5, transform.k);
    ctx.globalAlpha = 0.9 * edgeAlpha;
    ctx.beginPath();
    for (let i = 0; i < simLinks.length; i++) {
      const e = simLinks[i];
      if (e.source.id === hoveredNode.id || e.target.id === hoveredNode.id) {
        ctx.moveTo(e.source.x, e.source.y);
        ctx.lineTo(e.target.x, e.target.y);
      }
    }
    ctx.stroke();
  }

  const showAllLabels = simNodes.length <= 120 || transform.k >= 0.9;
  ctx.font = `${11 / Math.max(0.6, Math.sqrt(transform.k))}px "DM Sans", sans-serif`;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';

  for (let i = 0; i < simNodes.length; i++) {
    const n = simNodes[i];
    const lit = !hoveredNode || isNeighbor(n.id);
    ctx.globalAlpha = lit ? (n.ghost ? 0.52 : 0.96) : 0.16;
    const r = n.radius;
    ctx.beginPath();
    ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
    ctx.fillStyle = n.ghost ? pal.muted : (n.id === activeId ? pal.accentStrong : pal.accent);
    ctx.fill();
    if (n.id === activeId || n === hoveredNode) {
      ctx.lineWidth = 2 / Math.max(0.5, transform.k);
      ctx.strokeStyle = pal.ink;
      ctx.stroke();
    }
    if ((showAllLabels || isNeighbor(n.id) || n.degree >= 4) && lit) {
      ctx.fillStyle = pal.ink;
      ctx.fillText(n.title.slice(0, 26), n.x, n.y + r + 4);
    }
  }
  ctx.restore();
  ctx.globalAlpha = 1;
}
