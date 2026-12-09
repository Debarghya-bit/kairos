from datetime import datetime, timezone

from flask import jsonify, request
from flask_login import current_user, login_required
from sqlalchemy import func

from ..extensions import db
from ..models import Note
from .links import refresh_incoming_targets
from .models import Folder, delete_note_fts


def _owned_folder(folder_id):
    return Folder.query.filter_by(id=folder_id, user_id=current_user.id).first()


def _serialize_folder(folder):
    return {
        "id": folder.id,
        "name": folder.name,
        "parent_id": folder.parent_id,
        "created_at": folder.created_at.isoformat() if folder.created_at else None,
    }


def _creates_cycle(folder_id, new_parent_id):
    cur_id = new_parent_id
    seen = {folder_id}
    while cur_id is not None:
        if cur_id in seen:
            return True
        seen.add(cur_id)
        parent = _owned_folder(cur_id)
        if not parent:
            return True
        cur_id = parent.parent_id
    return False


def _unique_folder_name(user_id, parent_id, desired, exclude_id=None):
    base = (desired or "").strip()[:100] or "New Folder"
    q = Folder.query.filter(Folder.user_id == user_id, Folder.parent_id == parent_id)
    if exclude_id is not None:
        q = q.filter(Folder.id != exclude_id)
    existing = {f.name.lower() for f in q.all()}
    if base.lower() not in existing:
        return base
    i = 2
    while True:
        suffix = f" {i}"
        cand = f"{base[: 100 - len(suffix)]}{suffix}"
        if cand.lower() not in existing:
            return cand
        i += 1


def register_folder_routes(bp):
    @bp.route("/folders", methods=["GET", "POST"])
    @login_required
    def folders_collection():
        if request.method == "GET":
            folders = (
                Folder.query.filter_by(user_id=current_user.id)
                .order_by(func.lower(Folder.name).asc(), Folder.id.asc())
                .all()
            )
            return jsonify([_serialize_folder(f) for f in folders])

        data = request.get_json(silent=True) or {}
        parent_id = data.get("parent_id")
        if parent_id is not None:
            try:
                parent_id = int(parent_id)
            except (TypeError, ValueError):
                return jsonify({"error": "Invalid parent folder."}), 400
            if not _owned_folder(parent_id):
                return jsonify({"error": "Parent folder not found."}), 404
        name = _unique_folder_name(current_user.id, parent_id, data.get("name"))
        folder = Folder(name=name, parent_id=parent_id, user_id=current_user.id)
        db.session.add(folder)
        db.session.commit()
        return jsonify(_serialize_folder(folder)), 201

    @bp.route("/folders/<int:folder_id>", methods=["PATCH", "DELETE"])
    @login_required
    def folder_detail(folder_id):
        folder = _owned_folder(folder_id)
        if not folder:
            return jsonify({"error": "Folder not found."}), 404

        if request.method == "PATCH":
            data = request.get_json(silent=True) or {}
            new_parent_id = folder.parent_id
            if "parent_id" in data:
                raw_parent = data.get("parent_id")
                if raw_parent is None:
                    new_parent_id = None
                else:
                    try:
                        new_parent_id = int(raw_parent)
                    except (TypeError, ValueError):
                        return jsonify({"error": "Invalid parent folder."}), 400
                    if not _owned_folder(new_parent_id):
                        return jsonify({"error": "Parent folder not found."}), 404
                    if _creates_cycle(folder.id, new_parent_id):
                        return jsonify({"error": "Cannot move a folder into itself or a descendant."}), 400

            desired_name = data.get("name", folder.name)
            folder.parent_id = new_parent_id
            folder.name = _unique_folder_name(current_user.id, new_parent_id, desired_name, exclude_id=folder.id)
            db.session.commit()
            return jsonify(_serialize_folder(folder))

        mode = (request.args.get("mode") or (request.get_json(silent=True) or {}).get("mode") or "move").lower()
        if mode not in {"move", "delete"}:
            return jsonify({"error": "Delete mode must be 'move' or 'delete'."}), 400

        # Collect subtree
        all_folders = Folder.query.filter_by(user_id=current_user.id).all()
        children_map = {}
        for f in all_folders:
            children_map.setdefault(f.parent_id, []).append(f)

        if mode == "move":
            target_parent = folder.parent_id
            Note.query.filter_by(user_id=current_user.id, folder_id=folder.id).update(
                {"folder_id": target_parent, "updated_at": datetime.now(timezone.utc)},
                synchronize_session=False,
            )
            for child in children_map.get(folder.id, []):
                child.parent_id = target_parent
                child.name = _unique_folder_name(current_user.id, target_parent, child.name, exclude_id=child.id)
            db.session.delete(folder)
            db.session.commit()
            return "", 204

        # mode == "delete": delete folder subtree and all contained notes
        subtree_ids = []
        stack = [folder.id]
        while stack:
            fid = stack.pop()
            subtree_ids.append(fid)
            for c in children_map.get(fid, []):
                stack.append(c.id)

        notes_to_delete = Note.query.filter(Note.user_id == current_user.id, Note.folder_id.in_(subtree_ids)).all()
        for n in notes_to_delete:
            delete_note_fts(n.id)
            db.session.delete(n)
        for fid in reversed(subtree_ids):
            f_obj = db.session.get(Folder, fid)
            if f_obj:
                db.session.delete(f_obj)
        db.session.flush()
        refresh_incoming_targets(current_user.id)
        db.session.commit()
        return "", 204
