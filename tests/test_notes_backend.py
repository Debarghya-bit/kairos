import io
import json
import shutil
import sqlite3
import zipfile
from unittest.mock import patch

import pytest
from sqlalchemy import text

from app import create_app
from app.extensions import db
from app.models import Note
from app.notes.links import parse_aliases, parse_links, parse_tags
from app.notes.migrate import migrate_notes_schema
from app.notes.models import Folder, NoteLink


def make_app(db_uri="sqlite:///:memory:"):
    return create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": False,
            "SQLALCHEMY_DATABASE_URI": db_uri,
            "RATELIMIT_ENABLED": False,
        }
    )


def signup(client, username="alice", password="password123"):
    resp = client.post(
        "/signup",
        data={"username": username, "password": password, "confirm_password": password, "gender": "male"},
        follow_redirects=False,
    )
    assert resp.status_code == 302
    return client


def test_migration_preserves_legacy_html_and_is_idempotent(tmp_path):
    test_db = tmp_path / "copy_prod.db"
    conn = sqlite3.connect(test_db)
    conn.execute("CREATE TABLE user (id INTEGER PRIMARY KEY, username VARCHAR(32) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL)")
    conn.execute("CREATE TABLE note (id INTEGER PRIMARY KEY, title VARCHAR(100) NOT NULL, content TEXT NOT NULL, updated_at DATETIME, user_id INTEGER NOT NULL)")
    conn.execute("CREATE TABLE task (id INTEGER PRIMARY KEY, content VARCHAR(200) NOT NULL, date DATE, priority VARCHAR(10) NOT NULL, completed BOOLEAN NOT NULL, user_id INTEGER NOT NULL)")
    conn.execute("INSERT INTO user VALUES (1, 'u1', 'h')")
    conn.execute("INSERT INTO note VALUES (1, 'Legacy', '<p>Hello <strong>world</strong></p><ul><li>One</li></ul>', '2026-12-01 00:00:00', 1)")
    conn.commit()
    conn.close()

    # Add a rich HTML note into the copy to verify HTML->MD conversion thoroughly
    conn = sqlite3.connect(test_db)
    orig_count = conn.execute("SELECT COUNT(*) FROM note").fetchone()[0]
    conn.execute(
        "INSERT INTO note (title, content, updated_at, user_id) VALUES (?, ?, ?, ?)",
        ("Rich HTML", '<p>Visit <a href="https://example.com">docs</a> and <strong>focus</strong></p><ul><li>Item A</li></ul>', "2026-12-01 10:00:00", 1),
    )
    conn.commit()
    conn.close()

    app = make_app(f"sqlite:///{test_db}")
    with app.app_context():
        notes = Note.query.order_by(Note.id.asc()).all()
        assert len(notes) == orig_count + 1
        rich = next(n for n in notes if n.title == "Rich HTML")
        assert "**focus**" in rich.content
        assert "[docs](https://example.com)" in rich.content
        assert "- Item A" in rich.content
        assert "<p>Visit" in rich.legacy_html

        # Run migration a second time -> idempotent, nothing changes
        snapshot = [(n.id, n.title, n.content, n.legacy_html) for n in notes]
        migrate_notes_schema()
        after = [(n.id, n.title, n.content, n.legacy_html) for n in Note.query.order_by(Note.id.asc()).all()]
        assert after == snapshot


def test_a_new_database_gets_no_upgrade_copy(tmp_path):
    make_app(f"sqlite:///{tmp_path / 'new.db'}")
    make_app(f"sqlite:///{tmp_path / 'new.db'}")
    assert not list(tmp_path.glob("*.bak"))


