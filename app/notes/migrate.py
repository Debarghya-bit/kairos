from html.parser import HTMLParser
import re
import shutil

from sqlalchemy import text

from ..db_crypto import resolve_sqlite_path
from ..extensions import db
from ..models import Note
from .links import build_title_lookup, refresh_incoming_targets, sync_note_metadata, unique_title
from .models import NoteTag, ensure_fts_table
from .parser import parse_tags
from .trash import purge_trash


class _HtmlToMarkdownParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []
        self.list_stack = []
        self.link_href = None
        self.in_pre = False
        self.in_code = False

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        attr_map = dict(attrs)
        if t in {"p", "div"}:
            if self.out and not self.out[-1].endswith("\n\n"):
                self.out.append("\n\n" if not self.out[-1].endswith("\n") else "\n")
        elif t == "br":
            self.out.append("\n")
        elif t in {"strong", "b"}:
            self.out.append("**")
        elif t in {"em", "i"}:
            self.out.append("*")
        elif t == "u":
            self.out.append("__")
        elif t in {"h1", "h2", "h3", "h4", "h5", "h6"}:
            if self.out and not self.out[-1].endswith("\n"):
                self.out.append("\n\n")
            self.out.append("#" * int(t[1]) + " ")
        elif t == "blockquote":
            if self.out and not self.out[-1].endswith("\n"):
                self.out.append("\n")
            self.out.append("> ")
        elif t == "pre":
            self.in_pre = True
            self.out.append("\n```\n")
        elif t == "code" and not self.in_pre:
            self.in_code = True
            self.out.append("`")
        elif t == "ul":
            self.list_stack.append(("ul", 0))
        elif t == "ol":
            self.list_stack.append(("ol", 0))
        elif t == "li":
            if self.out and not self.out[-1].endswith("\n"):
                self.out.append("\n")
            indent = "  " * max(0, len(self.list_stack) - 1)
            if self.list_stack:
                kind, idx = self.list_stack[-1]
                idx += 1
                self.list_stack[-1] = (kind, idx)
                bullet = f"{idx}. " if kind == "ol" else "- "
            else:
                bullet = "- "
            self.out.append(indent + bullet)
        elif t == "a":
            self.link_href = attr_map.get("href", "")
            self.out.append("[")

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in {"p", "div", "h1", "h2", "h3", "h4", "h5", "h6"}:
            self.out.append("\n\n")
        elif t in {"strong", "b"}:
            self.out.append("**")
        elif t in {"em", "i"}:
            self.out.append("*")
        elif t == "u":
            self.out.append("__")
        elif t == "pre":
            self.in_pre = False
            self.out.append("\n```\n")
        elif t == "code" and not self.in_pre:
            self.in_code = False
            self.out.append("`")
        elif t in {"ul", "ol"}:
            if self.list_stack:
                self.list_stack.pop()
            self.out.append("\n")
        elif t == "a":
            href = self.link_href or ""
            self.link_href = None
            self.out.append(f"]({href})" if href else "]")

    def handle_data(self, data):
        self.out.append(data)


def html_to_markdown(raw_html):
    if not raw_html:
        return ""
    # Preserve plain text if no HTML tags exist
    if "<" not in raw_html or ">" not in raw_html:
        return raw_html.strip()
    parser = _HtmlToMarkdownParser()
    parser.feed(raw_html)
    parser.close()
    text_out = "".join(parser.out)
    text_out = re.sub(r"\n{3,}", "\n\n", text_out)
    return text_out.strip()


def _backup_sqlite_db(app):
    db_file = resolve_sqlite_path(app)
    if db_file is None or not db_file.exists():
        return
    bak_file = db_file.with_name(f"{db_file.name}.pre_notes.bak")
    if not bak_file.exists():
        shutil.copy2(db_file, bak_file)
        if not bak_file.exists() or bak_file.stat().st_size != db_file.stat().st_size:
            raise RuntimeError("Database backup verification failed; aborting migration.")


