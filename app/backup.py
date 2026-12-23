import json
import os
import tempfile
import threading
import time
from datetime import date, datetime, timezone
from pathlib import Path

from flask import Blueprint, Response, current_app, jsonify, request
from flask_login import current_user, login_required
from sqlalchemy import text

from .db_crypto import _atomic_write_bytes, _dpapi_protect, _dpapi_unprotect, _pragma_key_sql, sqlcipher_dbapi
from .extensions import db, json_body, limiter
from .models import CycleDay, FocusDay, Habit, HabitLog, Note, Task, User
from .notes.links import MAX_NOTE_BYTES, build_title_lookup, refresh_incoming_targets, sync_note_metadata
from .notes.models import Folder, NoteLink, NoteTag

bp = Blueprint("backup", __name__, url_prefix="/api/backup")
VERSION = 1
MIN_PASSWORD = 8
MAX_BACKUP_BYTES = 250 * 1024 * 1024
AUTO_COPIES = 7
AUTO_RETRY_SECONDS = 15 * 60

_auto_lock = threading.Lock()
_auto_failures = {}  # user id -> (when, message) of the last automatic backup that failed


def _iso(value):
    return value.isoformat() if value else None


def collect(user_id):
    folders = Folder.query.filter_by(user_id=user_id).all()
    notes = Note.query.execution_options(with_trash=True).filter_by(user_id=user_id).all()
    habits = Habit.query.filter_by(user_id=user_id).all()
    logs = {}
    if habits:
        for log in HabitLog.query.filter(HabitLog.habit_id.in_([h.id for h in habits])):
            logs.setdefault(log.habit_id, []).append(log.day.isoformat())
    from .tasks import _serialize as task_json

    user = db.session.get(User, user_id)
    return {
        "version": VERSION,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "settings": {"cycle_len": user.cycle_len, "period_len": user.period_len,
                     "blocked_sites": user.blocked_sites.split()},
        "folders": [{"id": f.id, "name": f.name, "parent_id": f.parent_id} for f in folders],
        "notes": [
            {"id": n.id, "title": n.title, "content": n.content, "folder_id": n.folder_id, "pinned": bool(n.pinned),
             "created_at": _iso(n.created_at), "updated_at": _iso(n.updated_at), "deleted_at": _iso(n.deleted_at)}
            for n in notes
        ],
        "tasks": [task_json(t) for t in Task.query.filter_by(user_id=user_id)],
        "habits": [{"name": h.name, "created_at": _iso(h.created_at), "days": sorted(logs.get(h.id, []))} for h in habits],
        "cycle_days": [
            {"day": c.day.isoformat(), "flow": c.flow, "symptoms": json.loads(c.symptoms or "[]"), "mood": c.mood, "note": c.note}
            for c in CycleDay.query.filter_by(user_id=user_id)
        ],
        "focus_days": [{"day": f.day.isoformat(), "minutes": f.minutes} for f in FocusDay.query.filter_by(user_id=user_id)],
    }


def encrypt(payload, password):
    fd, path = tempfile.mkstemp(suffix=".kairos-backup")
    os.close(fd)
    os.unlink(path)  # sqlcipher must create the file itself
    try:
        conn = sqlcipher_dbapi.connect(path)
        try:
            conn.execute(_pragma_key_sql(password))
            conn.execute("CREATE TABLE backup (data TEXT NOT NULL)")
            conn.execute("INSERT INTO backup VALUES (?)", (json.dumps(payload, ensure_ascii=False),))
            conn.commit()
        finally:
            conn.close()
        with open(path, "rb") as fh:
            return fh.read()
    finally:
        if os.path.exists(path):
            os.unlink(path)


def decrypt(blob, password):
    fd, path = tempfile.mkstemp(suffix=".kairos-backup")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(blob)
        conn = sqlcipher_dbapi.connect(path)
        try:
            conn.execute(_pragma_key_sql(password))
            row = conn.execute("SELECT data FROM backup").fetchone()
        except sqlcipher_dbapi.DatabaseError as exc:
            raise ValueError("Wrong password, or this is not a Kairos backup.") from exc
        finally:
            conn.close()
        data = json.loads(row[0]) if row else None
    finally:
        os.unlink(path)
    if not isinstance(data, dict) or data.get("version") != VERSION:
        raise ValueError("This backup was made by a different version of Kairos.")
    return data


def _when(value):
    try:
        parsed = datetime.fromisoformat(str(value))
    except ValueError:
        return datetime.now(timezone.utc)
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _list(data, key):
    value = data.get(key) or []
    if not isinstance(value, list):
        raise ValueError(f"Backup field '{key}' is damaged.")
    return value


