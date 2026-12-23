import re

from sqlalchemy import text
from sqlalchemy.orm import defer

from ..extensions import db
from ..models import Note, Project
from .models import NoteLink, NoteTag, ensure_fts_table, folder_paths

TOKEN_RE = re.compile(r'((?:-|tag:|path:|project:|title:)?"[^"]*"|\S+)', re.I)


def _parse_search_query(raw_q):
    projects = []
    titles = []
    states = []
    tags = []
    paths = []
    excludes = []
    positives = []
    for m in TOKEN_RE.finditer(raw_q or ""):
        tok = m.group(1)
        if tok.lower().startswith("tag:") and len(tok) > 4:
            t = tok[4:].strip("\"'").lstrip("#").lower()
            if t:
                tags.append(t)
        elif tok.lower().startswith("path:") and len(tok) > 5:
            p = tok[5:].strip("\"'").strip("/").lower()
            if p:
                paths.append(p)
        elif tok.lower().startswith("project:") and len(tok) > 8:
            if p := tok[8:].strip("\"'").strip():
                projects.append(p)
        elif tok.lower().startswith("title:") and len(tok) > 6:
            if t := tok[6:].strip("\"'").strip():
                titles.append(t)
        elif tok.lower() in ("is:orphan", "is:broken"):
            states.append(tok[3:].lower())
        elif tok.startswith("-") and len(tok) > 1:
            term = tok[1:].strip('"')
            if term:
                excludes.append(term)
        elif tok.startswith('"') and tok.endswith('"') and len(tok) >= 2:
            phrase = tok[1:-1].strip()
            if phrase:
                positives.append(("phrase", phrase))
        else:
            cleaned = tok.strip()
            if cleaned:
                positives.append(("term", cleaned))
    return tags, paths, projects, titles, states, positives, excludes


def _fts_quote(val):
    return '"' + val.replace('"', '""') + '"'


def _build_fts_expr(positives):
    clauses = []
    for kind, val in positives:
        if kind == "phrase":
            clauses.append(_fts_quote(val))
        else:
            # Split punctuation cleanly for FTS5 token match, keeping quoted literal safe
            words = re.findall(r"\w+", val)
            if words:
                clauses.append(" ".join(_fts_quote(w) + "*" if len(w) >= 2 else _fts_quote(w) for w in words))
            else:
                clauses.append(_fts_quote(val))
    return " AND ".join(clauses)


def _folder_descendants(user_id, path_query):
    found = set()
    for fid, names in folder_paths(user_id).items():
        path = "/".join(names).lower()
        if path == path_query or path.startswith(path_query + "/") or names[-1].lower() == path_query:
            found.add(fid)
    return found


def _make_snippet(note, positives):
    text_body = note.content or ""
    terms = [val for _, val in positives if val]
    pos = -1
    hit_len = 0
    low_body = text_body.lower()
    for term in terms:
        idx = low_body.find(term.lower())
        if idx != -1:
            pos = idx
            hit_len = len(term)
            break
    if pos == -1:
        raw = text_body[:140].replace("\n", " ").strip()
        return [{"text": raw + ("…" if len(text_body) > 140 else ""), "match": False}] if raw else []
    start = max(0, pos - 45)
    end = min(len(text_body), pos + hit_len + 75)
    raw = text_body[start:end].replace("\n", " ")
    segments = []
    if start > 0:
        segments.append({"text": "…", "match": False})
    pattern = re.compile("(" + "|".join(re.escape(t) for t in sorted(terms, key=len, reverse=True)) + ")", re.IGNORECASE)
    last = 0
    for m in pattern.finditer(raw):
        if m.start() > last:
            segments.append({"text": raw[last : m.start()], "match": False})
        segments.append({"text": raw[m.start() : m.end()], "match": True})
        last = m.end()
    if last < len(raw):
        segments.append({"text": raw[last:], "match": False})
    if end < len(text_body):
        segments.append({"text": "…", "match": False})
    return segments