def test_migration_aborts_if_backup_fails(tmp_path):
    db_file = tmp_path / "fail_bak.db"
    conn = sqlite3.connect(db_file)
    conn.execute("CREATE TABLE user (id INTEGER PRIMARY KEY, username VARCHAR(32) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL)")
    conn.execute("CREATE TABLE note (id INTEGER PRIMARY KEY, title VARCHAR(100) NOT NULL, content TEXT NOT NULL, updated_at DATETIME, user_id INTEGER NOT NULL)")
    conn.execute("CREATE TABLE task (id INTEGER PRIMARY KEY, content VARCHAR(200) NOT NULL, date DATE, priority VARCHAR(10) NOT NULL, completed BOOLEAN NOT NULL, user_id INTEGER NOT NULL)")
    conn.commit()
    conn.close()

    copy2 = shutil.copy2

    def full_disk(source, target):
        if failing in str(target):
            raise OSError("disk full")
        return copy2(source, target)

    for failing in (".plain.bak", "before-upgrade"):  # the copy before it is encrypted, the copy before it gets new columns
        with patch("shutil.copy2", full_disk), pytest.raises(OSError):
            make_app(f"sqlite:///{db_file}")
        assert not list(tmp_path.glob("*.bak"))
    make_app(f"sqlite:///{db_file}")
    assert len(list(tmp_path.glob("*.before-upgrade-*.bak"))) == 1  # so nothing had been changed without a copy


def test_parser_wikilinks_tags_code_fences_and_escapes():
    sample = (
        "---\n"
        "tags: [project, meta/spec]\n"
        "aliases: [AlphaAlias, SecondAlias]\n"
        "---\n"
        "See [[Target A]], [[Target B|Alias Text]], [[Target C#Heading]], ![[Embed Note]].\n"
        "Duplicate [[Target A]] and self [[Self]].\n"
        "Escaped \\[[NotALink]] and \\#notatag.\n"
        "Inline code `[[CodeLink]] #codetag` ignored.\n"
        "URL https://example.com/#fragment ignored, but #inline/tag and #work kept.\n"
        "```python\n"
        "x = '[[FencedLink]] #fencedtag'\n"
        "```\n"
    )
    links = parse_links(sample)
    targets = [(l["target_title"], l["heading"], l["display"], l["is_embed"]) for l in links]
    assert targets == [
        ("Target A", None, None, False),
        ("Target B", None, "Alias Text", False),
        ("Target C", "Heading", None, False),
        ("Embed Note", None, None, True),
        ("Target A", None, None, False),
        ("Self", None, None, False),
    ]
    tags = parse_tags(sample)
    assert tags == ["inline/tag", "meta/spec", "project", "work"]


# text, its tag as the server stores it. The page has to agree: test_features.py runs the same list there.
TAGS = [
    ("#café", "café"), ("#Übung!", "übung"), ("#école/été/", "école/été"), ("#日本", "日本"), ("#हिन्दी", "हिन्दी"), ("#বাংলা।", "বাংলা"),
    ("#می\u200cخواهم", "می\u200cخواهم"), ("#2026-plan", "2026-plan"), ("#2026", None), ("#²", None), ("#-", None), ("x#é", None), ("#work,", "work"),
]


def test_tags_in_every_language():
    for typed, tag in TAGS:
        assert parse_tags(f"see {typed} there") == ([tag] if tag else []), typed
    assert parse_tags("---\ntags: [Café, two words, 12]\n---\n") == ["café"]


def test_tags_cut_by_an_older_version_are_read_again_once():
    app = make_app()
    client = app.test_client()
    signup(client)
    client.post("/api/notes", json={"title": "Menu", "content": "#café"})
    names = lambda: [t["name"] for t in client.get("/api/tags").get_json()]  # noqa: E731
    with app.app_context():
        for version, want in ((0, ["café"]), (1, ["caf"])):
            db.session.execute(text("UPDATE note_tag SET name = 'caf'"))
            db.session.execute(text(f"PRAGMA user_version = {version}"))
            db.session.commit()
            migrate_notes_schema()
            assert names() == want


def test_rename_updates_all_links_atomically_and_rolls_back_on_error():
    app = make_app()
    client = app.test_client()
    signup(client)

    note_a = client.post("/api/notes", json={"title": "Alpha", "content": "Root"}).get_json()
    bodies = [
        "Link [[Alpha]] here",
        "Aliased [[alpha|My Alpha]] here",
        "Section [[Alpha#Intro]] here",
        "Embed ![[Alpha]] here",
        "Combo [[Alpha#Part|Label]] and `[[Alpha]]` code",
    ]
    others = [client.post("/api/notes", json={"title": f"Ref {i}", "content": b}).get_json() for i, b in enumerate(bodies)]

    res = client.patch(f"/api/notes/{note_a['id']}", json={"title": "Omega", "expected_updated_at": note_a["updated_at"]})
    assert res.status_code == 200
    assert res.get_json()["updated_links_count"] == 5

    bl = client.get(f"/api/notes/{note_a['id']}/backlinks").get_json()
    assert len(bl["linked"]) == 5

    for idx, o in enumerate(others):
        c = client.get(f"/api/notes/{o['id']}").get_json()["content"]
        assert "[[Omega" in c
        if idx == 4:
            assert "`[[Alpha]]`" in c

    # Forced failure inside transaction changes nothing
    with app.app_context():
        with patch("app.notes.routes.sync_note_metadata", side_effect=RuntimeError("boom")):
            with pytest.raises(RuntimeError):
                client.patch(f"/api/notes/{note_a['id']}", json={"title": "Broken"})
        reloaded = db.session.get(Note, note_a["id"])
        assert reloaded.title == "Omega"