def restore(user, data):
    """Replace the user's data with the backup's. Validates everything before deleting anything."""
    from .blocker import clean_sites
    from .cycle import FLOWS, MOODS, SYMPTOMS
    from .tasks import _payload

    tasks = []
    for raw in _list(data, "tasks"):
        if not isinstance(raw, dict):
            raise ValueError("A task in the backup is damaged.")
        # Very old databases hold tasks without a date; one of them must not block the whole restore.
        fields, error = _payload({**raw, "date": raw.get("date") or "2000-01-01"})
        if error:
            raise ValueError(f"Task '{str(raw.get('content'))[:40]}': {error}")
        if not raw.get("date"):
            fields["due_date"] = None
        day = raw.get("repeat_day")
        fields["repeat_day"] = day if isinstance(day, int) and 1 <= day <= 31 else None
        tasks.append((fields, bool(raw.get("completed")), raw.get("note_id")))
    notes = []
    for raw in _list(data, "notes"):
        if not isinstance(raw, dict) or not isinstance(raw.get("content", ""), str):
            raise ValueError("A note in the backup is damaged.")
        if len((raw.get("content") or "").encode("utf-8")) > MAX_NOTE_BYTES:
            raise ValueError("A note in the backup is larger than 1 MB.")
        notes.append(raw)
    folders = [f for f in _list(data, "folders") if isinstance(f, dict) and str(f.get("name") or "").strip()]
    habits = [h for h in _list(data, "habits") if isinstance(h, dict) and str(h.get("name") or "").strip()]
    cycle_days = []
    for raw in _list(data, "cycle_days"):
        symptoms = raw.get("symptoms") if isinstance(raw, dict) else None
        if (not isinstance(raw, dict) or raw.get("flow", "") not in FLOWS or raw.get("mood", "") not in MOODS
                or not isinstance(symptoms, list) or any(s not in SYMPTOMS for s in symptoms)):
            raise ValueError("A cycle day in the backup is damaged.")
        cycle_days.append((date.fromisoformat(raw["day"]), raw))
    focus_days = {date.fromisoformat(raw["day"]): int(raw["minutes"]) for raw in _list(data, "focus_days")}

    uid = user.id
    note_ids = [n.id for n in Note.query.execution_options(with_trash=True).filter_by(user_id=uid)]
    Task.query.filter_by(user_id=uid).delete()
    NoteLink.query.filter_by(user_id=uid).delete()
    NoteTag.query.filter_by(user_id=uid).delete()
    db.session.execute(text("DELETE FROM note_fts WHERE user_id = :uid"), {"uid": uid})
    if note_ids:
        Note.query.filter(Note.id.in_(note_ids)).delete(synchronize_session=False)
    for folder in Folder.query.filter_by(user_id=uid).order_by(Folder.id.desc()):
        db.session.delete(folder)
    habit_ids = [h.id for h in Habit.query.filter_by(user_id=uid)]
    if habit_ids:
        HabitLog.query.filter(HabitLog.habit_id.in_(habit_ids)).delete(synchronize_session=False)
    Habit.query.filter_by(user_id=uid).delete()
    CycleDay.query.filter_by(user_id=uid).delete()
    FocusDay.query.filter_by(user_id=uid).delete()
    db.session.flush()

    folder_map, pending = {}, list(folders)
    while pending:
        ready = [f for f in pending if f.get("parent_id") is None or f.get("parent_id") in folder_map]
        if not ready:  # parent missing from the backup: put the rest at the top level
            ready, pending = pending, []
        for raw in ready:
            folder = Folder(name=str(raw["name"]).strip()[:100], parent_id=folder_map.get(raw.get("parent_id")), user_id=uid)
            db.session.add(folder)
            db.session.flush()
            folder_map[raw.get("id")] = folder.id
        pending = [f for f in pending if f not in ready]

    note_map, new_notes = {}, []
    for raw in notes:
        note = Note(
            title=str(raw.get("title") or "Untitled note").strip()[:100] or "Untitled note",
            content=raw.get("content") or "", folder_id=folder_map.get(raw.get("folder_id")),
            pinned=bool(raw.get("pinned")), created_at=_when(raw.get("created_at")),
            updated_at=_when(raw.get("updated_at")), user_id=uid, migrated_md=True,
            deleted_at=_when(raw["deleted_at"]) if raw.get("deleted_at") else None,
        )
        db.session.add(note)
        db.session.flush()
        note_map[raw.get("id")] = note.id
        if note.deleted_at is None:
            new_notes.append(note)

    for fields, completed, note_id in tasks:
        db.session.add(Task(**fields, completed=completed, note_id=note_map.get(note_id), user_id=uid))
    db.session.flush()

    lookup = build_title_lookup(uid)
    for note in new_notes:
        sync_note_metadata(note, lookup=lookup)
    refresh_incoming_targets(uid)

    for raw in habits:
        habit = Habit(user_id=uid, name=str(raw["name"]).strip()[:60], created_at=_parse_day(raw.get("created_at")) or date.today())
        db.session.add(habit)
        db.session.flush()
        for day in {_parse_day(d) for d in raw.get("days") or []} - {None}:
            db.session.add(HabitLog(habit_id=habit.id, day=day))

    for day, raw in cycle_days:
        db.session.add(CycleDay(user_id=uid, day=day, flow=raw.get("flow", ""), mood=raw.get("mood", ""),
                                symptoms=json.dumps(sorted(set(raw["symptoms"]))), note=str(raw.get("note") or "")[:500]))

    for day, minutes in focus_days.items():
        db.session.add(FocusDay(user_id=uid, day=day, minutes=minutes))

    settings = data.get("settings") or {}
    for key, low, high in (("cycle_len", 15, 90), ("period_len", 1, 15)):
        value = settings.get(key)
        setattr(user, key, value if isinstance(value, int) and low <= value <= high else None)
    if "blocked_sites" in settings:  # absent from backups made before the website blocker
        user.blocked_sites = "\n".join(clean_sites(settings["blocked_sites"]))
    return {"tasks": len(tasks), "notes": len(notes), "habits": len(habits)}