def search_notes(user_id, raw_q="", folder_id=None, tag=None, sort="modified"):
    ensure_fts_table()
    q_tags, q_paths, q_projects, q_titles, states, positives, excludes = _parse_search_query(raw_q)
    if tag:
        q_tags.append(tag.lstrip("#").strip().lower())

    candidate_ids = None
    fts_expr = _build_fts_expr(positives)
    if fts_expr:
        try:
            rows = db.session.execute(
                text("SELECT note_id FROM note_fts WHERE user_id = :uid AND note_fts MATCH :expr ORDER BY bm25(note_fts)"),
                {"uid": user_id, "expr": fts_expr},
            ).fetchall()
            candidate_ids = [r[0] for r in rows]
        except Exception:
            # Safe fallback on unusual punctuation queries
            rows = db.session.query(Note.id, Note.title, Note.content).filter(Note.user_id == user_id)
            low_terms = [v.lower() for _, v in positives]
            candidate_ids = []
            for row in rows:
                haystack = f"{row.title}\n{row.content}".lower()
                if all(term in haystack for term in low_terms):
                    candidate_ids.append(row.id)

    # Note bodies can be up to 1 MB each; only load them when a snippet or exclude filter needs them.
    query = Note.query.filter_by(user_id=user_id).options(defer(Note.legacy_html))
    if not (positives or excludes):
        query = query.options(defer(Note.content))
    if candidate_ids is not None:
        if not candidate_ids:
            return []
        query = query.filter(Note.id.in_(candidate_ids))

    if folder_id is not None:
        if folder_id == "root":
            query = query.filter(Note.folder_id.is_(None))
        else:
            try:
                query = query.filter(Note.folder_id == int(folder_id))
            except (TypeError, ValueError):
                return []

    if q_paths:
        allowed_fids = set()
        for p in q_paths:
            allowed_fids |= _folder_descendants(user_id, p)
        if not allowed_fids:
            return []
        query = query.filter(Note.folder_id.in_(allowed_fids))

    for t in q_tags:
        sub = (
            db.session.query(NoteTag.note_id)
            .filter(NoteTag.user_id == user_id, (NoteTag.name == t) | NoteTag.name.startswith(f"{t}/", autoescape=True))
        )
        query = query.filter(Note.id.in_(sub))

    for title in q_titles:
        query = query.filter(Note.title.icontains(title, autoescape=True))
    for title in q_projects:
        query = query.filter(Note.project_id.in_(
            db.session.query(Project.id).filter(Project.user_id == user_id, Project.title.icontains(title, autoescape=True))))

    links = NoteLink.query.filter(NoteLink.user_id == user_id)
    if "broken" in states:  # links to a note that does not exist
        query = query.filter(Note.id.in_(links.filter(NoteLink.target_id.is_(None)).with_entities(NoteLink.source_id)))
    if "orphan" in states:  # nothing links to it, and it links to no other note
        real = links.filter(NoteLink.target_id.isnot(None), NoteLink.target_id != NoteLink.source_id)
        query = query.filter(Note.id.notin_(real.with_entities(NoteLink.source_id)), Note.id.notin_(real.with_entities(NoteLink.target_id)))

    notes = query.all()
    if excludes:
        low_ex = [ex.lower() for ex in excludes]
        notes = [n for n in notes if not any(ex in (n.title + "\n" + n.content).lower() for ex in low_ex)]

    if candidate_ids is not None and not sort:
        rank = {nid: idx for idx, nid in enumerate(candidate_ids)}
        notes.sort(key=lambda n: (not n.pinned, rank.get(n.id, 10**9)))
    elif sort == "created":
        notes.sort(key=lambda n: (not n.pinned, -(n.created_at.timestamp() if n.created_at else 0), n.id))
    elif sort == "az":
        notes.sort(key=lambda n: (not n.pinned, (n.title or "").lower(), n.id))
    else:
        notes.sort(key=lambda n: (not n.pinned, -(n.updated_at.timestamp() if n.updated_at else 0), n.id))

    return [{"note": n, "snippet": _make_snippet(n, positives) if positives else []} for n in notes]
