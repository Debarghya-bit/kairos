import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from '../../vendor/notes/d3-force.esm.js';
import { isMotionEnabled } from '../prefs.js';
import { fetchGraph } from './api.js';
import { drawGraph, readPalette } from './graph_draw.js';
import { buildModel } from './graph_model.js';

const MIN_ZOOM = 0.08;
const MAX_ZOOM = 5;
const clampZoom = k => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, k));

/**
 * One graph on one canvas: the big graph and the small one in the right panel are both this.
 * `getSettings` returns the live settings (see graph_settings.js).
 */
export function createGraphView({ canvas, tooltipEl, countEl, getSettings, getActiveNoteId, getFolderPath, onOpenNode }) {
  const ctx = canvas.getContext('2d');
  const wrap = canvas.parentElement;
  let raw = { nodes: [], edges: [] };
  let model = { nodes: [], links: [], near: new Map() };
  let palette = null;
  const places = new Map(); // where each note was, so an update never reshuffles the graph
  let visible = false;
  let raf = 0;
  let lastAt = 0;
  let size = { w: 0, h: 0, dpr: 1 };

  // The camera glides to `goal`. While `follow` is on, the goal is "everything in view".
  let view = null;
  let goal = null;
  let follow = true;

  let focus = null;
  let lit = 0;
  let hovering = false;
  let intro = 0;

  const sim = forceSimulation([]).stop();

  const applyForces = () => {
    const s = getSettings();
    const big = model.nodes.length > 400;
    sim
      .alphaDecay(big ? 0.04 : 0.026)
      .velocityDecay(0.42)
      .force('link', forceLink(model.links).id(d => d.id).distance(l => s.distance + l.source.r + l.target.r).strength(l => s.link / Math.sqrt(Math.min(l.source.degree, l.target.degree) || 1)))
      .force('charge', forceManyBody().strength(n => -s.repel * 260 * (0.7 + n.r / 12)).theta(big ? 1.1 : 0.9).distanceMax(700))
      .force('x', forceX(0).strength(s.center * 0.16))
      .force('y', forceY(0).strength(s.center * 0.16))
      .force('collide', forceCollide(d => d.r + 4));
  };

  const fitGoal = () => {
    if (!model.nodes.length) return { x: size.w / 2, y: size.h / 2, k: 1 };
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const n of model.nodes) {
      x0 = Math.min(x0, n.x - n.r);
      x1 = Math.max(x1, n.x + n.r);
      y0 = Math.min(y0, n.y - n.r);
      y1 = Math.max(y1, n.y + n.r + 14);
    }
    const pad = Math.min(48, size.w * 0.1);
    const k = Math.min(1.6, Math.max(MIN_ZOOM, Math.min((size.w - pad * 2) / (x1 - x0), (size.h - pad * 2) / (y1 - y0))));
    return { x: size.w / 2 - ((x0 + x1) / 2) * k, y: size.h / 2 - ((y0 + y1) / 2) * k, k };
  };

  const draw = () => {
    if (!size.w || !view) return;
    palette ??= readPalette();
    drawGraph(ctx, { ...size, model, view, focus, lit, intro, activeId: getActiveNoteId(), palette, settings: getSettings() });
  };

  /** Move `value` towards `to`; the same speed at 60 and at 144 Hz. */
  const ease = (value, to, dt, ms) => (Math.abs(to - value) < 0.002 ? to : to + (value - to) * Math.exp(-dt / ms));

  const frame = now => {
    raf = 0;
    if (!visible || !size.w) return;
    const dt = lastAt ? Math.min(50, now - lastAt) : 16;
    lastAt = now;
    let busy = drag !== null;
    if (sim.alpha() > sim.alphaMin()) {
      sim.tick();
      busy = true;
    }
    intro = ease(intro, 1, dt, 160);
    lit = ease(lit, hovering ? 1 : 0, dt, 70);
    if (!lit && !hovering) focus = null;
    if (follow) goal = fitGoal();
    const off = Math.abs(goal.x - view.x) + Math.abs(goal.y - view.y) + Math.abs(goal.k - view.k) * 300;
    if (off > 0.4) {
      for (const key of ['x', 'y', 'k']) view[key] = goal[key] + (view[key] - goal[key]) * Math.exp(-dt / 90);
    } else view = { ...goal };
    draw();
    if (busy || off > 0.4 || intro < 1 || lit !== (hovering ? 1 : 0)) raf = requestAnimationFrame(frame);
    else lastAt = 0;
  };

  const wake = () => {
    if (!visible || raf) return;
    if (!isMotionEnabled() && !drag) {
      // No animation: work out the final picture (for at most 0.4 s) and draw it once.
      const until = performance.now() + 400;
      while (sim.alpha() > sim.alphaMin() && performance.now() < until) sim.tick();
      intro = 1;
      lit = hovering ? 1 : 0;
      if (!hovering) focus = null;
      if (follow) goal = fitGoal();
      view = { ...goal };
    }
    raf = requestAnimationFrame(frame);
  };

  const resize = () => {
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (!w || !h || (w === size.w && h === size.h && dpr === size.dpr)) return;
    if (goal && !follow) {
      // Keep the same spot in the middle.
      for (const v of [view, goal]) {
        v.x += (w - size.w) / 2;
        v.y += (h - size.h) / 2;
      }
    }
    size = { w, h, dpr };
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    view ??= { x: w / 2, y: h / 2, k: 0.6 };
    goal ??= { ...view };
    draw(); // setting the size clears the canvas; without this it would flash
    wake();
  };

  const remember = () => model.nodes.forEach(n => places.set(n.id, { x: n.x, y: n.y }));

  const rebuild = (heat = 1) => {
    remember();
    const next = buildModel(raw, getSettings(), getFolderPath);
    let fresh = 0;
    for (const n of next.nodes) {
      let spot = places.get(n.id);
      if (!spot) {
        fresh++;
        const friend = [...next.near.get(n.id)].map(id => places.get(id)).find(Boolean);
        if (friend) spot = { x: friend.x + (Math.random() - 0.5) * 40, y: friend.y + (Math.random() - 0.5) * 40 };
      }
      if (spot) Object.assign(n, spot); // the rest start in the simulation's own spiral
    }
    model = next;
    focus = focus && model.nodes.find(n => n.id === focus.id);
    sim.nodes(model.nodes);
    applyForces();
    sim.alpha(fresh > model.nodes.length / 2 ? 1 : heat);
    if (!focus) setHover(null);
    const notes = model.nodes.filter(n => !n.tag).length;
    const count = `${notes} ${notes === 1 ? 'note' : 'notes'} · ${model.links.length} ${model.links.length === 1 ? 'link' : 'links'}`;
    if (countEl) countEl.textContent = notes ? count : 'Nothing to show. Check the filters.';
    canvas.setAttribute('aria-label', `Graph of ${count}`);
    wake();
  };

  let loadToken = 0;
  const load = async () => {
    const mine = ++loadToken;
    const { local, depth } = getSettings();
    const center = local ? getActiveNoteId() : null;
    const next = local && !center ? { nodes: [], edges: [] } : await fetchGraph(center, depth);
    if (mine !== loadToken || !visible) return;
    const same = JSON.stringify(next) === JSON.stringify(raw);
    raw = next;
    if (same && model.nodes.length) wake();
    else rebuild(0.35);
  };

  // --- Pointer ---------------------------------------------------------

  const pointers = new Map();
  let drag = null; // {node, moved} or {pan: true, moved}
  let pinch = 0;

  const at = e => {
    const box = canvas.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  const toGraph = p => ({ x: (p.x - view.x) / view.k, y: (p.y - view.y) / view.k });

  const nodeAt = p => {
    const g = toGraph(p);
    let best = null;
    let bestGap = 6 / view.k; // easy to hit even when small
    for (const n of model.nodes) {
      const gap = Math.hypot(g.x - n.x, g.y - n.y) - n.r;
      if (gap < bestGap) [best, bestGap] = [n, gap];
    }
    return best;
  };

  const setHover = (node, p) => {
    hovering = Boolean(node);
    if (node) focus = node;
    canvas.style.cursor = node ? 'pointer' : '';
    if (tooltipEl) {
      tooltipEl.hidden = !node;
      if (node && p) {
        tooltipEl.textContent = `${node.title}${node.ghost ? ' (not written yet)' : ''} · ${node.degree} ${node.degree === 1 ? 'link' : 'links'}`;
        tooltipEl.style.left = `${Math.max(8, Math.min(p.x + 14, size.w - tooltipEl.offsetWidth - 8))}px`;
        tooltipEl.style.top = `${Math.max(8, Math.min(p.y + 14, size.h - tooltipEl.offsetHeight - 8))}px`;
      }
    }
    wake();
  };

  const zoomAt = (p, factor) => {
    follow = false;
    const k = clampZoom(goal.k * factor);
    const f = k / goal.k;
    goal = { x: p.x - (p.x - goal.x) * f, y: p.y - (p.y - goal.y) * f, k };
    wake();
  };

  const moveBy = (dx, dy) => {
    follow = false;
    goal = { x: view.x + dx, y: view.y + dy, k: view.k };
    view = { ...goal };
    wake();
  };

  const release = () => {
    if (drag?.node) {
      drag.node.fx = null;
      drag.node.fy = null;
      sim.alphaTarget(0);
    }
    drag = null;
    canvas.classList.remove('is-panning');
  };

  canvas.addEventListener('pointerdown', e => {
    if (!view || e.button) return;
    canvas.setPointerCapture(e.pointerId);
    const p = at(e);
    pointers.set(e.pointerId, p);
    release();
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinch = Math.hypot(a.x - b.x, a.y - b.y);
      return;
    }
    const node = nodeAt(p);
    drag = node ? { node, start: p, moved: false } : { start: p, moved: false };
  });

  canvas.addEventListener('pointermove', e => {
    if (!view) return;
    const p = at(e);
    const before = pointers.get(e.pointerId);
    if (!before) {
      const node = nodeAt(p);
      if (node !== (hovering ? focus : null)) setHover(node, p);
      return;
    }
    pointers.set(e.pointerId, p);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const gap = Math.hypot(a.x - b.x, a.y - b.y);
      moveBy((p.x - before.x) / 2, (p.y - before.y) / 2);
      if (pinch) zoomAt({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, gap / pinch);
      view = { ...goal };
      pinch = gap;
      return;
    }
    if (!drag) return;
    if (!drag.moved && Math.hypot(p.x - drag.start.x, p.y - drag.start.y) < 4) return;
    if (!drag.moved) {
      drag.moved = true;
      follow = false;
      if (drag.node) {
        if (tooltipEl) tooltipEl.hidden = true;
        sim.alphaTarget(0.25).alpha(Math.max(sim.alpha(), 0.25));
      } else canvas.classList.add('is-panning');
    }
    if (drag.node) {
      const g = toGraph(p);
      drag.node.fx = g.x;
      drag.node.fy = g.y;
      wake();
    } else moveBy(p.x - before.x, p.y - before.y);
  });

  const end = e => {
    if (!pointers.delete(e.pointerId)) return;
    const clicked = e.type === 'pointerup' && drag?.node && !drag.moved ? drag.node : null;
    release();
    pinch = 0;
    if (clicked) {
      setHover(null);
      onOpenNode(clicked);
    }
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('pointerleave', () => { if (!pointers.size) setHover(null); });

  canvas.addEventListener('wheel', e => {
    if (!view) return;
    e.preventDefault();
    // In step with the wheel, so trackpads with many small moves zoom as smoothly as a mouse.
    const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    zoomAt(at(e), Math.exp(-Math.max(-160, Math.min(160, delta)) * 0.0022));
  }, { passive: false });

  const fit = () => {
    follow = true;
    wake();
  };
  canvas.addEventListener('dblclick', e => { if (!nodeAt(at(e))) fit(); });

  new ResizeObserver(resize).observe(wrap);
  const recolor = () => {
    palette = null;
    wake();
  };
  new MutationObserver(recolor).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-accent', 'style'] });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', recolor);

  return {
    show: () => {
      visible = true;
      resize();
      return load();
    },
    hide: () => {
      visible = false;
      cancelAnimationFrame(raf);
      raf = 0;
      lastAt = 0;
      setHover(null);
    },
    refresh: () => (visible ? load() : undefined),
    /** A setting changed: `what` is 'data', 'model', 'forces' or 'look'. */
    update: what => {
      if (!visible) return;
      if (what === 'data') load();
      else if (what === 'model') rebuild(0.5);
      else if (what === 'forces') {
        applyForces();
        sim.alpha(Math.max(sim.alpha(), 0.5));
      }
      wake();
    },
    zoomBy: factor => view && zoomAt({ x: size.w / 2, y: size.h / 2 }, factor),
    fit,
  };
}
