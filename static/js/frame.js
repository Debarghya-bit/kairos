/**
 * Frame pacing helpers. Pointer, wheel and range-input events can arrive at
 * 120-1000 Hz; layout and paint only matter once per display refresh.
 */

/**
 * Wrap `fn` so calls are coalesced to at most one per animation frame, using the
 * arguments of the latest call. `flush()` runs a pending call now (use it on
 * pointerup so the final position is applied); `cancel()` drops it.
 */
export function rafThrottle(fn) {
  let frame = 0;
  let lastArgs = null;
  const run = () => {
    frame = 0;
    const args = lastArgs;
    lastArgs = null;
    if (args) fn(...args);
  };
  const throttled = (...args) => {
    lastArgs = args;
    if (!frame) frame = requestAnimationFrame(run);
  };
  throttled.flush = () => {
    if (!frame) return;
    cancelAnimationFrame(frame);
    run();
  };
  throttled.cancel = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    lastArgs = null;
  };
  return throttled;
}

/** Set an element's text only when it changed (avoids a style/layout pass per frame). */
export function setText(el, text) {
  if (el && el.textContent !== text) el.textContent = text;
}