def test_duplicate_title_auto_suffix_and_concurrency_409():
    app = make_app()
    client = app.test_client()
    signup(client)

    n1 = client.post("/api/notes", json={"title": "Project Plan", "content": "v1"}).get_json()
    n2 = client.post("/api/notes", json={"title": "project plan", "content": "v2"}).get_json()
    assert n1["title"] == "Project Plan"
    assert n2["title"] == "project plan 2"

    # Optimistic concurrency 409
    r_ok = client.patch(f"/api/notes/{n1['id']}", headers={"If-Match": n1["updated_at"]}, json={"content": "v1-edit"})
    assert r_ok.status_code == 200
    r_stale = client.patch(f"/api/notes/{n1['id']}", headers={"If-Match": n1["updated_at"]}, json={"content": "stale"})
    assert r_stale.status_code == 409
    assert r_stale.get_json()["server_note"]["content"] == "v1-edit"


def test_search_operators_and_fts_special_chars():
    app = make_app()
    client = app.test_client()
    signup(client)

    work_folder = client.post("/api/folders", json={"name": "Work"}).get_json()
    client.post("/api/notes", json={"title": "Sprint", "folder_id": work_folder["id"], "content": "Ship exact alpha beta #eng/ops"})
    client.post("/api/notes", json={"title": "Personal", "content": "Buy milk and exact alpha gamma #home"})

    r1 = client.get('/api/notes?q=tag:%23eng/ops path:Work "exact alpha" -gamma').get_json()
    assert [n["title"] for n in r1] == ["Sprint"]

    # FTS5 special characters must never 500
    for bad_q in ['"', '*', '(', ')', ':', '^', 'AND OR NOT', '"""(((']:
        resp = client.get("/api/notes", query_string={"q": bad_q})
        assert resp.status_code == 200


def test_per_user_isolation_across_all_notes_endpoints():
    app = make_app()
    c_a = signup(app.test_client(), username="user_a")
    c_b = signup(app.test_client(), username="user_b")

    fa = c_a.post("/api/folders", json={"name": "PrivateFolder"}).get_json()
    na = c_a.post("/api/notes", json={"title": "SecretA", "folder_id": fa["id"], "content": "TopSecret #secret [[GhostX]]"}).get_json()

    assert c_b.get(f"/api/notes/{na['id']}").status_code == 404
    assert c_b.patch(f"/api/notes/{na['id']}", json={"title": "Hack"}).status_code == 404
    assert c_b.delete(f"/api/notes/{na['id']}").status_code == 404
    assert c_b.get(f"/api/notes/{na['id']}/backlinks").status_code == 404
    assert c_b.patch(f"/api/folders/{fa['id']}", json={"name": "Hack"}).status_code == 404
    nb = c_b.post("/api/notes", json={"title": "Mine"}).get_json()
    assert c_b.patch(f"/api/notes/{nb['id']}", json={"folder_id": fa["id"]}).status_code == 404
    assert c_b.post("/api/notes", json={"title": "Mine too", "folder_id": fa["id"]}).status_code == 404
    assert c_b.get("/api/notes?q=TopSecret").get_json() == []
    assert c_b.get("/api/tags").get_json() == []
    graph_b = c_b.get("/api/graph").get_json()
    assert all(n["title"] != "SecretA" and n["title"] != "GhostX" for n in graph_b["nodes"])
    assert c_b.get(f"/api/graph?center={na['id']}").status_code == 404


