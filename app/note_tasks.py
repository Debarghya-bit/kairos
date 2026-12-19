"""Checkbox lines in notes that carry a date become calendar tasks.

    - [ ] Call the dentist @2026-12-20 !high

The note is the source of truth: saving it adds, updates and removes its tasks.
Ticking such a task in the calendar ticks the box in the note.
"""

import re
from datetime import date, datetime, timezone

from .extensions import db
from .models import Task

# [ \t]*, not \s*: \s also eats newlines, which made each scan quadratic in blank lines.
LINE_RE = re.compile(r"^([ \t]*[-*+] \[)( |x|X)(\] )(.+)$", re.M)
DATE_RE = re.compile(r"(?:@|📅\s*)(\d{4}-\d{2}-\d{2})\b")
PRIORITY_RE = re.compile(r"(?:^|\s)!(high|medium|low)\b", re.I)
MAX_NOTE_TASKS = 200


def _parse_line(body):
    """(content, due, priority) for a checkbox body, or None when it has no date."""
    found = DATE_RE.search(body)
    if not found:
        return None
    try:
        due = date.fromisoformat(found.group(1))
    except ValueError:
        return None
    prio = PRIORITY_RE.search(body)
    content = PRIORITY_RE.sub(" ", DATE_RE.sub(" ", body))
    content = re.sub(r"\s+", " ", content).strip()[:200]
    if not content:
        return None
    return content, due, prio.group(1).capitalize() if prio else "Medium"


def sync_note_tasks(note):
    wanted = {}
    for match in LINE_RE.finditer(note.content or ""):
        parsed = _parse_line(match.group(4))
        if parsed and parsed[0] not in wanted and len(wanted) < MAX_NOTE_TASKS:
            wanted[parsed[0]] = (parsed[1], parsed[2], match.group(2) != " ")
    existing = {t.content: t for t in Task.query.filter_by(user_id=note.user_id, note_id=note.id)}
    for content, (due, priority, done) in wanted.items():
        task = existing.pop(content, None) or Task(
            user_id=note.user_id, note_id=note.id, content=content, description=f"From note [[{note.title}]]",
        )
        task.due_date, task.priority, task.completed = due, priority, done
        db.session.add(task)
    for task in existing.values():
        db.session.delete(task)


def set_note_checkbox(note, content, done):
    """Tick or untick the note line for a task; returns True when the note changed."""
    def flip(match):
        parsed = _parse_line(match.group(4))
        if not flip.done_once and parsed and parsed[0] == content:
            flip.done_once = True
            return f"{match.group(1)}{'x' if done else ' '}{match.group(3)}{match.group(4)}"
        return match.group(0)

    flip.done_once = False
    new_content = LINE_RE.sub(flip, note.content or "")
    if new_content == note.content:
        return False
    from .notes.links import sync_note_metadata  # notes imports this module

    note.content = new_content
    note.updated_at = datetime.now(timezone.utc)
    sync_note_metadata(note)
    return True
