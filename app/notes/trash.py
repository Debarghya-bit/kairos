from datetime import datetime, timedelta, timezone

from flask import jsonify, request
from flask_login import current_user, login_required

from ..extensions import db
from ..models import Note
from .links import refresh_incoming_targets, sync_note_metadata, unique_title
from .models import NoteLink, NoteTag, delete_note_fts

TRASH_DAYS = 30


def _trashed(**owner):
    return Note.query.execution_options(with_trash=True).filter(Note.deleted_at.isnot(None)).filter_by(**owner)


def move_to_trash(note):
    """Hide a note from everything but the trash. Its calendar tasks stay, and still update its text."""
    note.deleted_at = datetime.now(timezone.utc)
    NoteLink.query.filter_by(source_id=note.id).delete()
    NoteTag.query.filter_by(note_id=note.id).delete()
    delete_note_fts(note.id)


def purge_trash():
    """Delete notes for good once they have been in the trash for TRASH_DAYS."""
    cutoff = datetime.now(timezone.utc) - timedelta(days=TRASH_DAYS)
    _trashed().filter(Note.deleted_at < cutoff).delete(synchronize_session=False)
    db.session.commit()


def _summary(note):
    age = datetime.now(timezone.utc) - note.deleted_at.replace(tzinfo=timezone.utc)
    return {"id": note.id, "title": note.title, "days_left": max(0, TRASH_DAYS - age.days)}


def register_trash_routes(bp, serialize_detail):
    @bp.route("/trash", methods=["GET", "DELETE"])
    @login_required
    def trash():
        """List the trash, or empty it for good."""
        if request.method == "DELETE":
            _trashed(user_id=current_user.id).delete(synchronize_session=False)
            db.session.commit()
            return "", 204
        purge_trash()
        return jsonify([_summary(n) for n in _trashed(user_id=current_user.id).order_by(Note.deleted_at.desc())])

    @bp.route("/trash/<int:note_id>", methods=["POST", "DELETE"])
    @login_required
    def trashed_note(note_id):
        """POST puts a note back, DELETE removes it for good."""
        note = _trashed(id=note_id, user_id=current_user.id).first()
        if not note:
            return jsonify({"error": "That note is no longer in the trash."}), 404
        if request.method == "DELETE":
            db.session.delete(note)
            db.session.commit()
            return "", 204
        note.title = unique_title(current_user.id, note.title)  # its title may have been taken since
        note.deleted_at = None
        db.session.flush()
        sync_note_metadata(note)
        refresh_incoming_targets(current_user.id)
        db.session.commit()
        return jsonify(serialize_detail(note))
