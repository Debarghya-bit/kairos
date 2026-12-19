import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation } from '../../vendor/notes/d3-force.esm.js';
import { fetchGraph } from './api.js';
import { drawGraphCanvas, isReducedMotion } from './graph_draw.js';

export function createGraphView({ root, canvas, tooltipEl, filterEl, orphansEl, localEl, depthEl, getActiveNoteId, onOpenNode }) {
  const ctx = canvas.getContext('2d');
  let rawData = { nodes: [], edges: [] };
  let simNodes = [];
  let simLinks = [];
  let adj = new Map();
  let sim = null;
  let rafId = 0;
  let edgeAlpha = 1;
  let hoveredNode = null;
  let dragNode = null;
  let panning = false;
  let didDrag = false;
  let dragStart = { x: 0, y: 0 };
  let transform = { x: 0, y: 0, k: 1 };
  let frameCount = 0;
  let lastFpsSample = performance.now();
  let fps = 60;
  let visible = false;
  let lastFrameAt = 0;
  let drawFrame = 0;

  const updateDebug = running => {
    window.__notesGraphStats = { frames: frameCount, running, nodeCount: simNodes.length, edgeCount: simLinks.length, fps };
  };

  const stopLoop = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastFrameAt = 0;
    updateDebug(false);
  };

  const renderFrame = () => drawGraphCanvas({
    canvas, ctx, simNodes, simLinks, adj, hoveredNode, activeId: getActiveNoteId(), edgeAlpha, transform,
  });

  // Input (pan, zoom, hover) can fire many times per frame: draw once, on the next frame.
  // While the simulation loop runs it already redraws every frame.
  const scheduleRender = () => {
    if (rafId || drawFrame || !visible) return;
    drawFrame = requestAnimationFrame(() => {
      drawFrame = 0;
      renderFrame();
    });
  };

  const stepFrame = now => {
    if (!visible) return stopLoop();
    frameCount++;
    if (frameCount % 15 === 0) {
      const dt = now - lastFpsSample;
      if (dt > 0) fps = Math.round((15 * 1000) / dt);
      lastFpsSample = now;
    }
    let needsMore = false;
    if (sim && sim.alpha() > sim.alphaMin()) {
      sim.tick();
      needsMore = true;
    }
    if (edgeAlpha < 1) {
      // Time-based fade (~330 ms) so it looks the same at 60, 120 or 144 Hz.
      const dt = lastFrameAt ? Math.min(50, now - lastFrameAt) : 16.7;
      edgeAlpha = Math.min(1, edgeAlpha + dt / 330);
      needsMore = true;
    }
    lastFrameAt = now;
    renderFrame();
    if (needsMore || dragNode) {
      updateDebug(true);
      rafId = requestAnimationFrame(stepFrame);
    } else {
      stopLoop();
    }
  };

  const wake = () => {
    if (!visible || rafId) return;
    lastFpsSample = performance.now();
    rafId = requestAnimationFrame(stepFrame);
  };

  const rebuildSimulation = () => {
    stopLoop();
    const q = (filterEl.value || '').trim().toLowerCase();
    const showOrphans = orphansEl.checked;
    const filteredNodes = rawData.nodes.filter(n => {
      if (!showOrphans && n.degree === 0) return false;
      if (!q) return true;
      return n.title.toLowerCase().includes(q) || (n.tags || []).some(t => t.toLowerCase().includes(q));
    });
    const allowed = new Set(filteredNodes.map(n => n.id));
    simNodes = filteredNodes.map(n => ({
      ...n,
      radius: Math.min(16, 4 + Math.sqrt(n.degree || 0) * 2.1),
      x: (Math.random() - 0.5) * 6,
      y: (Math.random() - 0.5) * 6,
    }));
    simLinks = rawData.edges
      .filter(e => allowed.has(e.source) && allowed.has(e.target))
      .map(e => ({ source: e.source, target: e.target }));

    adj = new Map();
    for (const e of simLinks) {
      if (!adj.has(e.source)) adj.set(e.source, new Set());
      if (!adj.has(e.target)) adj.set(e.target, new Set());
      adj.get(e.source).add(e.target);
      adj.get(e.target).add(e.source);
    }

    const count = Math.max(1, simNodes.length);
    sim = forceSimulation(simNodes)
      .stop()
      .alphaDecay(count > 400 ? 0.045 : 0.032)
      .force('link', forceLink(simLinks).id(d => d.id).distance(count > 300 ? 38 : 65).strength(0.6))
      .force('charge', forceManyBody().strength(count > 300 ? -48 : -110).theta(0.9).distanceMax(260))
      .force('center', forceCenter(0, 0))
      .force('collide', forceCollide(d => d.radius + 3).iterations(1));

    frameCount = 0;
    if (isReducedMotion()) {
      for (let i = 0; i < 240 && sim.alpha() > sim.alphaMin(); i++) sim.tick();
      sim.alpha(0);
      edgeAlpha = 1;
      frameCount = 1;
      renderFrame();
      updateDebug(false);
    } else {
      edgeAlpha = 0;
      sim.alpha(1);
      wake();
    }
  };

  const screenToGraph = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left - rect.width / 2 - transform.x) / transform.k,
      y: (clientY - rect.top - rect.height / 2 - transform.y) / transform.k,
    };
  };

  const findNodeAt = (gx, gy) => {
    for (let i = simNodes.length - 1; i >= 0; i--) {
      const n = simNodes[i];
      const dx = gx - n.x;
      const dy = gy - n.y;
      const hitR = n.radius + 5 / Math.max(0.6, transform.k);
      if (dx * dx + dy * dy <= hitR * hitR) return n;
    }
    return null;
  };

  canvas.addEventListener('mousedown', e => {
    const pt = screenToGraph(e.clientX, e.clientY);
    const hit = findNodeAt(pt.x, pt.y);
    didDrag = false;
    dragStart = { x: e.clientX, y: e.clientY };
    if (hit) {
      dragNode = hit;
      dragNode.fx = dragNode.x;
      dragNode.fy = dragNode.y;
      if (sim) sim.alpha(Math.max(sim.alpha(), 0.25));
      wake();
    } else {
      panning = true;
    }
  });

  window.addEventListener('mousemove', e => {
    if (!visible) return;
    if (dragNode) {
      if (Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) > 3) didDrag = true;
      const pt = screenToGraph(e.clientX, e.clientY);
      dragNode.fx = pt.x;
      dragNode.fy = pt.y;
      if (sim) sim.alpha(Math.max(sim.alpha(), 0.2));
      wake();
      return;
    }
    if (panning) {
      if (Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) > 3) didDrag = true;
      transform.x += e.clientX - dragStart.x;
      transform.y += e.clientY - dragStart.y;
      dragStart = { x: e.clientX, y: e.clientY };
      scheduleRender();
      return;
    }
    if (e.target !== canvas) return;
    const pt = screenToGraph(e.clientX, e.clientY);
    const hit = findNodeAt(pt.x, pt.y);
    if (hit !== hoveredNode) {
      hoveredNode = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      if (hit) {
        tooltipEl.hidden = false;
        tooltipEl.textContent = `${hit.title}${hit.ghost ? ' (unresolved)' : ''} · ${hit.degree} links`;
        const rect = canvas.parentElement.getBoundingClientRect();
        tooltipEl.style.left = `${Math.min(rect.width - 180, Math.max(8, e.clientX - rect.left + 12))}px`;
        tooltipEl.style.top = `${Math.min(rect.height - 40, Math.max(8, e.clientY - rect.top + 12))}px`;
      } else {
        tooltipEl.hidden = true;
      }
      scheduleRender();
    }
  });

  window.addEventListener('mouseup', () => {
    if (dragNode) {
      const clicked = !didDrag ? dragNode : null;
      dragNode.fx = null;
      dragNode.fy = null;
      dragNode = null;
      if (clicked) onOpenNode(clicked);
    }
    panning = false;
  });

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    // Proportional to the wheel delta, so trackpads (many small deltas) zoom smoothly
    // instead of jumping 12% per event.
    const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    const factor = Math.exp(-Math.max(-120, Math.min(120, delta)) * 0.0011);
    transform.k = Math.max(0.18, Math.min(4, transform.k * factor));
    scheduleRender();
  }, { passive: false });

  const load = async () => {
    const centerId = localEl.checked ? getActiveNoteId() : null;
    rawData = await fetchGraph(centerId, Number(depthEl.value || 1));
    transform = { x: 0, y: 0, k: rawData.nodes.length > 300 ? 0.55 : 1 };
    rebuildSimulation();
  };

  filterEl.addEventListener('input', rebuildSimulation);
  orphansEl.addEventListener('change', rebuildSimulation);
  localEl.addEventListener('change', load);
  depthEl.addEventListener('change', load);

  if (typeof ResizeObserver === 'function' && canvas.parentElement) {
    new ResizeObserver(() => {
      if (visible) scheduleRender();
    }).observe(canvas.parentElement);
  }

  return {
    show: async () => { visible = true; root.hidden = false; await load(); },
    hide: () => {
      visible = false;
      root.hidden = true;
      tooltipEl.hidden = true;
      stopLoop();
      if (drawFrame) cancelAnimationFrame(drawFrame);
      drawFrame = 0;
    },
    refresh: async () => { if (visible) await load(); },
    zoomBy: f => { transform.k = Math.max(0.18, Math.min(4, transform.k * f)); renderFrame(); },
    resetView: () => { transform = { x: 0, y: 0, k: 1 }; renderFrame(); },
  };
}
