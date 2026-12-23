import { rafThrottle } from './frame.js';
import {
  colorTokenClass, formatRangeTime, HOUR_HEIGHT, minutesToTime, SNAP_MINS, snapMinutes, timeToMinutes,
} from './task-format.js';
import { escapeHtml } from './text.js';

/**
 * Dragging in the calendar: move a task, change how long it takes, or draw a new one in an empty slot.
 * Returns a function that says whether a drag is ending right now, so its click is not a click.
 */
export function initTaskDrag({ shell, grid, getTask, changeTask, selectDate, openDialog, redraw }) {
  let activeDrag = null;

  const clearDropTargets = () => {
    grid.querySelectorAll('.is-drop-target').forEach(el => el.classList.remove('is-drop-target'));
    grid.querySelectorAll('.gcal-drag-preview, .gcal-create-preview').forEach(el => el.remove());
  };

  shell.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    if (event.target.closest('[data-quick-add], [data-more-date], [data-select-date], [data-edit-task], [data-delete-task]')) return;
    // The day list's title is a toggle button; let it start a drag but keep chip checkboxes clickable.
    if (event.target.closest('[data-toggle-task]') && !event.target.closest('.task-item')) return;

    // 1. Resize timed event bottom edge
    const resizeHandle = event.target.closest('[data-resize-task]');
    if (resizeHandle) {
      const taskId = Number(resizeHandle.dataset.resizeTask);
      const task = getTask(taskId);
      const evEl = resizeHandle.closest('.gcal-event');
      const dayCol = resizeHandle.closest('.gcal-day-col');
      if (!task || !evEl || !dayCol) return;
      event.preventDefault();
      const startMin = Number(evEl.dataset.startMin);
      let currentEnd = Number(evEl.dataset.endMin);
      evEl.classList.add('is-resizing');

      const timeEl = evEl.querySelector('.gcal-event-time');
      const onMove = rafThrottle(moveEv => {
        const rect = dayCol.getBoundingClientRect();
        const mins = snapMinutes(((moveEv.clientY - rect.top) / HOUR_HEIGHT) * 60);
        const nextEnd = Math.max(startMin + SNAP_MINS, Math.min(24 * 60 - 1, mins));
        if (nextEnd === currentEnd && evEl.style.height) return;
        currentEnd = nextEnd;
        evEl.style.height = `${Math.max(22, ((currentEnd - startMin) / 60) * HOUR_HEIGHT - 1)}px`;
        if (timeEl) timeEl.textContent = formatRangeTime(minutesToTime(startMin), minutesToTime(currentEnd));
      });

      const cleanupResize = () => {
        onMove.flush();
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        evEl.classList.remove('is-resizing');
      };

      const onCancel = () => {
        cleanupResize();
        redraw();
      };

      const onUp = async () => {
        cleanupResize();
        const newEndStr = minutesToTime(currentEnd);
        if (newEndStr !== task.end_time) {
          await changeTask(task.id, { end_time: newEndStr, all_day: false });
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      return;
    }

    // 2. Drag timed event OR chip (month / all-day)
    const itemEl = event.target.closest('.gcal-event[data-task-id], .gcal-chip[data-task-id], .task-item[data-task-id]');
    if (itemEl) {
      const taskId = Number(itemEl.dataset.taskId);
      const task = getTask(taskId);
      if (!task) return;

      const startX = event.clientX;
      const startY = event.clientY;
      const rect = itemEl.getBoundingClientRect();
      const offsetY = startY - rect.top;
      const isTimed = itemEl.classList.contains('gcal-event');
      const duration = task.end_time ? timeToMinutes(task.end_time) - timeToMinutes(task.start_time) : 60;

      let ghost = null;
      let dropResult = null;
      let preview = null;
      let dropTarget = null;
      let lastPoint = null;
      let scrollFrame = 0;
      const state = { moved: false };
      activeDrag = state;
      const scroller = grid.querySelector('.gcal-time-scroll');

      const setDropTarget = el => {
        if (dropTarget === el) return;
        dropTarget?.classList.remove('is-drop-target');
        dropTarget = el;
        dropTarget?.classList.add('is-drop-target');
      };

      const hidePreview = () => {
        preview?.remove();
      };

      const updateDrop = (clientX, clientY) => {
        dropResult = null;
        const hits = document.elementsFromPoint(clientX, clientY);
        const dayCol = hits.find(el => el.classList?.contains('gcal-day-col'));
        const allDayCell = hits.find(el => el.classList?.contains('gcal-allday-cell'));
        const monthCell = hits.find(el => el.classList?.contains('gcal-month-cell'));

        if (dayCol) {
          setDropTarget(null);
          const cRect = dayCol.getBoundingClientRect();
          const relY = clientY - cRect.top - (isTimed ? offsetY : 12);
          let newStart = snapMinutes((relY / HOUR_HEIGHT) * 60);
          newStart = Math.max(0, Math.min(24 * 60 - duration, newStart));
          const newEnd = Math.min(24 * 60 - 1, newStart + duration);
          if (!preview) {
            preview = document.createElement('div');
            preview.className = `gcal-drag-preview ${colorTokenClass(task)}`;
          }
          if (preview.parentElement !== dayCol) dayCol.appendChild(preview);
          const label = `${newStart}-${newEnd}`;
          if (preview.dataset.range !== label) {
            preview.dataset.range = label;
            preview.style.top = `${(newStart / 60) * HOUR_HEIGHT}px`;
            preview.style.height = `${Math.max(22, ((newEnd - newStart) / 60) * HOUR_HEIGHT - 1)}px`;
            preview.innerHTML = `<strong>${escapeHtml(task.content)}</strong><span>${formatRangeTime(
              minutesToTime(newStart),
              minutesToTime(newEnd)
            )}</span>`;
          }
          dropResult = {
            date: dayCol.dataset.date,
            all_day: false,
            start_time: minutesToTime(newStart),
            end_time: minutesToTime(newEnd),
          };
        } else if (allDayCell) {
          hidePreview();
          setDropTarget(allDayCell);
          dropResult = {
            date: allDayCell.dataset.date,
            all_day: true,
            start_time: null,
            end_time: null,
          };
        } else if (monthCell) {
          hidePreview();
          setDropTarget(monthCell);
          dropResult = { date: monthCell.dataset.date };
        } else {
          hidePreview();
          setDropTarget(null);
        }
      };

      // Keep scrolling the time grid while the pointer rests near its top/bottom edge.
      const autoScroll = () => {
        scrollFrame = 0;
        if (!state.moved || !lastPoint || !scroller?.isConnected) return;
        const sRect = scroller.getBoundingClientRect();
        const edge = 48;
        let delta = 0;
        if (lastPoint.y < sRect.top + edge) delta = -Math.ceil((sRect.top + edge - lastPoint.y) / 4);
        else if (lastPoint.y > sRect.bottom - edge) delta = Math.ceil((lastPoint.y - (sRect.bottom - edge)) / 4);
        if (!delta) return;
        const before = scroller.scrollTop;
        scroller.scrollTop += Math.max(-18, Math.min(18, delta));
        if (scroller.scrollTop !== before) {
          updateDrop(lastPoint.x, lastPoint.y);
          scrollFrame = requestAnimationFrame(autoScroll);
        }
      };

      const onMove = rafThrottle(moveEv => {
        const dx = moveEv.clientX - startX;
        const dy = moveEv.clientY - startY;
        if (!state.moved && Math.hypot(dx, dy) < 5) return;

        if (!state.moved) {
          state.moved = true;
          itemEl.classList.add('is-dragging');
          ghost = document.createElement('div');
          ghost.className = `gcal-drag-ghost ${colorTokenClass(task)}`;
          ghost.textContent = task.content;
          ghost.style.width = `${Math.min(220, Math.max(120, rect.width))}px`;
          ghost.style.left = '0px';
          ghost.style.top = '0px';
          ghost.style.willChange = 'transform';
          document.body.appendChild(ghost);
        }

        // Compositor-only move: no layout for the ghost on each frame.
        ghost.style.transform = `translate3d(${moveEv.clientX + 10}px, ${moveEv.clientY + 10}px, 0)`;
        lastPoint = { x: moveEv.clientX, y: moveEv.clientY };
        updateDrop(moveEv.clientX, moveEv.clientY);
        if (!scrollFrame) scrollFrame = requestAnimationFrame(autoScroll);
      });

      const cleanupDrag = () => {
        onMove.flush();
        if (scrollFrame) cancelAnimationFrame(scrollFrame);
        scrollFrame = 0;
        setDropTarget(null);
        hidePreview();
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        itemEl.classList.remove('is-dragging');
        ghost?.remove();
        clearDropTargets();
      };

      const onCancel = () => {
        cleanupDrag();
        activeDrag = null;
      };

      const onUp = async () => {
        cleanupDrag();

        if (!state.moved) {
          activeDrag = null;
          // A plain click on the day list ticks the task (its own click handler); chips open the editor.
          if (!itemEl.classList.contains('task-item')) openDialog({ task });
          return;
        }

        setTimeout(() => {
          activeDrag = null;
        }, 0);

        if (dropResult) {
          const changed =
            dropResult.date !== task.date ||
            (dropResult.all_day !== undefined && dropResult.all_day !== task.all_day) ||
            (dropResult.start_time !== undefined && dropResult.start_time !== task.start_time) ||
            (dropResult.end_time !== undefined && dropResult.end_time !== task.end_time);

          if (changed) {
            selectDate(dropResult.date);
            await changeTask(task.id, dropResult);
          }
        }
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      return;
    }

    // 3. Click or drag on empty time grid slot to create timed event
    const dayCol = event.target.closest('.gcal-day-col[data-date]');
    if (dayCol) {
      const colRect = dayCol.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const anchorMin = Math.max(0, Math.min(23 * 60 + 45, snapMinutes(((startY - colRect.top) / HOUR_HEIGHT) * 60)));
      let currentMin = anchorMin + 30;
      let dragged = false;
      let preview = null;

      const updatePreview = (sMin, eMin) => {
        if (!preview) {
          preview = document.createElement('div');
          preview.className = 'gcal-create-preview';
          dayCol.appendChild(preview);
        }
        preview.style.top = `${(sMin / 60) * HOUR_HEIGHT}px`;
        preview.style.height = `${Math.max(22, ((eMin - sMin) / 60) * HOUR_HEIGHT)}px`;
        preview.textContent = formatRangeTime(minutesToTime(sMin), minutesToTime(eMin));
      };

      const onMove = rafThrottle(moveEv => {
        if (!dragged && Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY) < 6) return;
        dragged = true;
        const r = dayCol.getBoundingClientRect();
        currentMin = Math.max(0, Math.min(24 * 60 - 1, snapMinutes(((moveEv.clientY - r.top) / HOUR_HEIGHT) * 60)));
        const sMin = Math.min(anchorMin, currentMin);
        const eMin = Math.max(sMin + SNAP_MINS, Math.max(anchorMin, currentMin));
        updatePreview(sMin, eMin);
      });

      const cleanupCreate = () => {
        onMove.flush();
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', cleanupCreate);
        preview?.remove();
      };

      const onUp = () => {
        cleanupCreate();

        let sMin;
        let eMin;
        if (!dragged) {
          sMin = snapMinutes(anchorMin, 30);
          sMin = Math.min(sMin, 23 * 60);
          eMin = Math.min(23 * 60 + 59, sMin + 60);
        } else {
          sMin = Math.min(anchorMin, currentMin);
          eMin = Math.min(23 * 60 + 59, Math.max(sMin + SNAP_MINS, Math.max(anchorMin, currentMin)));
        }
        selectDate(dayCol.dataset.date);
        openDialog({
          date: dayCol.dataset.date,
          all_day: false,
          start_time: minutesToTime(sMin),
          end_time: minutesToTime(eMin),
        });
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', cleanupCreate);
    }
  });

  return () => Boolean(activeDrag?.moved);
}
