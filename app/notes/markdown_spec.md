# Notes Markdown, Wikilink, Tag & Frontmatter Specification

## 1. Storage & Limits
- `Note.content` stores UTF-8 plain Markdown (no raw HTML sanitization on write).
- Maximum note size: **1,048,576 bytes (1 MiB)**.
- Maximum parsed wikilinks/embeds per note: **500**.
- Note titles are unique per user (case-insensitive) and capped at 100 characters; collisions auto-suffix (`"Untitled 2"`, `"Untitled 3"`, ...).

## 2. Frontmatter (`--- yaml ---`)
- Optional YAML frontmatter block starting at byte 0 with `---\n` (or `---\r\n`) and ending at a line containing `---`.
- Supported value types: scalar strings/numbers/booleans, inline lists `[a, b]`, and indented `- item` lists.
- Special keys:
  - `tags`: string or list; leading `#` stripped; normalized lowercase; merged with inline `#tags`.
  - `aliases`: string or list; stored on `Note.aliases` (JSON array) and used for case-insensitive wikilink resolution and Quick Switcher matching.

## 3. Code & Escape Masking
Before parsing wikilinks, embeds, tags, or unlinked mentions:
1. Fenced code blocks (`` ``` `` or `~~~` of length >= 3 until matching closing fence or EOF) are masked out.
2. Inline code spans (`` `...` `` with matching backtick run length) are masked out.
3. Escaped sequences (`\[[`, `\!`, `\#`) are skipped.

## 4. Wikilinks & Embeds
- Syntax: `(!?)\[\[([^\[\]\n]+?)\]\]` (outside masked code/escapes).
- Inner text splits on first `|` -> `target_part` and optional `display_text`.
- `target_part` splits on first `#` -> `target_title` and optional `heading`.
- `!` prefix marks an embed (`is_embed = True`).
- Resolution: case-insensitive match against user's `Note.title`, then `Note.aliases`. Unresolved links keep `target_id = NULL` and appear as ghost nodes in the graph.
- Rename rewriting: renaming `A` -> `B` atomically rewrites `[[A]]`, `[[A|x]]`, `[[A#H]]`, `[[A#H|x]]`, `![[A]]`, `![[A#H]]` across all notes of the same user outside masked code/escapes, preserving alias/heading/embed prefix.
- Embed rendering: `![[Note]]` renders inline up to depth **2** with cycle detection (`visited` set of lowercase titles).

## 5. Tags
- Outside masked code, URLs (`https?://...`), and Markdown link destinations (`](...)`), `#tag` is a `#` at the start or after a space, then letters, marks and digits of any language, `_`, `-` and `/`, with at least one letter or `_`.
- Trailing slashes are trimmed; tags are stored lowercase.

## 6. Extended Markdown Rendering (Client)
- Rendered via `markdown-it` with `html: false`, `linkify: true`, then sanitized with `DOMPurify`.
- Callouts: `> [!type] Title`. Types: note, abstract, info, todo, tip, success, question, warning, failure, danger, bug, example, quote (plus Obsidian's aliases, e.g. `hint`, `check`). Unknown types render as `note`. `[!type]-` starts folded, `[!type]+` starts open and can be folded.
- `![[Note#Heading]]` embeds that section only, up to the next heading of the same or a higher level. `[[#Heading]]` links inside the same note.
- `%%comment%%` is removed from the reading view. Checkboxes inside an embed are read-only.
- Other extensions: `==highlight==` (inline formatting works inside it), interactive `- [ ]` / `- [x]` task checkboxes, GFM tables, fenced code blocks, and footnotes (`[^id]`).
