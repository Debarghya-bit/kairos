from datetime import datetime, timezone
import json

from sqlalchemy import event, text
from sqlalchemy.orm import with_loader_criteria

from ..extensions import db
from ..models import Note


class Folder(db.Model):
    __tablename__ = "folder"

    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(100), nullable=False)
    parent_id = db.Column(db.Integer, db.ForeignKey("folder.id", ondelete="CASCADE"), nullable=True, index=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)
    created_at = db.Column(db.DateTime(timezone=True), default=lambda: datetime.now(timezone.utc), nullable=False)


class NoteLink(db.Model):
    __tablename__ = "note_link"

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)
    source_id = db.Column(db.Integer, db.ForeignKey("note.id", ondelete="CASCADE"), nullable=False, index=True)
    target_title = db.Column(db.String(200), nullable=False, index=True)
    target_id = db.Column(db.Integer, db.ForeignKey("note.id", ondelete="SET NULL"), nullable=True, index=True)
    heading = db.Column(db.String(200), nullable=True)
    is_embed = db.Column(db.Boolean, default=False, nullable=False)


class NoteTag(db.Model):
    __tablename__ = "note_tag"

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey("user.id"), nullable=False, index=True)
    note_id = db.Column(db.Integer, db.ForeignKey("note.id", ondelete="CASCADE"), nullable=False, index=True)
    name = db.Column(db.String(120), nullable=False, index=True)


def note_aliases_list(note):
    try:
        parsed = json.loads(note.aliases or "[]")
        return [str(item).strip() for item in parsed if str(item).strip()] if isinstance(parsed, list) else []
    except (TypeError, ValueError):
        return []


def folder_paths(user_id):
    """{folder id: the names of its parents and itself, from the top down}."""
    by_id = {f.id: f for f in Folder.query.filter_by(user_id=user_id)}
    paths = {}
    for fid in by_id:
        names, seen, folder = [], set(), by_id[fid]
        while folder and folder.id not in seen:
            seen.add(folder.id)
            names.insert(0, folder.name)
            folder = by_id.get(folder.parent_id)
        paths[fid] = names
    return paths


def ensure_fts_table(session=None):
    target = session or db.session
    target.execute(
        text(
            "CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5("
            "note_id UNINDEXED, user_id UNINDEXED, title, content, tokenize='unicode61')"
        )
    )


def sync_note_fts(note, session=None):
    target = session or db.session
    ensure_fts_table(target)
    target.execute(text("DELETE FROM note_fts WHERE note_id = :nid"), {"nid": note.id})
    target.execute(
        text("INSERT INTO note_fts(note_id, user_id, title, content) VALUES (:nid, :uid, :title, :content)"),
        {"nid": note.id, "uid": note.user_id, "title": note.title or "", "content": note.content or ""},
    )


def delete_note_fts(note_id, session=None):
    target = session or db.session
    ensure_fts_table(target)
    target.execute(text("DELETE FROM note_fts WHERE note_id = :nid"), {"nid": note_id})


@event.listens_for(db.session, "do_orm_execute")
def _hide_trash(state):
    """Every ORM read skips notes in the trash unless it asks with execution_options(with_trash=True)."""
    if state.is_select and not state.is_column_load and not state.execution_options.get("with_trash"):
        state.statement = state.statement.options(with_loader_criteria(Note, Note.deleted_at.is_(None)))


@event.listens_for(Note, "before_insert")
def _default_note_timestamps(_mapper, _connection, target):
    if target.created_at is None:
        target.created_at = datetime.now(timezone.utc)
    if target.updated_at is None:
        target.updated_at = datetime.now(timezone.utc)


@event.listens_for(Note, "after_insert")
def _index_inserted_note(_mapper, connection, target):
    if target.deleted_at:  # a backup's trash
        return
    sync_note_fts(target, connection)
