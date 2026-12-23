from datetime import datetime, timezone

from flask import Blueprint, jsonify, make_response, request
from flask_login import current_user, login_required

from ..extensions import db, json_body
from ..models import Note, Project
from .backlinks import get_backlinks_data, link_unlinked_mention, linked_tasks, related_notes
from .extra_routes import register_extra_routes
from .folders import register_folder_routes
from .links import (
    MAX_NOTE_BYTES,
    TITLE_MARKS,
    refresh_incoming_targets,
    rewrite_links_for_rename,
    sync_note_metadata,
    unique_title,
)
from .models import Folder, NoteTag, note_aliases_list
from .parser import MAX_TITLE, parse_frontmatter
from .search import search_notes
from .trash import move_to_trash, register_trash_routes

bp = Blueprint("notes", __name__, url_prefix="/api")
register_folder_routes(bp)


def _owned_note(note_id):
    return Note.query.filter_by(id=note_id, user_id=current_user.id).first()


def _iso(dt):
    if not dt:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def _norm_ts(val):
    if not val:
        return ""
    s = str(val).strip().strip('"')
    return s[:-1] + "+00:00" if s.endswith("Z") else s


def _text(value):
    """Request text field: JSON null means empty (never the string "None")."""
    return "" if value is None else str(value)


def _clean_title(value):
    return _text(value).strip()[:MAX_TITLE].strip() or "Untitled note"


def _title_error(title):
    if TITLE_MARKS.search(title):
        return jsonify({"error": "A note title can't contain # | [ or ], because links use them."}), 400
    return None


def _project_error(value):
    """None when `value` is one of the user's projects, or no project."""
    if value is None or (type(value) is int and Project.query.filter_by(id=value, user_id=current_user.id).first()):
        return None
    return jsonify({"error": "Project not found."}), 404


def _serialize_summary(note, tags=None, snippet=None):
    return {
        "id": note.id,
        "title": note.title,
        "folder_id": note.folder_id,
        "project_id": note.project_id,
        "pinned": bool(note.pinned),
        "created_at": _iso(note.created_at),
        "updated_at": _iso(note.updated_at),
        "aliases": note_aliases_list(note),
        "tags": tags if tags is not None else [t.name for t in NoteTag.query.filter_by(note_id=note.id).all()],
        "snippet": snippet or [],
    }


def _serialize_detail(note):
    props, _ = parse_frontmatter(note.content or "")
    data = _serialize_summary(note)
    data["content"] = note.content or ""
    data["properties"] = props
    return data


register_extra_routes(bp, _serialize_summary, _serialize_detail, _owned_note)
register_trash_routes(bp, _serialize_detail)


@bp.route("/notes", methods=["GET", "POST"])
@login_required
def notes_collection():
    if request.method == "GET":
        q = (request.args.get("q") or "").strip()
        folder = request.args.get("folder")
        tag = (request.args.get("tag") or "").strip()
        sort = (request.args.get("sort") or ("relevance" if q else "modified")).strip().lower()
        if sort == "relevance":
            sort = ""
        results = search_notes(current_user.id, raw_q=q, folder_id=folder or None, tag=tag or None, sort=sort)
        note_ids = [r["note"].id for r in results]
        tags_by_note = {}
        if note_ids:
            for nt in NoteTag.query.filter(NoteTag.note_id.in_(note_ids)).all():
                tags_by_note.setdefault(nt.note_id, []).append(nt.name)
        return jsonify([
            _serialize_summary(r["note"], tags=sorted(tags_by_note.get(r["note"].id, [])), snippet=r["snippet"])
            for r in results
        ])

    data = json_body()
    content = _text(data.get("content"))
    if len(content.encode("utf-8")) > MAX_NOTE_BYTES:
        return jsonify({"error": "Note exceeds 1 MB size limit."}), 400

    folder_id = data.get("folder_id")
    if folder_id is not None:
        try:
            folder_id = int(folder_id)
        except (TypeError, ValueError):
            return jsonify({"error": "Invalid folder."}), 400
        if not Folder.query.filter_by(id=folder_id, user_id=current_user.id).first():
            return jsonify({"error": "Folder not found."}), 404

    if error := _project_error(data.get("project_id")):
        return error

    # Same rules as a rename: trimmed, at most 100 characters.
    title = _clean_title(data.get("title"))
    if error := _title_error(title):
        return error
    title = unique_title(current_user.id, title)
    now = datetime.now(timezone.utc)
    note = Note(
        title=title,
        content=content,
        folder_id=folder_id,
        project_id=data.get("project_id"),
        pinned=bool(data.get("pinned", False)),
        created_at=now,
        updated_at=now,
        user_id=current_user.id,
        migrated_md=True,
    )
    db.session.add(note)
    db.session.flush()
    sync_note_metadata(note)
    db.session.commit()
    return jsonify(_serialize_detail(note)), 201


