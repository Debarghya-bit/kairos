from datetime import timedelta

from sqlalchemy import func

from ..habits import streaks
from ..models import FocusDay, Habit, HabitLog, Note, Task
from ..tasks import last_day
from .models import Folder

# A note called "Weekly review" in a folder called "Templates" replaces this.
DEFAULT_TEMPLATE = """---
tags: [review]
---
# {{week}}

**Tasks done:** {{score}} · **Focus:** {{focus}}

## Completed
{{completed}}

## Slipped
{{slipped}}

## Habits
{{habits}}

## Reflection
- What went well?
- What got in the way?
- What matters most next week?
"""


def _bullets(lines, empty):
    return "\n".join(f"- {line}" for line in lines) or empty


def _template(user_id):
    own = (
        Note.query.join(Folder, Note.folder_id == Folder.id)
        .filter(Note.user_id == user_id, func.lower(Folder.name) == "templates", func.lower(Note.title) == "weekly review")
        .first()
    )
    return own.content if own else DEFAULT_TEMPLATE


def _habit_lines(user_id, start, last):
    """`last` is the last day of the week that has already begun."""
    lines = []
    for habit in Habit.query.filter_by(user_id=user_id).order_by(Habit.id):
        days = [log.day for log in HabitLog.query.filter_by(habit_id=habit.id)]
        done = sum(start <= day <= last for day in days)
        possible = (last - max(start, min([habit.created_at, *days]))).days + 1
        if possible < 1:  # started after this week
            continue
        current, _ = streaks([day for day in days if day <= last], last)
        streak = f", {current}-day streak" if current > 1 else ""
        lines.append(f"{habit.name}: {done} of {possible} days{streak}")
    return lines


def build_review(user_id, start, today):
    """Markdown for the week beginning on `start`. Tasks count in the week they were due, as in Analytics."""
    end = start + timedelta(days=6)
    tasks = Task.query.filter(Task.user_id == user_id, Task.kind == "task", Task.due_date.between(start, end)).order_by(Task.due_date, Task.id).all()
    done = [t for t in tasks if t.completed]
    # Plain bullets: a dated checkbox here would become a second copy of the task.
    line = "{0.content} ({0.due_date:%a} {0.due_date.day})".format
    minutes = sum(f.minutes for f in FocusDay.query.filter(FocusDay.user_id == user_id, FocusDay.day.between(start, end)))
    values = {
        "week": f"{start.day} {start:%B} – {end.day} {end:%B %Y}",
        "date": today.isoformat(),
        "score": f"{len(done)} of {len(tasks)}",
        "focus": f"{minutes // 60} h {minutes % 60} min",
        "completed": _bullets(map(line, done), "Nothing was marked done."),
        "slipped": _bullets((line(t) for t in tasks if not t.completed and last_day(t) < today), "Nothing slipped."),
        "habits": _bullets(_habit_lines(user_id, start, min(end, today)), "No habits tracked."),
    }
    content = _template(user_id)
    for key, value in values.items():
        content = content.replace("{{" + key + "}}", value)
    return content
