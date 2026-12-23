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
    titles_in_use,
    unique_title,
)
from .models import Folder, folder_paths

MAX_UPLOAD_BYTES = 20 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
MAX_ZIP_ENTRIES = 10_000
ALLOWED_NOTE_EXTS = {".md", ".markdown"}
ALLOWED_UPLOAD_EXTS = ALLOWED_NOTE_EXTS | {".zip"}


def _title_from(stem):
    """File name -> title, without the marks a link could not reach."""
    return " ".join(TITLE_MARKS.sub("", stem).split())


def _zip_title(info, stem):
    """The title that build_export_zip() stored with a note, unless the file was renamed since."""
    title = info.comment.decode("utf-8", errors="replace")
    return title if title and stem.startswith(_safe_segment(title)) else stem


def _safe_segment(name, fallback="untitled"):
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", (name or "").strip())
    cleaned = cleaned.strip(". ")
    if not cleaned or cleaned in {".", ".."}:
        return fallback
    return cleaned[:100]


def build_export_zip(user_id):
    paths = {fid: [_safe_segment(name, "folder") for name in names] for fid, names in folder_paths(user_id).items()}
    notes = Note.query.filter_by(user_id=user_id).order_by(Note.id.asc()).all()
    buf = io.BytesIO()
    used_paths = set()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for note in notes:
            parts = list(paths.get(note.folder_id, []))
            stem = _safe_segment(note.title)
            rel = "/".join(parts + [f"{stem}.md"])
            idx = 2
            while rel.lower() in used_paths:
                rel = "/".join(parts + [f"{stem} ({idx}).md"])
                idx += 1
            used_paths.add(rel.lower())
            zf.writestr(rel, (note.content or "").encode("utf-8"))
            zf.getinfo(rel).comment = note.title.encode("utf-8")  # a file name cannot hold every title, such as "Q&A?"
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
    titles = titles_in_use(user_id)

    def add_note(name, data, folder_id=None):
        title = unique_title(user_id, _title_from(name), existing=titles)
        titles.add(title.lower())
        text = data.decode("utf-8-sig", errors="replace")  # some Windows programs start a file with a BOM
        note = Note(title=title, content=text, user_id=user_id, folder_id=folder_id, migrated_md=True)
        db.session.add(note)
        db.session.flush()
        sync_note_metadata(note, lookup=lookup)
        imported.append(note)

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
            add_note(os.path.splitext(filename)[0], raw)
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
                    data = zf.read(info)
                except (RuntimeError, NotImplementedError, zipfile.BadZipFile) as exc:
                    raise ValueError("This archive is password-protected or damaged.") from exc
                if len(data) > MAX_NOTE_BYTES:
                    raise ValueError(f"Entry '{info.filename}' exceeds 1 MB limit.")
                folder_id = _get_or_create_folder_chain(user_id, parts[:-1], folder_cache)
                add_note(_zip_title(info, PurePosixPath(parts[-1]).stem), data, folder_id)

    refresh_incoming_targets(user_id)
    db.session.commit()
    return imported
