/**
 * Plays the manim-rendered sprite sheets in static/anim/ (built by
 * tools/kairos_anim/build.py) over the real logo and wordmark.
 *
 * Every animation starts and ends on the resting drawing, so the player
 * hides the real element, steps through the frames on top of it, then shows
 * the real element again. The wordmark is an alpha mask painted in the
 * element's own text colour, so it follows the theme; the logo keeps its
 * brand colours.
 */
import { isMotionEnabled } from './prefs.js';

const ANIM_BASE = '/static/anim/';
let manifestPromise = null;
const sheetCache = new Map();
const playing = new WeakMap();
let measureCtx = null;

function loadManifest() {
  if (!manifestPromise) {
    manifestPromise = fetch(`${ANIM_BASE}manifest.json`, { credentials: 'same-origin' })
      .then(res => (res.ok ? res.json() : {}))
      .catch(() => ({}));
  }
  return manifestPromise;
}

function loadSheet(entry) {
  const url = ANIM_BASE + entry.file;
  if (!sheetCache.has(url)) {
    const img = new Image();
    img.src = url;
    sheetCache.set(url, img.decode().then(() => url).catch(() => null));
  }
  return sheetCache.get(url);
}

/** The ink box of a text element's glyphs, in viewport pixels. */
function textInkBox(el) {
  const text = el.textContent.trim();
  if (!text) return null;
  const cs = getComputedStyle(el);
  measureCtx ||= document.createElement('canvas').getContext('2d');
  measureCtx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  measureCtx.letterSpacing = cs.letterSpacing === 'normal' ? '0px' : cs.letterSpacing;
  const m = measureCtx.measureText(text);
  // A zero-size inline-block sits on the baseline at the start of the text.
  const probe = document.createElement('span');
  probe.style.display = 'inline-block';
  probe.style.width = '0';
  probe.style.height = '0';
  probe.style.verticalAlign = 'baseline';
  el.prepend(probe);
  const at = probe.getBoundingClientRect();
  probe.remove();
  return {
    left: at.left - m.actualBoundingBoxLeft,
    top: at.bottom - m.actualBoundingBoxAscent,
    width: m.actualBoundingBoxLeft + m.actualBoundingBoxRight,
    height: m.actualBoundingBoxAscent + m.actualBoundingBoxDescent,
  };
}

function isShown(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return r.width > 2 && r.height > 2 && getComputedStyle(el).visibility !== 'hidden';
}

/**
 * Play sprite sheet `key` over `target`, drawing it inside `host`.
 * `text: true` aligns the sprite to the target's glyphs instead of its box.
 * Resolves when the animation has finished (or was skipped).
 */