def _parse_day(value):
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        return None


def _password(value):
    if not isinstance(value, str) or len(value) < MIN_PASSWORD:
        raise ValueError(f"Use a backup password of at least {MIN_PASSWORD} characters.")
    return value


@bp.route("/export", methods=["POST"])
@login_required
@limiter.limit("10 per minute")
def export_backup():
    try:
        password = _password(json_body().get("password"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    blob = encrypt(collect(current_user.id), password)
    name = f"kairos-{current_user.username}-{date.today().isoformat()}.kairos-backup"
    return Response(blob, mimetype="application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


def _auto_files(user):
    """This account's automatic backups, oldest first."""
    return sorted(Path(current_app.config["BACKUP_DIR"]).glob(f"kairos-auto-{user.username}-{user.id}-????-??-??.kairos-backup"))


def auto_backup(user, now=False):
    """Save today's encrypted copy if it is due, and keep the newest AUTO_COPIES."""
    if not (user.auto_backup_on and user.auto_backup_key):
        return
    folder = Path(current_app.config["BACKUP_DIR"])
    target = folder / f"kairos-auto-{user.username}-{user.id}-{date.today().isoformat()}.kairos-backup"
    failed_at = _auto_failures.get(user.id, (None, ""))[0]
    if not now and (target.exists() or (failed_at is not None and time.monotonic() - failed_at < AUTO_RETRY_SECONDS)):
        return
    with _auto_lock:
        if target.exists() and not now:
            return
        try:
            password = _dpapi_unprotect(user.auto_backup_key).decode("utf-8")
            _atomic_write_bytes(target, encrypt(collect(user.id), password))
            for old in _auto_files(user)[:-AUTO_COPIES]:
                old.unlink()
            _auto_failures.pop(user.id, None)
        except RuntimeError:
            _auto_failures[user.id] = (time.monotonic(), "Windows can't unlock the saved backup password. Set it again.")
        except Exception as exc:  # a full disk must not break the page's heartbeat, which runs this
            current_app.logger.exception("Automatic backup failed")
            _auto_failures[user.id] = (time.monotonic(), f"The last automatic backup failed: {getattr(exc, 'strerror', None) or exc}.")


@bp.route("/auto", methods=["GET", "POST"])
@login_required
@limiter.limit("20 per minute", methods=["POST"])
def auto_settings():
    """Read the automatic backup settings, or change the password and/or the on/off switch."""
    user = current_user._get_current_object()
    if request.method == "POST":
        body = json_body()
        if "password" in body:
            if os.name != "nt":
                return jsonify({"error": "Automatic backups need Windows, which protects the saved password."}), 400
            try:
                user.auto_backup_key = _dpapi_protect(_password(body["password"]).encode("utf-8"))
            except ValueError as exc:
                return jsonify({"error": str(exc)}), 400
            user.auto_backup_on = True
        elif isinstance(body.get("on"), bool) and user.auto_backup_key:
            user.auto_backup_on = body["on"]
        else:
            return jsonify({"error": "Choose a backup password first."}), 400
        db.session.commit()
        auto_backup(user, now="password" in body)
    files = _auto_files(user)
    return jsonify({
        "on": bool(user.auto_backup_on),
        "has_password": user.auto_backup_key is not None,
        "folder": str(current_app.config["BACKUP_DIR"]),
        "copies": AUTO_COPIES,
        "latest": files[-1].name[-len("2026-01-01.kairos-backup"):][:10] if files else None,
        "error": _auto_failures.get(user.id, (None, ""))[1],
    })


@bp.route("/restore", methods=["POST"])
@login_required
@limiter.limit("10 per minute")
def restore_backup():
    upload = request.files.get("file")
    if not upload:
        return jsonify({"error": "Choose a backup file."}), 400
    blob = upload.read(MAX_BACKUP_BYTES + 1)
    if len(blob) > MAX_BACKUP_BYTES:
        return jsonify({"error": "That file is too large to be a Kairos backup."}), 400
    try:
        data = decrypt(blob, _password(request.form.get("password")))
        counts = restore(current_user._get_current_object(), data)
        db.session.commit()
    except (ValueError, KeyError, TypeError) as exc:
        db.session.rollback()
        return jsonify({"error": str(exc) if isinstance(exc, ValueError) else "The backup is damaged."}), 400
    except Exception:
        db.session.rollback()
        raise
    return jsonify(counts)
