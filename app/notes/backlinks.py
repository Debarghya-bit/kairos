import re
from datetime import datetime, timezone

from sqlalchemy import func, or_

from ..models import Note
from .links import sync_note_metadata
from .models import NoteLink, note_aliases_list
from .parser import mask_code_and_escapes, parse_frontmatter, parse_links


def _snippet_around(text, start, end, radius=55):
    s = max(0, start - radius)
    e = min(len(text), end + radius)
    chunk = text[s:e].replace("\n", " ").strip()
    if s > 0:
        chunk = "…" + chunk
    if e < len(text):
        chunk = chunk + "…"
    return chunk


def _unlinked_mask(content):
    """Mask frontmatter, code blocks, inline code, escapes, and existing [[...]] links."""
    _, body_start = parse_frontmatter(content)
    masked = list(mask_code_and_escapes(content))
    for i in range(body_start):
        if masked[i] != "\n":
            masked[i] = " "
    for link in parse_links(content):
        for i in range(link["start"], link["end"]):
            if masked[i] != "\n":
                masked[i] = " "
    # Also mask markdown URLs ](...)
    masked_str = "".join(masked)
    for m in re.finditer(r"\]\([^)\n]+\)|https?://[^\s<>()]+", masked_str):
        for i in range(m.start(), m.end()):
            if masked[i] != "\n":
                masked[i] = " "
    return "".join(masked)


def _mention_pattern(title, aliases):
    terms = [title] + [a for a in aliases if len(a) >= 2]
    terms = sorted({t.strip() for t in terms if len(t.strip()) >= 2}, key=len, reverse=True)
    if not terms:
        return None
    escaped = [re.escape(t) for t in terms]
    return re.compile(rf"(?<!\w)({'|'.join(escaped)})(?!\w)", re.IGNORECASE)


def get_backlinks_data(note):
    keys = [note.title.lower()] + [a.lower() for a in note_aliases_list(note)]
    link_rows = (
        NoteLink.query.filter(
            NoteLink.user_id == note.user_id,
            NoteLink.source_id != note.id,
            or_(NoteLink.target_id == note.id,
                NoteLink.target_id.is_(None) & func.lower(NoteLink.target_title).in_(keys)),
        )
        .order_by(NoteLink.id.asc())
        .all()
    )
    source_ids = []
    seen_src = set()
    for r in link_rows:
        if r.source_id not in seen_src:
            seen_src.add(r.source_id)
            source_ids.append(r.source_id)

    sources = {n.id: n for n in Note.query.filter(Note.id.in_(source_ids)).all()} if source_ids else {}
    linked = []
    key_set = set(keys)
    for sid in source_ids:
        src = sources.get(sid)
        if not src:
            continue
        snippets = []
        for l in parse_links(src.content):
            if l["target_title"].lower() in key_set:
                snippets.append(_snippet_around(src.content, l["start"], l["end"]))
                if len(snippets) >= 3:
                    break
        linked.append({"source_id": src.id, "source_title": src.title, "snippets": snippets or [""]})

    aliases = note_aliases_list(note)
    pattern = _mention_pattern(note.title, aliases)
    unlinked = []
    if pattern:
        terms = [t.strip().lower() for t in [note.title] + aliases if len(t.strip()) >= 2]
        others = (
            Note.query.filter(Note.user_id == note.user_id, Note.id != note.id)
            .with_entities(Note.id, Note.title, Note.content)
            .order_by(Note.id.asc())
        )
        for src in others:
            content = src.content or ""
            # Cheap substring pre-check; masking code blocks/links is the expensive part.
            low_content = content.lower()
            if not any(t in low_content for t in terms):
                continue
            masked = _unlinked_mask(content)
            for idx, m in enumerate(pattern.finditer(masked)):
                unlinked.append({
                    "source_id": src.id,
                    "source_title": src.title,
                    "occurrence_index": idx,
                    "match_text": src.content[m.start() : m.end()],
                    "snippet": _snippet_around(src.content, m.start(), m.end()),
                })
                if len(unlinked) >= 50:
                    break
            if len(unlinked) >= 50:
                break

    return {"linked": linked, "unlinked": unlinked}


def link_unlinked_mention(source_note, target_note, occurrence_index=0):
    pattern = _mention_pattern(target_note.title, note_aliases_list(target_note))
    if not pattern:
        return False
    masked = _unlinked_mask(source_note.content)
    matches = list(pattern.finditer(masked))
    if occurrence_index < 0 or occurrence_index >= len(matches):
        return False
    m = matches[occurrence_index]
    matched = source_note.content[m.start() : m.end()]
    replacement = (
        f"[[{target_note.title}]]"
        if matched == target_note.title
        else f"[[{target_note.title}|{matched}]]"
    )
    source_note.content = source_note.content[: m.start()] + replacement + source_note.content[m.end() :]
    source_note.updated_at = datetime.now(timezone.utc)
    sync_note_metadata(source_note)
    return True
