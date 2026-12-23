/** Colours come from the theme's own tokens, so the graph follows every theme and accent. */
export function readPalette() {
  const s = getComputedStyle(document.documentElement);
  const token = name => s.getPropertyValue(name).trim();
  return { node: token('--muted'), line: token('--muted'), text: token('--ink'), accent: token('--accent'), tag: token('--success') };
}

const clamp01 = v => Math.max(0, Math.min(1, v));
const shorten = title => (title.length > 34 ? `${title.slice(0, 33)}…` : title);

/**
 * One frame. `view` maps graph to screen: screen = node * k + (x, y).
 * `lit` runs 0 to 1 as the hover highlight around `focus` fades in, `intro` as the lines appear.
 */
export function drawGraph(ctx, { w, h, dpr, model, view, focus, lit, intro, activeId, palette, settings }) {
  const { nodes, links, near } = model;
  const around = focus && near.get(focus.id);
  const inFocus = id => id === focus.id || around.has(id);
  const touches = l => focus && (l.source.id === focus.id || l.target.id === focus.id);

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.translate(view.x, view.y);
  ctx.scale(view.k, view.k);

  const drawLinks = (which, color, alpha, width) => {
    if (alpha <= 0.01) return;
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = (width * settings.thickness) / view.k;
    ctx.beginPath();
    for (const l of which) {
      ctx.moveTo(l.source.x, l.source.y);
      ctx.lineTo(l.target.x, l.target.y);
    }
    ctx.stroke();
    if (!settings.arrows || view.k < 0.35) return;
    const size = (4 + width * settings.thickness) / Math.max(0.7, view.k);
    ctx.beginPath();
    const arrow = (from, to) => {
      const a = Math.atan2(to.y - from.y, to.x - from.x);
      const x = to.x - Math.cos(a) * to.r;
      const y = to.y - Math.sin(a) * to.r;
      ctx.moveTo(x, y);
      ctx.lineTo(x - Math.cos(a - 0.45) * size, y - Math.sin(a - 0.45) * size);
      ctx.lineTo(x - Math.cos(a + 0.45) * size, y - Math.sin(a + 0.45) * size);
      ctx.closePath();
    };
    for (const l of which) {
      arrow(l.source, l.target);
      if (l.both) arrow(l.target, l.source);
    }
    ctx.fill();
  };

  drawLinks(focus ? links.filter(l => !touches(l)) : links, palette.line, (0.34 - 0.26 * lit) * intro, 1);
  if (focus) {
    const own = links.filter(touches);
    drawLinks(own, palette.line, 0.34 * (1 - lit) * intro, 1);
    drawLinks(own, palette.accent, 0.95 * lit * intro, 1.5);
  }

  for (const n of nodes) {
    const isActive = n.id === activeId;
    const on = !focus || inFocus(n.id);
    ctx.globalAlpha = (n.ghost ? 0.4 : 1) * (on ? 1 : 1 - 0.8 * lit);
    ctx.fillStyle = n === focus || isActive ? palette.accent : n.color || (n.tag ? palette.tag : palette.node);
    ctx.beginPath();
    ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
    ctx.fill();
    if (isActive || n === focus) {
      ctx.strokeStyle = palette.accent;
      ctx.lineWidth = 1.5 / view.k;
      ctx.globalAlpha *= 0.55;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r + 3.5 / view.k, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // Names are drawn at screen size and fade in with the zoom; well-linked notes show theirs first.
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = palette.text;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.font = '12px "DM Sans", sans-serif';
  for (const n of nodes) {
    const on = focus && inFocus(n.id);
    const byZoom = clamp01((view.k * (0.62 + n.r / 16) - 0.62 + settings.fade * 0.5) / 0.3) * (n.ghost ? 0.55 : 0.88);
    const alpha = on ? byZoom + (1 - byZoom) * lit : byZoom * (1 - 0.85 * lit);
    const x = n.x * view.k + view.x;
    const y = (n.y + n.r) * view.k + view.y + 4;
    if (alpha < 0.03 || x < -120 || x > w + 120 || y < -20 || y > h + 20) continue;
    ctx.globalAlpha = alpha;
    ctx.fillText(shorten(n.title), x, y);
  }
  ctx.globalAlpha = 1;
}
