from datetime import date, datetime, timezone
import re

from flask import jsonify, request, send_file
from flask_login import current_user, login_required
from sqlalchemy import func

from ..extensions import db
from ..models import Note
from .export import build_export_zip, import_notes_upload
from .graph import build_graph
from .links import MAX_NOTE_BYTES, parse_frontmatter, sync_note_metadata
from .models import Folder, NoteTag, note_aliases_list


def register_extra_routes(bp, serialize_summary, serialize_detail, owned_note):
    @bp.route("/notes/resolve")
    @login_required
    def resolve_note():
        raw_title = (request.args.get("title") or "").strip()
        if not raw_title:
            return jsonify({"found": False, "note": None})
        low = raw_title.lower()
        # Match on lightweight columns only, then load the one matching note.
        # (Python lower() rather than SQL lower(), which is ASCII-only in SQLite.)
        rows = (
            db.session.query(Note.id, Note.title, Note.aliases)
            .filter(Note.user_id == current_user.id)
            .order_by(Note.id.asc())
            .all()
        )
        match_id = next((r.id for r in rows if r.title.lower() == low), None)
        if match_id is None:
            match_id = next((r.id for r in rows if any(a.lower() == low for a in note_aliases_list(r))), None)
        match = db.session.get(Note, match_id) if match_id is not None else None
        if not match:
            return jsonify({"found": False, "title": raw_title, "note": None})
        return jsonify({"found": True, "note": serialize_detail(match)})

    @bp.route("/notes/daily", methods=["POST"])
    @login_required
    def daily_note():
        data = request.get_json(silent=True) or {}
        raw_date = (data.get("date") or date.today().isoformat()).strip()
        try:
            target_date = date.fromisoformat(raw_date).isoformat()
        except ValueError:
            return jsonify({"error": "Date must use YYYY-MM-DD."}), 400

        daily_folder = Folder.query.filter(
            Folder.user_id == current_user.id,
            Folder.parent_id.is_(None),
            func.lower(Folder.name) == "daily",
        ).first()
        if not daily_folder:
            daily_folder = Folder(name="Daily", parent_id=None, user_id=current_user.id)
            db.session.add(daily_folder)
            db.session.flush()

        existing = Note.query.filter(
            Note.user_id == current_user.id,
            func.lower(Note.title) == target_date.lower(),
        ).first()
        if existing:
            return jsonify({"created": False, "note": serialize_detail(existing)})

        template = str(data.get("template") or "---\ntags: [daily]\n---\n# {{date}}\n\n## Focus\n- [ ] \n\n## Notes\n")
        content = template.replace("{{date}}", target_date)
        if len(content.encode("utf-8")) > MAX_NOTE_BYTES:
            return jsonify({"error": "Template exceeds 1 MB limit."}), 400
        now = datetime.now(timezone.utc)
        note = Note(
            title=target_date,
            content=content,
            folder_id=daily_folder.id,
            created_at=now,
            updated_at=now,
            user_id=current_user.id,
            migrated_md=True,
        )
        db.session.add(note)
        db.session.flush()
        sync_note_metadata(note)
        db.session.commit()
        return jsonify({"created": True, "note": serialize_detail(note)}), 201

    @bp.route("/notes/daily-dates")
    @login_required
    def daily_dates():
        rows = Note.query.filter_by(user_id=current_user.id).with_entities(Note.title).all()
        dates = sorted({title for (title,) in rows if re.match(r"^\d{4}-\d{2}-\d{2}$", title or "")})
        return jsonify({"dates": dates})

    @bp.route("/notes/export")
    @login_required
    def export_notes():
        buf = build_export_zip(current_user.id)
        return send_file(buf, mimetype="application/zip", as_attachment=True, download_name="routine-notes.zip")

    @bp.route("/notes/import", methods=["POST"])
    @login_required
    def import_notes():
        files = request.files.getlist("files") or ([request.files["file"]] if "file" in request.files else [])
        try:
            imported = import_notes_upload(current_user.id, files)
        except ValueError as exc:
            db.session.rollback()
            return jsonify({"error": str(exc)}), 400
        return jsonify({"count": len(imported), "notes": [serialize_summary(n) for n in imported]}), 201

    @bp.route("/tags")
    @login_required
    def list_tags():
        rows = (
            db.session.query(NoteTag.name, func.count(NoteTag.id))
            .filter(NoteTag.user_id == current_user.id)
            .group_by(NoteTag.name)
            .order_by(func.count(NoteTag.id).desc(), NoteTag.name.asc())
            .all()
        )
        return jsonify([{"name": name, "count": count} for name, count in rows])

    @bp.route("/graph")
    @login_required
    def graph_data():
        raw_center = request.args.get("center")
        center_id = None
        if raw_center:
            try:
                center_id = int(raw_center)
            except (TypeError, ValueError):
                return jsonify({"nodes": [], "edges": []})
            if not owned_note(center_id):
                return jsonify({"error": "Note not found."}), 404
        depth = request.args.get("depth", 1)
        try:
            depth_int = int(depth)
        except (TypeError, ValueError):
            depth_int = 1
        return jsonify(build_graph(current_user.id, center_id=center_id, depth=depth_int))