def test_a_link_finds_a_title_that_was_cut():
    client = make_app().test_client()
    signup(client, "nupur")
    long = "How " * 30 + "it ends"  # 127 characters; the cut falls on a space
    target = client.post("/api/notes", json={"title": long}).get_json()
    source = client.post("/api/notes", json={"title": "Source", "content": f"See [[{long}#Part|this]]."}).get_json()
    assert target["title"] == long[:100].strip()
    assert client.get("/api/notes/resolve", query_string={"title": long}).get_json()["note"]["id"] == target["id"]
    assert [link["source_id"] for link in client.get(f"/api/notes/{target['id']}/backlinks").get_json()["linked"]] == [source["id"]]
    client.patch(f"/api/notes/{target['id']}", json={"title": "Short"})
    assert client.get(f"/api/notes/{source['id']}").get_json()["content"] == "See [[Short#Part|this]]."
    assert client.patch(f"/api/notes/{target['id']}", json={"title": long.upper()}).get_json()["title"] == long[:100].strip().upper()
    client.patch(f"/api/notes/{target['id']}", json={"title": "Short", "content": f"---\naliases: [{long}]\n---\n"})  # another name is cut as well
    assert client.get("/api/notes/resolve", query_string={"title": long}).get_json()["note"]["id"] == target["id"]


def test_titles_stay_linkable():
    app = make_app()
    client = app.test_client()
    signup(client)

    for title in ("C# tips", "a|b", "[draft]"):
        res = client.post("/api/notes", json={"title": title, "content": ""})
        assert res.status_code == 400 and "title" in res.get_json()["error"]
    note = client.post("/api/notes", json={"title": "Tips", "content": "one"}).get_json()
    assert client.patch(f"/api/notes/{note['id']}", json={"title": "C# tips"}).status_code == 400

    # A note named before this rule can still be edited, and renamed to something linkable.
    with app.app_context():
        db.session.get(Note, note["id"]).title = "C# tips"
        db.session.commit()
    saved = client.patch(f"/api/notes/{note['id']}", json={"title": "C# tips", "content": "two"})
    assert saved.status_code == 200 and saved.get_json()["content"] == "two"
    assert client.patch(f"/api/notes/{note['id']}", json={"title": "C tips"}).get_json()["title"] == "C tips"

    # Imported files are renamed instead of refused.
    client.post("/api/notes/import", data={"file": (io.BytesIO(b"text"), "[draft] C# and F#.md")})
    assert "draft C and F" in [n["title"] for n in client.get("/api/notes").get_json()]


def test_graph_counts_ghosts_and_local_depth():
    app = make_app()
    client = app.test_client()
    signup(client)

    a = client.post("/api/notes", json={"title": "A", "content": "[[B]] [[Unresolved]]"}).get_json()
    b = client.post("/api/notes", json={"title": "B", "content": "[[C]]"}).get_json()
    c = client.post("/api/notes", json={"title": "C", "content": "end"}).get_json()

    g = client.get("/api/graph").get_json()
    titles = {n["title"]: n for n in g["nodes"]}
    assert "Unresolved" in titles and titles["Unresolved"]["ghost"] is True
    assert titles["A"]["folder_id"] is None  # the graph filter "path:" needs it
    assert len(g["edges"]) == 3

    local1 = client.get(f"/api/graph?center={a['id']}&depth=1").get_json()
    local1_titles = {n["title"] for n in local1["nodes"]}
    assert local1_titles == {"A", "B", "Unresolved"}


