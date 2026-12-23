import io
import os
import re
import stat
import zipfile
from pathlib import PurePosixPath

from ..extensions import db
from ..models import Note
from .links import (
    MAX_NOTE_BYTES,
    TITLE_MARKS,
    build_title_lookup,
    refresh_incoming_targets,
    sync_note_metadata,
    unique_title,
)
from .models import Folder

MAX_UPLOAD_BYTES = 20 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
MAX_ZIP_ENTRIES = 2000
ALLOWED_NOTE_EXTS = {".md", ".markdown"}
ALLOWED_UPLOAD_EXTS = ALLOWED_NOTE_EXTS | {".zip"}


def _title_from(stem):
    """File name -> title, without the marks a link could not reach."""
    return " ".join(TITLE_MARKS.sub("", stem).split())


def _safe_segment(name, fallback="untitled"):
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", (name or "").strip())
    cleaned = cleaned.strip(". ")
    if not cleaned or cleaned in {".", ".."}:
        return fallback
    return cleaned[:100]


def _folder_path_map(user_id):
    folders = Folder.query.filter_by(user_id=user_id).all()
    by_id = {f.id: f for f in folders}
    cache = {}

    def resolve(fid):
        if not fid or fid not in by_id:
            return []
        if fid in cache:
            return cache[fid]
        parts = []
        cur = by_id.get(fid)
        seen = set()
        while cur and cur.id not in seen:
            seen.add(cur.id)
            parts.append(_safe_segment(cur.name, "folder"))
            cur = by_id.get(cur.parent_id)
        res = list(reversed(parts))
        cache[fid] = res
        return res

    return {f.id: resolve(f.id) for f in folders}


def build_export_zip(user_id):
    folder_paths = _folder_path_map(user_id)
    notes = Note.query.filter_by(user_id=user_id).order_by(Note.id.asc()).all()
    buf = io.BytesIO()
    used_paths = set()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for note in notes:
            parts = list(folder_paths.get(note.folder_id, []))
            stem = _safe_segment(note.title, f"note-{note.id}")
            rel = "/".join(parts + [f"{stem}.md"])
            idx = 2
            while rel.lower() in used_paths:
                rel = "/".join(parts + [f"{stem} ({idx}).md"])
                idx += 1
            used_paths.add(rel.lower())
            zf.writestr(rel, (note.content or "").encode("utf-8"))
    buf.seek(0)
    return buf


def _validate_zip_member(filename, external_attr):
    if not filename or "\x00" in filename:
        raise ValueError("Invalid archive path.")
    if filename.startswith(("/", "\\")) or re.match(r"^[A-Za-z]:", filename):
        raise ValueError("Absolute paths are not allowed in archive.")
    mode = external_attr >> 16
    if mode and stat.S_ISLNK(mode):
        raise ValueError("Symlinks are not allowed in archive.")
    normalized = filename.replace("\\", "/")
    parts = [p for p in normalized.split("/") if p != ""]
    if any(p in {".", ".."} for p in parts):
        raise ValueError("Path traversal detected in archive.")
    return parts


def _get_or_create_folder_chain(user_id, parts, folder_cache):
    parent_id = None
    for seg in parts:
        clean = seg.strip()[:100]
        if not clean:
            continue
        key = (parent_id, clean.lower())
        if key in folder_cache:
            parent_id = folder_cache[key]
            continue
        existing = Folder.query.filter(
            Folder.user_id == user_id,
            Folder.parent_id == parent_id,
            db.func.lower(Folder.name) == clean.lower(),
        ).first()
        if not existing:
            existing = Folder(name=clean, parent_id=parent_id, user_id=user_id)
            db.session.add(existing)
            db.session.flush()
        folder_cache[key] = existing.id
        parent_id = existing.id
    return parent_id


def import_notes_upload(user_id, files):
    if not files:
        raise ValueError("No files uploaded.")

    folder_cache = {}
    imported = []
    lookup = build_title_lookup(user_id)
    total_bytes = 0
    total_uncompressed = 0

    for storage in files:
        filename = os.path.basename(storage.filename or "")
        ext = os.path.splitext(filename)[1].lower()
        if ext not in ALLOWED_UPLOAD_EXTS:
            raise ValueError(f"Unsupported file type: {filename}")
        raw = storage.read(MAX_UPLOAD_BYTES + 1)
        total_bytes += len(raw)
        if len(raw) > MAX_UPLOAD_BYTES or total_bytes > MAX_UPLOAD_BYTES:
            raise ValueError("Upload exceeds 20 MB limit.")

        if ext in ALLOWED_NOTE_EXTS:
            if len(raw) > MAX_NOTE_BYTES:
                raise ValueError(f"Note '{filename}' exceeds 1 MB limit.")
            text_content = raw.decode("utf-8", errors="replace")
            stem = os.path.splitext(filename)[0]
            title = unique_title(user_id, _title_from(stem))
            note = Note(title=title, content=text_content, user_id=user_id, migrated_md=True)
            db.session.add(note)
            db.session.flush()
            sync_note_metadata(note, lookup=lookup)
            imported.append(note)
            continue

        # Zip archive
        try:
            zf = zipfile.ZipFile(io.BytesIO(raw))
        except zipfile.BadZipFile as exc:
            raise ValueError("Invalid zip archive.") from exc

        with zf:
            infos = zf.infolist()
            if len(infos) > MAX_ZIP_ENTRIES:
                raise ValueError("Archive contains too many entries.")
            for info in infos:
                parts = _validate_zip_member(info.filename, info.external_attr)
                if info.is_dir() or not parts:
                    continue
                if parts[0] == "__MACOSX" or parts[-1].startswith("."):
                    continue
                member_ext = PurePosixPath(parts[-1]).suffix.lower()
                if member_ext not in ALLOWED_NOTE_EXTS:
                    continue
                if info.file_size > MAX_NOTE_BYTES:
                    raise ValueError(f"Entry '{info.filename}' exceeds 1 MB limit.")
                total_uncompressed += info.file_size
                if total_uncompressed > MAX_UNCOMPRESSED_BYTES:
                    raise ValueError("Uncompressed archive exceeds 50 MB limit.")
                try:
                    data = zf.read(info.filename)
                except (RuntimeError, NotImplementedError, zipfile.BadZipFile) as exc:
                    raise ValueError("This archive is password-protected or damaged.") from exc
                if len(data) > MAX_NOTE_BYTES:
                    raise ValueError(f"Entry '{info.filename}' exceeds 1 MB limit.")
                folder_id = _get_or_create_folder_chain(user_id, parts[:-1], folder_cache)
                stem = PurePosixPath(parts[-1]).stem
                title = unique_title(user_id, _title_from(stem))
                note = Note(
                    title=title,
                    content=data.decode("utf-8", errors="replace"),
                    user_id=user_id,
                    folder_id=folder_id,
                    migrated_md=True,
                )
                db.session.add(note)
                db.session.flush()
                sync_note_metadata(note, lookup=lookup)
                imported.append(note)

    refresh_incoming_targets(user_id)
    db.session.commit()
    return imported
