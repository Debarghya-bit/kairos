import json
import re
from datetime import datetime, timezone

from sqlalchemy import update

from ..extensions import db
from ..models import Note
from .models import NoteLink, NoteTag, note_aliases_list, sync_note_fts
from .parser import MAX_TITLE, parse_aliases, parse_links, parse_tags

MAX_NOTE_BYTES = 1_048_576
# Links read these as marks, [[Note#Heading|text]], so a title with one could never be linked.
TITLE_MARKS = re.compile(r"[#|\[\]]")


def build_title_lookup(user_id):
    """Map lowercased title/alias -> note id. Loads only the columns it needs (never content)."""
    rows = (
        db.session.query(Note.id, Note.title, Note.aliases)
        .filter(Note.user_id == user_id)
        .all()
    )
    lookup = {}
    for row in rows:
        for alias in note_aliases_list(row):
            lookup.setdefault(alias.lower(), row.id)
    for row in rows:
        lookup[row.title.lower()] = row.id
    return lookup


def titles_in_use(user_id, exclude_note_id=None):
    q = db.session.query(Note.title).filter(Note.user_id == user_id)
    if exclude_note_id is not None:
        q = q.filter(Note.id != exclude_note_id)
    return {title.lower() for (title,) in q}


def unique_title(user_id, desired, exclude_note_id=None, existing=None):
    """`existing` saves reading all titles again for each of many notes; the caller adds the new ones to it."""
    base = str(desired or "").strip()[:MAX_TITLE].strip() or "Untitled note"
    if existing is None:
        existing = titles_in_use(user_id, exclude_note_id)
    if base.lower() not in existing:
        return base
    suffix = 2
    while True:
        tag = f" {suffix}"
        candidate = f"{base[: MAX_TITLE - len(tag)]}{tag}"
        if candidate.lower() not in existing:
            return candidate
        suffix += 1


def sync_note_metadata(note, lookup=None):
    """Rebuild NoteLink, NoteTag, aliases, and FTS5 entry for a single note, and point other notes' links to it.

    To go through many notes, pass one `lookup` for all and call refresh_incoming_targets() after the last.
    """
    single = lookup is None
    aliases = parse_aliases(note.content)
    note.aliases = json.dumps(aliases)
    if single:
        lookup = build_title_lookup(note.user_id)  # with the new title and aliases: a query saves them first
    else:
        lookup[note.title.lower()] = note.id
        for a in aliases:
            lookup.setdefault(a.lower(), note.id)

    NoteLink.query.filter_by(source_id=note.id).delete()
    NoteTag.query.filter_by(note_id=note.id).delete()

    for link in parse_links(note.content):
        db.session.add(
            NoteLink(
                user_id=note.user_id,
                source_id=note.id,
                target_title=link["target_title"],
                target_id=lookup.get(link["target_title"].lower()),
                heading=link["heading"],
                is_embed=link["is_embed"],
            )
        )
    for tag in parse_tags(note.content):
        db.session.add(NoteTag(user_id=note.user_id, note_id=note.id, name=tag))

    if single:
        refresh_incoming_targets(note.user_id, lookup)
    sync_note_fts(note)
    from ..note_tasks import sync_note_tasks

    sync_note_tasks(note)


def refresh_incoming_targets(user_id, lookup=None):
    """Re-resolve all NoteLink.target_id values for user."""
    lookup = lookup or build_title_lookup(user_id)
    rows = db.session.query(NoteLink.id, NoteLink.target_title, NoteLink.target_id).filter(NoteLink.user_id == user_id)
    changes = []
    for row in rows:
        resolved = lookup.get(row.target_title.lower())
        if resolved != row.target_id:
            changes.append({"id": row.id, "target_id": resolved})
    if changes:
        db.session.execute(update(NoteLink), changes)


def rewrite_links_for_rename(user_id, old_title, new_title):
    """Atomically rewrite all [[old_title...]] and ![[old_title...]] links in user's notes."""
    old_low = old_title.strip().lower()
    if not old_low or old_low == new_title.strip().lower():
        return 0
    updated_links = 0
    lookup = None
    notes = Note.query.filter_by(user_id=user_id).all()
    for n in notes:
        # Cheap substring check first: parsing (masking code blocks etc.) is far more expensive.
        if old_low not in (n.content or "").lower():
            continue
        links = parse_links(n.content)
        replacements = [l for l in links if l["target_title"].lower() == old_low]
        if not replacements:
            continue
        parts = []
        cursor = 0
        for l in replacements:
            parts.append(n.content[cursor : l["start"]])
            prefix = "!" if l["is_embed"] else ""
            suffix = ""
            if l["heading"]:
                suffix += f"#{l['heading']}"
            if l["display"]:
                suffix += f"|{l['display']}"
            parts.append(f"{prefix}[[{new_title}{suffix}]]")
            cursor = l["end"]
            updated_links += 1
        parts.append(n.content[cursor:])
        n.content = "".join(parts)
        n.updated_at = datetime.now(timezone.utc)
        if lookup is None:
            lookup = build_title_lookup(user_id)
        sync_note_metadata(n, lookup=lookup)
    return updated_links