@bp.route("/notes/<int:note_id>", methods=["GET", "PUT", "PATCH", "DELETE"])
@login_required
def note_detail(note_id):
    note = _owned_note(note_id)
    if not note:
        return jsonify({"error": "This note is in the trash or no longer exists."}), 404

    if request.method == "GET":
        resp = make_response(jsonify(_serialize_detail(note)))
        resp.headers["ETag"] = f'"{_iso(note.updated_at)}"'
        return resp

    if request.method == "DELETE":
        move_to_trash(note)
        db.session.flush()
        refresh_incoming_targets(current_user.id)
        db.session.commit()
        return "", 204

    data = json_body()
    # An older title with such a mark stays valid until it is changed.
    if "title" in data and _clean_title(data["title"]) != note.title:
        if error := _title_error(_clean_title(data["title"])):
            return error

    expected = request.headers.get("If-Match") or data.get("expected_updated_at")
    if expected is not None and _norm_ts(expected) != _norm_ts(_iso(note.updated_at)):
        return jsonify({"error": "Note was updated elsewhere.", "server_note": _serialize_detail(note)}), 409

    if "content" in data:
        new_content = _text(data.get("content"))
        if len(new_content.encode("utf-8")) > MAX_NOTE_BYTES:
            return jsonify({"error": "Note exceeds 1 MB size limit."}), 400
        note.content = new_content

    if "folder_id" in data:
        fid = data.get("folder_id")
        if fid is None:
            note.folder_id = None
        else:
            try:
                fid = int(fid)
            except (TypeError, ValueError):
                return jsonify({"error": "Invalid folder."}), 400
            if not Folder.query.filter_by(id=fid, user_id=current_user.id).first():
                return jsonify({"error": "Folder not found."}), 404
            note.folder_id = fid

    if "project_id" in data:
        if error := _project_error(data["project_id"]):
            db.session.rollback()
            return error
        note.project_id = data["project_id"]

    if "pinned" in data:
        note.pinned = bool(data.get("pinned"))

    updated_links_count = 0
    old_title = note.title
    try:
        if "title" in data:
            desired = _clean_title(data.get("title"))
            if desired.lower() != old_title.lower():
                new_title = unique_title(current_user.id, desired, exclude_note_id=note.id)
                note.title = new_title
                updated_links_count = rewrite_links_for_rename(current_user.id, old_title, new_title)
            elif desired != old_title:
                note.title = desired

        note.updated_at = datetime.now(timezone.utc)
        sync_note_metadata(note)
        db.session.commit()
    except Exception:
        db.session.rollback()
        raise

    payload = _serialize_detail(note)
    payload["updated_links_count"] = updated_links_count
    resp = make_response(jsonify(payload))
    resp.headers["ETag"] = f'"{_iso(note.updated_at)}"'
    return resp


@bp.route("/notes/<int:note_id>/related")
@login_required
def note_related(note_id):
    note = _owned_note(note_id)
    if not note:
        return jsonify({"error": "Note not found."}), 404
    return jsonify({"related": related_notes(note), "tasks": linked_tasks(note)})


@bp.route("/notes/<int:note_id>/backlinks")
@login_required
def note_backlinks(note_id):
    note = _owned_note(note_id)
    if not note:
        return jsonify({"error": "Note not found."}), 404
    return jsonify(get_backlinks_data(note))


@bp.route("/notes/<int:note_id>/link-mention", methods=["POST"])
@login_required
def note_link_mention(note_id):
    target_note = _owned_note(note_id)
    if not target_note:
        return jsonify({"error": "Note not found."}), 404
    data = json_body()
    try:
        source_id = int(data.get("source_id"))
    except (TypeError, ValueError):
        return jsonify({"error": "Source note not found."}), 404
    source_note = _owned_note(source_id)
    if not source_note:
        return jsonify({"error": "Source note not found."}), 404
    try:
        occ_idx = int(data.get("occurrence_index") or 0)
    except (TypeError, ValueError):
        return jsonify({"error": "Invalid occurrence index."}), 400
    ok = link_unlinked_mention(source_note, target_note, occ_idx)
    if not ok:
        return jsonify({"error": "Mention no longer exists."}), 404
    db.session.commit()
    return jsonify({"source_id": source_note.id, "updated_at": _iso(source_note.updated_at), "backlinks": get_backlinks_data(target_note)})
