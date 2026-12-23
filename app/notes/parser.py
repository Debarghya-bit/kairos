import re
from itertools import takewhile
from unicodedata import category

WIKILINK_RE = re.compile(r"(!?)\[\[([^\[\]\n]+?)\]\]")
URL_RE = re.compile(r"https?://[^\s<>()]+")
MD_LINK_DEST_RE = re.compile(r"\]\([^)\n]+\)")
TAG_RE = re.compile(r"(?:^|(?<=\s))#(\S+)")

MAX_LINKS_PER_NOTE = 500
MAX_TITLE = 100  # characters; a longer title is cut, and so is a link to it


def _blank_span(buf, start, end):
    for i in range(start, end):
        if buf[i] != "\n":
            buf[i] = " "


def mask_code_and_escapes(text):
    """Return same-length string with code fences, inline code, and \\[\\[ / \\# masked as spaces."""
    if not text:
        return ""
    buf = list(text)
    n = len(text)
    pos = 0
    while pos < n:
        line_start = pos
        nl = text.find("\n", pos)
        line_end = n if nl == -1 else nl
        line = text[line_start:line_end]
        m = re.match(r"^[ \t]{0,3}(`{3,}|~{3,})", line)
        if m:
            fence_char = m.group(1)[0]
            fence_len = len(m.group(1))
            search_pos = line_end + 1 if nl != -1 else n
            close_end = n
            while search_pos < n:
                nl2 = text.find("\n", search_pos)
                le2 = n if nl2 == -1 else nl2
                l2 = text[search_pos:le2]
                cm = re.match(rf"^[ \t]{{0,3}}{re.escape(fence_char)}{{{fence_len},}}[ \t]*\r?$", l2)
                if cm:
                    close_end = le2
                    break
                search_pos = le2 + 1 if nl2 != -1 else n
            _blank_span(buf, line_start, close_end)
            pos = close_end + 1
            continue
        pos = line_end + 1

    i = 0
    while i < n:
        if buf[i] == "\\" and i + 1 < n and text[i + 1] in ("[", "#", "!"):
            buf[i] = " "
            buf[i + 1] = " "
            i += 2
            continue
        if buf[i] == "`":
            tick_len = 1
            while i + tick_len < n and buf[i + tick_len] == "`":
                tick_len += 1
            j = i + tick_len
            found = -1
            while j < n:
                if buf[j] == "`":
                    end_len = 1
                    while j + end_len < n and buf[j + end_len] == "`":
                        end_len += 1
                    if end_len == tick_len:
                        found = j + end_len
                        break
                    j += end_len
                else:
                    j += 1
            if found != -1:
                _blank_span(buf, i, found)
                i = found
                continue
            i += tick_len
            continue
        i += 1
    return "".join(buf)


def parse_frontmatter(text):
    """Parse leading YAML frontmatter into (dict, body_start_index)."""
    if not text:
        return {}, 0
    m = re.match(r"^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)", text)
    if not m:
        return {}, 0
    props = {}
    current_key = None
    for raw_line in m.group(1).splitlines():
        if not raw_line.strip() or raw_line.strip().startswith("#"):
            continue
        list_m = re.match(r"^[ \t]+-\s+(.*)$", raw_line)
        if list_m and current_key is not None:
            val = list_m.group(1).strip().strip("\"'")
            existing = props.get(current_key)
            if not isinstance(existing, list):
                existing = [] if existing in (None, "") else [existing]
            if val:
                existing.append(val)
            props[current_key] = existing
            continue
        kv_m = re.match(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$", raw_line)
        if not kv_m:
            current_key = None
            continue
        key = kv_m.group(1).strip()
        raw_val = kv_m.group(2).strip()
        current_key = key
        if raw_val.startswith("[") and raw_val.endswith("]"):
            props[key] = [x.strip().strip("\"'") for x in raw_val[1:-1].split(",") if x.strip()]
        elif raw_val == "":
            props[key] = []
        else:
            props[key] = raw_val.strip("\"'")
    return props, m.end()


def _as_str_list(val, separator=r"[,\s]+"):
    if isinstance(val, list):
        return [str(x).strip() for x in val if str(x).strip()]
    if isinstance(val, str) and val.strip():
        return [x.strip() for x in re.split(separator, val.strip()) if x.strip()]
    return []


def parse_aliases(text):
    props, _ = parse_frontmatter(text)
    raw = props.get("aliases") or props.get("alias") or []
    seen = set()
    out = []
    for item in _as_str_list(raw, ","):  # an alias may contain spaces
        low = item.lower()
        if low not in seen:
            seen.add(low)
            out.append(item[:MAX_TITLE].strip())
    return out


def parse_links(text):
    """Extract up to MAX_LINKS_PER_NOTE wikilinks and embeds outside code/escapes."""
    masked = mask_code_and_escapes(text)
    links = []
    for m in WIKILINK_RE.finditer(masked):
        if m.start() > 0 and text[m.start() - 1] == "\\":
            continue
        is_embed = m.group(1) == "!"
        inner = m.group(2)
        target_part, display = (inner.split("|", 1) + [None])[:2]
        target_title, heading = (target_part.split("#", 1) + [None])[:2]
        target_title = target_title.strip()
        if not target_title:
            continue
        links.append({
            "target_title": target_title[:MAX_TITLE].strip(),
            "heading": heading.strip()[:200] if heading and heading.strip() else None,
            "display": display.strip() if display and display.strip() else None,
            "is_embed": is_embed,
            "start": m.start(),
            "end": m.end(),
        })
        if len(links) >= MAX_LINKS_PER_NOTE:
            break
    return links


def _tag_of(word):
    """The tag a word starts with, or "". The same rule as TAG_CHARS in static/js/notes/markdown.js."""
    # Letters, marks and numbers of every language; the two joiners are part of words in some of them.
    name = "".join(takewhile(lambda c: c in "_/-\u200c\u200d" or category(c)[0] in "LMN", word))
    return name.strip("/").lower() if any(c == "_" or category(c)[0] == "L" for c in name) else ""


def parse_tags(text):
    """Extract normalized tags from frontmatter and body outside code/URLs."""
    props, body_start = parse_frontmatter(text)
    tags = set()
    for t in _as_str_list(props.get("tags") or props.get("tag") or []):
        cleaned = t.lstrip("#").strip("/").lower()
        if cleaned and _tag_of(cleaned) == cleaned:
            tags.add(cleaned[:120])

    body = mask_code_and_escapes(text[body_start:])
    body = URL_RE.sub(lambda m: " " * len(m.group(0)), body)
    body = MD_LINK_DEST_RE.sub(lambda m: " " * len(m.group(0)), body)
    for m in TAG_RE.finditer(body):
        tag = _tag_of(m.group(1))
        if tag:
            tags.add(tag[:120])
    return sorted(tags)
