import { accountKey } from '../account-storage.js';
import { getDailyDates } from './api.js';

export const TABS_KEY = accountKey('routine.notes.tabs');
export const ACTIVE_KEY = accountKey('routine.notes.activeId');
export const TEMPLATE_KEY = accountKey('routine.notes.dailyTemplate');
export const DEFAULT_TEMPLATE = '---\ntags: [daily]\n---\n# {{date}}\n\n## Focus\n- [ ] \n\n## Notes\n';

export function localToday() {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export function createDailyCalendarHook() {
  let dailyDates = new Set();

  const decorate = () => {
    const grid = document.querySelector('#mini-calendar-grid');
    if (!grid) return;
    grid.querySelectorAll('.gcal-mini-day[data-mini-date]').forEach(btn => {
      btn.classList.toggle('has-daily-note', dailyDates.has(btn.dataset.miniDate));
    });
  };

  const miniGrid = document.querySelector('#mini-calendar-grid');
  if (miniGrid) {
    new MutationObserver(decorate).observe(miniGrid, { childList: true });
  }

  return {
    refresh: async () => {
      try {
        const res = await getDailyDates();
        dailyDates = new Set(res.dates || []);
        decorate();
      } catch {}
    },
  };
}

export function showActionPrompt(root, { title, placeholder = '', value = '', confirmLabel = 'Save', isTextarea = false, onInput = null }) {
  return new Promise(resolve => {
    const modal = root.querySelector('#notes-action-modal');
    const inp = root.querySelector('#notes-modal-input');
    const area = root.querySelector('#notes-modal-textarea');
    const okBtn = root.querySelector('#notes-modal-confirm');
    const cancelBtn = root.querySelector('#notes-modal-cancel');
    root.querySelector('#notes-modal-title').textContent = title;
    inp.hidden = isTextarea;
    area.hidden = !isTextarea;
    if (isTextarea) area.value = value;
    else inp.value = value;
    inp.oninput = onInput && (() => onInput(inp));
    inp.placeholder = placeholder;
    okBtn.textContent = confirmLabel;
    modal.hidden = false;
    (isTextarea ? area : inp).focus();

    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish({ ok: false });
      } else if (!isTextarea && e.key === 'Enter') {
        e.preventDefault();
        finish({ ok: true, value: inp.value });
      }
    };
    const finish = result => {
      modal.hidden = true;
      modal.removeEventListener('keydown', onKeyDown);
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      resolve(result);
    };
    modal.addEventListener('keydown', onKeyDown);
    okBtn.onclick = () => finish({ ok: true, value: isTextarea ? area.value : inp.value });
    cancelBtn.onclick = () => finish({ ok: false });
  });
}

export function showFolderDeleteModal(root, folderName) {
  return new Promise(resolve => {
    const modal = root.querySelector('#notes-folder-delete-modal');
    root.querySelector('#notes-folder-delete-name').textContent = folderName || 'this folder';
    modal.hidden = false;
    const cancelBtn = root.querySelector('#folder-del-cancel');
    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    };
    const finish = choice => {
      modal.hidden = true;
      modal.removeEventListener('keydown', onKeyDown);
      resolve(choice);
    };
    modal.addEventListener('keydown', onKeyDown);
    root.querySelector('#folder-del-move').onclick = () => finish('move');
    root.querySelector('#folder-del-all').onclick = () => finish('delete');
    cancelBtn.onclick = () => finish(null);
    cancelBtn.focus();
  });
}