def migrate_notes_schema(app):
    """Non-destructive, idempotent SQLite schema + HTML->Markdown migration for Notes."""
    cols = {row[1] for row in db.session.execute(text("PRAGMA table_info(note)"))}
    if not cols:
        return

    added = [
        ("folder_id", "ALTER TABLE note ADD COLUMN folder_id INTEGER REFERENCES folder(id) ON DELETE SET NULL"),
        ("pinned", "ALTER TABLE note ADD COLUMN pinned BOOLEAN NOT NULL DEFAULT 0"),
        ("created_at", "ALTER TABLE note ADD COLUMN created_at DATETIME"),
        ("aliases", "ALTER TABLE note ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]'"),
        ("legacy_html", "ALTER TABLE note ADD COLUMN legacy_html TEXT"),
        ("migrated_md", "ALTER TABLE note ADD COLUMN migrated_md BOOLEAN NOT NULL DEFAULT 0"),
        ("deleted_at", "ALTER TABLE note ADD COLUMN deleted_at DATETIME"),
        ("project_id", "ALTER TABLE note ADD COLUMN project_id INTEGER REFERENCES project(id) ON DELETE SET NULL"),
    ]
    missing_cols = [ddl for col_name, ddl in added if col_name not in cols]
    if missing_cols or db.session.execute(text("SELECT 1 FROM note WHERE migrated_md = 0 LIMIT 1")).first():
        _backup_sqlite_db(app)  # only an upgrade needs a copy, not every new install
    for ddl in missing_cols:
        db.session.execute(text(ddl))
    if missing_cols:
        db.session.execute(text("UPDATE note SET created_at = COALESCE(updated_at, datetime('now')) WHERE created_at IS NULL"))
        db.session.commit()

    db.session.execute(text("CREATE INDEX IF NOT EXISTS ix_note_project_id ON note (project_id)"))
    ensure_fts_table()
    purge_trash()

    # Tags used to end at letters like é: read them again once, in the notes that have such letters.
    if not db.session.execute(text("PRAGMA user_version")).scalar():
        for note in Note.query.all():
            if not (note.content or "").isascii():
                NoteTag.query.filter_by(note_id=note.id).delete()
                db.session.add_all(NoteTag(user_id=note.user_id, note_id=note.id, name=t) for t in parse_tags(note.content))
        db.session.execute(text("PRAGMA user_version = 1"))
        db.session.commit()

    # Convert legacy HTML notes once (migrated_md == 0)
    unmigrated = Note.query.filter_by(migrated_md=False).order_by(Note.id.asc()).all()
    if unmigrated:
        lookups = {}
        for note in unmigrated:
            note.legacy_html = note.content
            note.content = html_to_markdown(note.content)
            note.title = unique_title(note.user_id, note.title, exclude_note_id=note.id)
            note.migrated_md = True
            db.session.flush()
            # One lookup per user (kept current by sync_note_metadata) instead of one per note.
            if note.user_id not in lookups:
                lookups[note.user_id] = build_title_lookup(note.user_id)
            sync_note_metadata(note, lookup=lookups[note.user_id])
        for user_id in lookups:
            refresh_incoming_targets(user_id)
        db.session.commit()
    else:
        # Ensure FTS table is populated for any note missing from note_fts
        missing = db.session.execute(
            text("SELECT id FROM note WHERE id NOT IN (SELECT note_id FROM note_fts)")
        ).fetchall()
        if missing:
            lookups = {}
            for (nid,) in missing:
                n = db.session.get(Note, nid)
                if n:
                    if n.user_id not in lookups:
                        lookups[n.user_id] = build_title_lookup(n.user_id)
                    sync_note_metadata(n, lookup=lookups[n.user_id])
            for user_id in lookups:
                refresh_incoming_targets(user_id)
            db.session.commit()
