# The note is the source of truth: its dated checkbox lines create, update and remove the tasks.
import re
from datetime import date, datetime, timezone

from .extensions import db
from .models import Task

# [ \t]*, not \s*: \s also eats newlines, which made each scan quadratic in blank lines.
LINE_RE = re.compile(r"^([ \t]*[-*+] \[)( |x|X)(\] )(.+)$", re.M)
DATE_RE = re.compile(r"(?:@|📅\s*)(\d{4}-\d{2}-\d{2})\b")
PRIORITY_RE = re.compile(r"(?:^|\s)!(high|medium|low)\b", re.I)
MAX_NOTE_TASKS = 200
FROM_NOTE_RE = re.compile(r"From note \[\[[^\]\n]*\]\]")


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
        source = f"From note [[{note.title}]]"
        task = existing.pop(content, None) or Task(user_id=note.user_id, note_id=note.id, content=content, description=source)
        if FROM_NOTE_RE.fullmatch(task.description or ""):  # follow a rename; keep a description someone wrote
            task.description = source
        ticked = done and not task.completed
        task.due_date, task.priority, task.completed = due, priority, done
        db.session.add(task)
        if ticked and task.recurrence:
            from .tasks import spawn_next  # tasks imports this module

            spawn_next(task)
    for task in existing.values():
        db.session.delete(task)


def _edit_line(note, content, edit):
    """Rewrite the note line behind a task with edit(mark, body); True when the note changed."""
    def swap(match):
        parsed = _parse_line(match.group(4))
        if swap.done or not parsed or parsed[0] != content:
            return match.group(0)
        swap.done = True
        mark, body = edit(match.group(2), match.group(4))
        return f"{match.group(1)}{mark}{match.group(3)}{body}"

    swap.done = False
    new_content = LINE_RE.sub(swap, note.content or "")
    if new_content == note.content:
        return False
    note.content = new_content
    note.updated_at = datetime.now(timezone.utc)
    if note.deleted_at is None:  # a note in the trash is indexed again when it is restored
        from .notes.links import sync_note_metadata  # notes imports this module

        sync_note_metadata(note)
    return True


def set_note_checkbox(note, content, done):
    """Tick or untick the note line for a task."""
    return _edit_line(note, content, lambda _mark, body: ("x" if done else " ", body))


def update_note_line(note, old_content, task):
    """Write a task's new title, date or priority back to its note line."""
    def edit(mark, body):
        parsed = _parse_line(body)
        title = " ".join(PRIORITY_RE.sub(" ", DATE_RE.sub(" ", task.content)).split())
        new_body = body if task.content == old_content else f"{title} @{parsed[1]}"
        new_body = DATE_RE.sub(f"@{task.due_date}", new_body, count=1)
        if task.content != old_content or task.priority != parsed[2]:
            new_body = PRIORITY_RE.sub("", new_body).rstrip()
            new_body += "" if task.priority == "Medium" else f" !{task.priority.lower()}"
        # Read it back the way the next note save will, so both sides agree on the title.
        reread = _parse_line(new_body)
        if not reread:
            return mark, body
        task.content, task.due_date, task.priority = reread
        return mark, new_body

    return _edit_line(note, old_content, edit)


def detach_note_line(note, content):
    """The task was deleted in the calendar: keep the line as a plain checkbox."""
    return _edit_line(note, content, lambda mark, body: (mark, " ".join(PRIORITY_RE.sub(" ", DATE_RE.sub(" ", body)).split())))
