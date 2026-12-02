from datetime import datetime, timezone

import bleach
from flask import Blueprint, jsonify, request
from flask_login import current_user, login_required

from .extensions import db
from .models import Note

bp = Blueprint("notes", __name__, url_prefix="/api/notes")
ALLOWED_TAGS = ["p", "br", "strong", "em", "u", "ul", "ol", "li", "a"]
ALLOWED_ATTRS = {"a": ["href", "target", "rel"]}


def _owned_note(note_id):
    return Note.query.filter_by(id=note_id, user_id=current_user.id).first()


@bp.route("", methods=["GET", "POST"])
@login_required
def collection():
    if request.method == "GET":
        notes = Note.query.filter_by(user_id=current_user.id).order_by(Note.id.asc()).all()
        return jsonify([{"id": note.id, "title": note.title} for note in notes])
    note = Note(title="Untitled note", content="", user_id=current_user.id)
    db.session.add(note)
    db.session.commit()
    return jsonify({"id": note.id, "title": note.title}), 201


@bp.route("/<int:note_id>", methods=["GET", "PUT", "DELETE"])
@login_required
def detail(note_id):
    note = _owned_note(note_id)
    if not note:
        return jsonify({"error": "Note not found."}), 404
    if request.method == "GET":
        return jsonify({"id": note.id, "title": note.title, "content": note.content})
    if request.method == "DELETE":
        db.session.delete(note)
        db.session.commit()
        return "", 204
    data = request.get_json(silent=True) or {}
    title = str(data.get("title", note.title)).strip()[:100] or "Untitled note"
    content = bleach.clean(str(data.get("content", note.content)), tags=ALLOWED_TAGS, attributes=ALLOWED_ATTRS, strip=True)
    note.title, note.content = title, content
    note.updated_at = datetime.now(timezone.utc)
    db.session.commit()
    return jsonify({"id": note.id, "title": note.title, "content": note.content})
