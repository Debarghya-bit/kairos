# The note is the source of truth: its dated checkbox lines create, update and remove the tasks.
import re
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from difflib import SequenceMatcher

from .extensions import db
from .models import Task

# [ \t]*, not \s*: \s also eats newlines, which made each scan quadratic in blank lines.
LINE_RE = re.compile(r"^([ \t]*[-*+] \[)( |x|X)(\] )(.+)$", re.M)
DATE_RE = re.compile(r"(?:@|📅\s*)(\d{4}-\d{2}-\d{2})\b")
PRIORITY_RE = re.compile(r"(?:^|\s)!(high|medium|low)\b", re.I)
MAX_NOTE_TASKS = 2000
FROM_NOTE_RE = re.compile(r"From note \[\[[^\]\n]*\]\]")
DATE_TOKEN_RE = re.compile(r"(?:@|📅\s*)([\w-]*)")
DATE_WORDS = ("today", "tomorrow", "tmr")  # the editor turns these into a date


def _title(body):
    return " ".join(PRIORITY_RE.sub(" ", DATE_RE.sub(" ", body)).split())[:200].rstrip()


def _due(body):
    found = DATE_RE.search(body)
    try:
        return date.fromisoformat(found.group(1)) if found else None
    except ValueError:
        return None


def _parse_line(body):
    """(content, due, priority) for a checkbox body, or None when it has no date or no title."""
    due, content = _due(body), _title(body)
    if not due or not content:
        return None
    prio = PRIORITY_RE.search(body)
    return content, due, prio.group(1).capitalize() if prio else "Medium"


def _match(lines, tasks):
    """Pair each (content, due, priority, done) line with the task it stands for, or None. Second result: tasks left over.

    An edited line has to find its old task again, because the task also holds its time, reminders,
    subtasks and repeat, which the note does not show.
    """
    lines, tasks, pairs = list(lines), list(tasks), []

    def pair(line, task):
        lines.remove(line)
        tasks.remove(task)
        pairs.append((line, task))

    for key in (  # two lines can have the same title and day: keep each one's priority and tick
        lambda content, due, priority, done: (content, due, priority, done),
        lambda content, due, priority, done: (content, due, done),
        lambda content, due, priority, done: (content, due),
        lambda content, due, priority, done: content,  # the date was edited
    ):
        same = defaultdict(list)
        for t in reversed(tasks):
            same[key(t.content, t.due_date, t.priority, t.completed)].append(t)
        for line in lines[:]:
            if same[key(*line)]:
                pair(line, same[key(*line)].pop())

    # The title was edited: take the most alike. shortcut: not for a big rewrite, where comparing all with all is slow.
    if len(lines) * len(tasks) <= 400:
        alike = [(SequenceMatcher(None, line[0].lower(), t.content.lower()).ratio(), i, j)
                 for i, line in enumerate(lines) for j, t in enumerate(tasks)]
        old_lines, old_tasks = lines[:], tasks[:]
        for ratio, i, j in sorted(alike, reverse=True):
            if ratio > 0.6 and old_lines[i] in lines and old_tasks[j] in tasks:
                pair(old_lines[i], old_tasks[j])
    # A whole new title: clear only when one line and one task are left on that day.
    line_days, task_days = Counter(line[1] for line in lines), Counter(t.due_date for t in tasks)
    for line in lines[:]:
        if line_days[line[1]] == task_days[line[1]] == 1:
            pair(line, next(t for t in tasks if t.due_date == line[1]))
    return pairs + [(line, None) for line in lines], tasks


def _half_typed(body, task):
    """Whether this line is the task's own while its date or its title is being retyped. Autosave does not wait for that."""
    if _due(body):
        return not _title(body) and _due(body) == task.due_date
    return any(
        (re.fullmatch(r"[\d-]*", m[1]) or any(word.startswith(m[1].lower()) for word in DATE_WORDS))  # like @2026-1 or @tom
        and _title(body[:m.start()] + body[m.end():]) == task.content
        for m in DATE_TOKEN_RE.finditer(body)
    )


def sync_note_tasks(note):
    lines, unfinished = [], []
    for match in LINE_RE.finditer(note.content or ""):
        parsed = _parse_line(match.group(4))
        if not parsed:
            if DATE_TOKEN_RE.search(match.group(4)):
                unfinished.append(match.group(4))
        elif len(lines) < MAX_NOTE_TASKS:
            lines.append((*parsed, match.group(2) != " "))
    pairs, gone = _match(lines, Task.query.filter_by(user_id=note.user_id, note_id=note.id).order_by(Task.id))
    for (content, due, priority, done), task in pairs:
        source = f"From note [[{note.title}]]"
        task = task or Task(user_id=note.user_id, note_id=note.id, description=source)
        if FROM_NOTE_RE.fullmatch(task.description or ""):  # follow a rename; keep a description someone wrote
            task.description = source
        ticked = done and not task.completed
        if task.due_date != due:
            task.repeat_day = None
        task.content, task.due_date, task.priority, task.completed = content, due, priority, done
        db.session.add(task)
        if ticked and task.recurrence:
            from .tasks import spawn_next  # tasks imports this module

            spawn_next(task)
    for task in gone:
        line = next((body for body in unfinished if _half_typed(body, task)), None)
        if line is None:
            db.session.delete(task)
        else:
            unfinished.remove(line)


def _edit_line(note, content, due, priority, done, edit):
    """Rewrite the note line behind a task with edit(mark, body); True when the note changed."""
    text = note.content or ""
    same = [m for m in LINE_RE.finditer(text) if (_parse_line(m.group(4)) or ())[:2] == (content, due)]
    if not same:
        return False
    # Two lines can have the same title and day: take the one with the task's tick, then with its priority.
    line = max(same, key=lambda m: ((m.group(2) != " ") == done, _parse_line(m.group(4))[2] == priority))
    mark, body = edit(line.group(2), line.group(4))
    new_content = f"{text[:line.start()]}{line.group(1)}{mark}{line.group(3)}{body}{text[line.end():]}"
    if new_content == text:
        return False
    note.content = new_content
    note.updated_at = datetime.now(timezone.utc)
    if note.deleted_at is None:  # a note in the trash is indexed again when it is restored
        from .notes.links import sync_note_metadata  # notes imports this module

        sync_note_metadata(note)
    return True


def set_note_checkbox(note, task):
    """Tick or untick the note line for a task that was just ticked or unticked."""
    done = task.completed
    return _edit_line(note, task.content, task.due_date, task.priority, not done, lambda _mark, body: ("x" if done else " ", body))


def update_note_line(note, old_content, old_due, old_priority, task):
    """Write a task's new title, date or priority back to its note line."""
    def edit(mark, body):
        parsed = _parse_line(body)
        new_body = body if task.content == old_content else f"{_title(task.content)} @{parsed[1]}"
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

    return _edit_line(note, old_content, old_due, old_priority, task.completed, edit)


def detach_note_line(note, content, due, priority, done):
    """The task was deleted in the calendar: keep the line as a plain checkbox."""
    return _edit_line(note, content, due, priority, done,
                      lambda mark, body: (mark, " ".join(PRIORITY_RE.sub(" ", DATE_RE.sub(" ", body)).split())))
