import { bindQuickPreview, quickAdd } from './quickadd.js';

// The small box opened by the global hotkey (windows/tray.py).
const close = () => window.pywebview?.api?.close();
const form = document.querySelector('#quick-form');
const input = document.querySelector('#quick-input');
const preview = document.querySelector('#quick-preview');

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') close();
});
document.querySelector('#quick-open')?.addEventListener('click', () => window.pywebview?.api?.open_main());

// Clicking anywhere else puts the box away, unless something is typed in it.
window.addEventListener('blur', () => { if (!input?.value.trim()) close(); });

if (form) {
  bindQuickPreview(input, preview);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      const task = await quickAdd(input.value);
      new BroadcastChannel('routine-tasks').postMessage('changed');
      form.reset();
      preview.textContent = `Added “${task.content}” on ${task.date}${task.start_time ? ` at ${task.start_time}` : ''}`;
      setTimeout(() => { if (!input.value.trim()) close(); }, 900); // the next task may be half typed by now
    } catch (err) {
      preview.textContent = err.message;
      preview.classList.add('is-error');
      input.addEventListener('input', () => preview.classList.remove('is-error'), { once: true });
    }
  });
}