def test_export_import_roundtrip_and_zip_slip_rejection():
    app = make_app()
    client = app.test_client()
    signup(client)

    sub = client.post("/api/folders", json={"name": "Projects"}).get_json()
    n1 = client.post("/api/notes", json={"title": "Design", "folder_id": sub["id"], "content": "---\ntags: [arch]\n---\nLink [[Roadmap]] #spec"}).get_json()
    n2 = client.post("/api/notes", json={"title": "Roadmap", "content": "Milestones"}).get_json()

    exported = client.get("/api/notes/export")
    assert exported.status_code == 200
    zip_bytes = exported.data

    # Wipe notes & folders
    for n in client.get("/api/notes").get_json():
        client.delete(f"/api/notes/{n['id']}")
    for f in client.get("/api/folders").get_json():
        client.delete(f"/api/folders/{f['id']}?mode=delete")
    assert client.get("/api/notes").get_json() == []

    # Import back
    imp = client.post("/api/notes/import", data={"files": (io.BytesIO(zip_bytes), "backup.zip")}, content_type="multipart/form-data")
    assert imp.status_code == 201
    notes_after = {n["title"]: n for n in client.get("/api/notes").get_json()}
    assert "Design" in notes_after and "Roadmap" in notes_after
    assert sorted(notes_after["Design"]["tags"]) == ["arch", "spec"]
    bl = client.get(f"/api/notes/{notes_after['Roadmap']['id']}/backlinks").get_json()
    assert len(bl["linked"]) == 1 and bl["linked"][0]["source_title"] == "Design"

    # Zip-slip rejection
    bad_buf = io.BytesIO()
    with zipfile.ZipFile(bad_buf, "w") as zf:
        zf.writestr("../../evil.md", "boom")
    bad_buf.seek(0)
    bad_imp = client.post("/api/notes/import", data={"files": (bad_buf, "evil.zip")}, content_type="multipart/form-data")
    assert bad_imp.status_code == 400
    assert "traversal" in bad_imp.get_json()["error"].lower()


def test_import_keeps_titles_links_and_tags():
    app = make_app()
    client = signup(app.test_client())

    def upload(target, *entries, data=None):
        buf = io.BytesIO(data or b"")
        if entries:
            with zipfile.ZipFile(buf, "w") as zf:
                for name, content in entries:
                    zf.writestr(name, content)
            buf.seek(0)
        resp = target.post("/api/notes/import", data={"files": (buf, "notes.zip")}, content_type="multipart/form-data")
        assert resp.status_code == 201
        return {n["title"]: target.get(f"/api/notes/{n['id']}").get_json() for n in target.get("/api/notes").get_json()}

    # A file name cannot hold these titles, but links use them.
    client.post("/api/notes", json={"title": "Trip: 2026", "content": "[[Q&A?]]"})
    client.post("/api/notes", json={"title": "Q&A?", "content": "[[Trip: 2026]] [[...]]"})
    client.post("/api/notes", json={"title": "...", "content": "dots"})
    data = client.get("/api/notes/export").data
    other = signup(app.test_client(), "other")
    assert {"Trip: 2026", "Q&A?", "..."} <= set(upload(other, data=data))
    graph = other.get("/api/graph").get_json()
    assert len(graph["edges"]) == 3 and not any(n.get("ghost") for n in graph["nodes"])

    # Renaming a file inside the zip renames the note.
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        info = next(i for i in zf.infolist() if i.comment == b"Trip: 2026")
        content, info.filename = zf.read(info), "Journey.md"
    assert "Journey" in upload(signup(app.test_client(), "third"), (info, content))

    # Links to a note that comes later, by title and by alias; a file with a BOM; twice the same name.
    with pytest.warns(UserWarning, match="Duplicate name"):
        notes = upload(signup(app.test_client(), "fourth"), ("A.md", "[[B]] [[Bee]]"),
                       ("B.md", "\ufeff---\ntags: [x]\naliases: [Bee]\n---\nhi"), ("Same.md", "one"), ("Same.md", "two"))
    assert notes["B"]["tags"] == ["x"] and notes["B"]["content"].startswith("---")
    assert (notes["Same"]["content"], notes["Same 2"]["content"]) == ("one", "two")
    with app.app_context():
        targets = {link.target_title: link.target_id for link in NoteLink.query.filter_by(source_id=notes["A"]["id"])}
    assert targets == {"B": notes["B"]["id"], "Bee": notes["B"]["id"]}