export async function playSprite(key, target, host, { text = false } = {}) {
  if (!target || !host || document.hidden) return;
  let running = playing.get(target);
  if (running) return running;
  running = (async () => {
    const entry = (await loadManifest())[key];
    if (!entry) return;
    const url = await loadSheet(entry);
    if (!url) return;
    const box = text ? textInkBox(target) : target.getBoundingClientRect();
    if (!box || box.width < 1) return;

    host.classList.add('kx-host');
    let sprite = host.querySelector(`:scope > .kx-sprite[data-key="${key}"]`);
    if (!sprite) {
      sprite = document.createElement('span');
      sprite.className = `kx-sprite ${entry.kind === 'mask' ? 'is-mask' : 'is-image'}`;
      sprite.dataset.key = key;
      sprite.setAttribute('aria-hidden', 'true');
      host.append(sprite);
    }

    const [bx, by, bw] = entry.box;
    const scale = box.width / bw;
    const hostRect = host.getBoundingClientRect();
    const sheetW = entry.cols * entry.fw * scale;
    const sheetH = entry.rows * entry.fh * scale;
    sprite.style.left = `${box.left - hostRect.left - bx * scale}px`;
    sprite.style.top = `${box.top - hostRect.top - by * scale}px`;
    sprite.style.width = `${entry.fw * scale}px`;
    sprite.style.height = `${entry.fh * scale}px`;
    sprite.style.color = getComputedStyle(target).color;
    const isMask = entry.kind === 'mask';
    const setImage = value => {
      if (isMask) {
        sprite.style.webkitMaskImage = value;
        sprite.style.maskImage = value;
      } else {
        sprite.style.backgroundImage = value;
      }
    };
    const setSize = value => {
      if (isMask) {
        sprite.style.webkitMaskSize = value;
        sprite.style.maskSize = value;
      } else {
        sprite.style.backgroundSize = value;
      }
    };
    const setPos = value => {
      if (isMask) {
        sprite.style.webkitMaskPosition = value;
        sprite.style.maskPosition = value;
      } else {
        sprite.style.backgroundPosition = value;
      }
    };
    setImage(`url("${url}")`);
    setSize(`${sheetW}px ${sheetH}px`);

    const showFrame = i => {
      const col = i % entry.cols;
      const row = Math.floor(i / entry.cols);
      setPos(`${-col * entry.fw * scale}px ${-row * entry.fh * scale}px`);
    };
    showFrame(0);
    sprite.classList.add('is-playing');
    target.classList.add('kx-hidden');

    await new Promise(resolve => {
      const start = performance.now();
      const durationMs = (entry.frames / entry.fps) * 1000;
      let done = false;
      const finish = () => {
        done = true;
        resolve();
      };
      // Frames come from requestAnimationFrame, which stops in a hidden
      // window; the timer makes sure the real element always comes back.
      setTimeout(finish, durationMs + 400);
      const step = now => {
        if (done) return;
        const frame = Math.floor(((now - start) / 1000) * entry.fps);
        if (frame >= entry.frames) {
          finish();
          return;
        }
        showFrame(frame);
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });

    target.classList.remove('kx-hidden');
    sprite.classList.remove('is-playing');
  })().finally(() => playing.delete(target));
  playing.set(target, running);
  return running;
}

/** Warm the cache for these sheets so the first hover starts instantly. */
export async function preloadSprites(keys) {
  const manifest = await loadManifest();
  keys.forEach(key => manifest[key] && loadSheet(manifest[key]));
}

function playWordmark(link, logoKey, nameKey) {
  const mark = link.querySelector('.kairos-mark');
  const name = link.querySelector('.wordmark-text');
  return Promise.all([
    isShown(mark) && playSprite(logoKey, mark, link),
    isShown(name) && playSprite(nameKey, name, link, { text: true }),
  ]);
}

/** Sidebar: the logo and wordmark animate when the pointer moves onto them. */
export function initSidebarAnimations(root = document) {
  const hosts = [...root.querySelectorAll('[data-anim-logo]')];
  if (!hosts.length) return;
  const keys = hosts.flatMap(h => [h.dataset.animLogo, h.dataset.animName]).filter(Boolean);
  const warm = () => preloadSprites(keys);
  if ('requestIdleCallback' in window) requestIdleCallback(warm, { timeout: 3000 });
  else setTimeout(warm, 1200);

  hosts.forEach(host => {
    host.addEventListener('pointerenter', event => {
      if (event.pointerType !== 'touch' && isMotionEnabled()) {
        playWordmark(host, host.dataset.animLogo, host.dataset.animName);
      }
    });
  });
}

/**
 * Sidebar options lift onto a pane of glass on hover (static/css/kairos-anim.css).
 * This keeps the glass's specular highlight under the pointer, like the hover
 * light on Apple's visionOS controls.
 */
export function initSidebarGlass(root = document) {
  root.querySelectorAll('.nav-item, .tool-launch').forEach(item => {
    item.addEventListener('pointermove', event => {
      const rect = item.getBoundingClientRect();
      item.style.setProperty('--glass-x', `${event.clientX - rect.left}px`);
      item.style.setProperty('--glass-y', `${event.clientY - rect.top}px`);
    });
  });
}

/** Login: the logo and name play their intro once, then animate on hover. */
export async function initLoginAnimation(link) {
  if (!link) return;
  const reveal = () => link.classList.remove('kx-intro');
  if (!isMotionEnabled()) {
    reveal();
    return;
  }
  const mark = link.querySelector('.kairos-mark');
  const name = link.querySelector('.wordmark-text');
  // Stay hidden while the sheets load; playSprite shows each element again
  // when its animation ends, and the finally below covers a failed load.
  mark.classList.add('kx-hidden');
  name.classList.add('kx-hidden');
  reveal();
  try {
    await document.fonts.ready;
    await Promise.all([
      playSprite('logo-intro', mark, link),
      playSprite('name-kairos-intro', name, link, { text: true }),
    ]);
  } finally {
    mark.classList.remove('kx-hidden');
    name.classList.remove('kx-hidden');
  }
  preloadSprites([link.dataset.animLogo, link.dataset.animName]);
  link.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'touch' && isMotionEnabled()) {
      playWordmark(link, link.dataset.animLogo, link.dataset.animName);
    }
  });
}