def test_daily_notes_folders_unlinked_mentions_and_limits():
    app = make_app()
    client = app.test_client()
    signup(client)

    # Daily note creation & idempotency
    d1 = client.post("/api/notes/daily", json={"date": "2026-12-03", "template": "Day {{date}}"}).get_json()
    assert d1["created"] is True
    assert d1["note"]["title"] == "2026-12-03"
    assert d1["note"]["content"] == "Day 2026-12-03"
    d2 = client.post("/api/notes/daily", json={"date": "2026-12-03"}).get_json()
    assert d2["created"] is False and d2["note"]["id"] == d1["note"]["id"]
    assert "2026-12-03" in client.get("/api/notes/daily-dates").get_json()["dates"]

    # Folder cycle rejection & delete modes
    f1 = client.post("/api/folders", json={"name": "RootA"}).get_json()
    f2 = client.post("/api/folders", json={"name": "ChildB", "parent_id": f1["id"]}).get_json()
    assert client.patch(f"/api/folders/{f1['id']}", json={"parent_id": f2["id"]}).status_code == 400
    in_child = client.post("/api/notes", json={"title": "InsideChild", "folder_id": f2["id"], "content": "keep"}).get_json()
    assert client.delete(f"/api/folders/{f2['id']}?mode=move").status_code == 204
    assert client.get(f"/api/notes/{in_child['id']}").get_json()["folder_id"] == f1["id"]

    # Unlinked mention -> Link it
    target = client.post("/api/notes", json={"title": "Architecture", "content": "Specs"}).get_json()
    src = client.post("/api/notes", json={"title": "Journal", "content": "Reviewed Architecture today."}).get_json()
    bl = client.get(f"/api/notes/{target['id']}/backlinks").get_json()
    assert len(bl["unlinked"]) == 1 and bl["unlinked"][0]["source_id"] == src["id"]
    linked_res = client.post(f"/api/notes/{target['id']}/link-mention", json={"source_id": src["id"], "occurrence_index": 0})
    assert linked_res.status_code == 200
    assert "[[Architecture]]" in client.get(f"/api/notes/{src['id']}").get_json()["content"]

    # Size limit (1 MB) & 500-link cap
    assert client.post("/api/notes", json={"title": "TooBig", "content": "x" * (1_048_576 + 10)}).status_code == 400
    many_links = " ".join(f"[[N{i}]]" for i in range(550))
    assert len(parse_links(many_links)) == 500


def test_alias_removal_clears_stale_backlink_targets_and_bad_occurrence_index():
    app = make_app()
    client = app.test_client()
    signup(client)

    target = client.post(
        "/api/notes",
        json={"title": "MainTopic", "content": "---\naliases: [OldNick]\n---\nBody"},
    ).get_json()
    src = client.post("/api/notes", json={"title": "Caller", "content": "See [[OldNick]]"}).get_json()

    bl_before = client.get(f"/api/notes/{target['id']}/backlinks").get_json()
    assert len(bl_before["linked"]) == 1

    # Remove OldNick alias -> link should no longer point to MainTopic
    upd = client.patch(f"/api/notes/{target['id']}", json={"content": "No alias anymore"})
    assert upd.status_code == 200
    bl_after = client.get(f"/api/notes/{target['id']}/backlinks").get_json()
    assert bl_after["linked"] == []

    # Non-integer occurrence_index returns 400 instead of 500
    bad_occ = client.post(
        f"/api/notes/{target['id']}/link-mention",
        json={"source_id": src["id"], "occurrence_index": "not-an-int"},
    )
    assert bad_occ.status_code == 400


def test_invalid_session_user_id_does_not_500():
    app = make_app()
    client = app.test_client()
    with client.session_transaction() as sess:
        sess["_user_id"] = "corrupted-id"
    resp = client.get("/api/notes")
    assert resp.status_code == 302



def test_links_and_search_beyond_ascii_and_alias_never_steals_a_title():
    app = make_app()
    client = app.test_client()
    signup(client)

    def create(title, content=""):
        return client.post("/api/notes", json={"title": title, "content": content}).get_json()

    school, target = create("École"), create("Kairos")
    source = create("Source", "[[école]] and [[Kairos]], a naïve plan")
    # Saving the target used to drop links whose only difference was an accented capital.
    client.patch(f"/api/notes/{school['id']}", json={"content": "saved"})
    # An alias equal to another note's title must not take over that note's links.
    create("Other", "---\naliases: Kairos, Second Name\n---\n")

    def linked(note):
        return [n["source_id"] for n in client.get(f"/api/notes/{note['id']}/backlinks").get_json()["linked"]]

    assert linked(school) == linked(target) == [source["id"]]
    assert parse_aliases("---\naliases: Kairos, Second Name\n---\n") == ["Kairos", "Second Name"]

    def search(q):
        return [n["title"] for n in client.get("/api/notes", query_string={"q": q}).get_json()]

    assert search("naïve") == ["Source"]
    folder = client.post("/api/folders", json={"name": "My Folder"}).get_json()
    client.patch(f"/api/notes/{school['id']}", json={"folder_id": folder["id"]})
    assert search('path:"my folder"') == ["École"]
