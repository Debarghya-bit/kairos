import os
import sqlite3
from pathlib import Path

import pytest

from app import create_app
from app.db_crypto import is_plaintext_sqlite
from app.extensions import db
from tests.auth_helpers import login_as


def _signup(client, username="encuser", password="strong-password"):
    resp = client.post(
        "/signup",
        data={"username": username, "password": password, "confirm_password": password, "gender": "male"},
        follow_redirects=False,
    )
    assert resp.status_code == 302


def test_encrypted_db_blocks_raw_sqlite_and_reopens_with_dpapi(tmp_path):
    db_file = tmp_path / "vault.db"
    key_file = tmp_path / ".db.key.dpapi"

    app1 = create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": False,
            "RATELIMIT_ENABLED": False,
            "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_file}",
            "DB_KEY_FILE": str(key_file),
        }
    )
    client1 = app1.test_client()
    _signup(client1)

    secret_note = "TopSecretProjectPhoenixContent12345"
    secret_task = "ConfidentialTaskAlpha98765"
    r_note = client1.post("/api/notes", json={"title": "SecretPlan", "content": secret_note})
    assert r_note.status_code == 201
    r_task = client1.post("/api/tasks", json={"content": secret_task, "date": "2026-12-04"})
    assert r_task.status_code == 201

    with app1.app_context():
        db.engine.dispose()

    assert key_file.exists()
    assert not is_plaintext_sqlite(db_file)

    raw_bytes = db_file.read_bytes()
    assert secret_note.encode("utf-8") not in raw_bytes
    assert secret_task.encode("utf-8") not in raw_bytes
    assert b"TopSecretProjectPhoenix" not in raw_bytes

    # Plain sqlite3 cannot read tables or schema
    plain_conn = sqlite3.connect(str(db_file))
    try:
        with pytest.raises(sqlite3.DatabaseError):
            plain_conn.execute("SELECT name FROM sqlite_master").fetchall()
    finally:
        plain_conn.close()

    # Reopening via a fresh app instance unwraps the DPAPI key and accesses data + FTS5
    app2 = create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": False,
            "RATELIMIT_ENABLED": False,
            "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_file}",
            "DB_KEY_FILE": str(key_file),
        }
    )
    client2 = app2.test_client()
    login_resp = client2.post(
        "/login",
        data={"username": "encuser", "password": "strong-password"},
        follow_redirects=False,
    )
    assert login_resp.status_code == 302

    search_resp = client2.get("/api/notes?q=TopSecretProjectPhoenixContent12345")
    assert search_resp.status_code == 200
    titles = [n["title"] for n in search_resp.get_json()]
    assert titles == ["SecretPlan"]

    tasks_resp = client2.get("/api/tasks?date=2026-12-04")
    assert tasks_resp.status_code == 200
    assert [t["content"] for t in tasks_resp.get_json()] == [secret_task]

    with app2.app_context():
        db.engine.dispose()


def test_wrong_key_and_corrupted_dpapi_rejected(tmp_path):
    db_file = tmp_path / "locked.db"
    key_file = tmp_path / ".db.key.dpapi"

    app = create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": False,
            "RATELIMIT_ENABLED": False,
            "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_file}",
            "DB_KEY_FILE": str(key_file),
        }
    )
    with app.app_context():
        db.engine.dispose()

    # Wrong explicit key cannot unlock
    with pytest.raises(RuntimeError, match="Cannot unlock encrypted database"):
        create_app(
            {
                "TESTING": True,
                "RATELIMIT_ENABLED": False,
                "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_file}",
                "DB_ENCRYPTION_KEY": "0" * 64,
            }
        )

    # Corrupted DPAPI blob fails cleanly on Windows
    if os.name == "nt":
        key_file.write_bytes(b"corrupted-dpapi-payload")
        with pytest.raises(RuntimeError, match="DPAPI"):
            create_app(
                {
                    "TESTING": True,
                    "RATELIMIT_ENABLED": False,
                    "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_file}",
                    "DB_KEY_FILE": str(key_file),
                }
            )


def test_plaintext_database_migrated_in_place_without_plaintext_backup(tmp_path):
    db_file = tmp_path / "legacy_plain.db"
    key_file = tmp_path / ".db.key.dpapi"

    conn = sqlite3.connect(str(db_file))
    conn.execute("CREATE TABLE user (id INTEGER PRIMARY KEY, username VARCHAR(32) UNIQUE NOT NULL, password VARCHAR(255) NOT NULL)")
    conn.execute("CREATE TABLE note (id INTEGER PRIMARY KEY, title VARCHAR(100) NOT NULL, content TEXT NOT NULL, updated_at DATETIME, user_id INTEGER NOT NULL)")
    conn.execute("CREATE TABLE task (id INTEGER PRIMARY KEY, content VARCHAR(200) NOT NULL, date DATE, priority VARCHAR(10) NOT NULL, completed BOOLEAN NOT NULL, user_id INTEGER NOT NULL)")
    conn.execute("INSERT INTO user VALUES (1, 'alice', 'hash')")
    conn.execute("INSERT INTO note VALUES (1, 'LegacyNote', 'SensitiveLegacyText', '2026-12-01 00:00:00', 1)")
    conn.execute("INSERT INTO task VALUES (1, 'LegacyTaskItem', '2026-12-01', 'High', 0, 1)")
    conn.commit()
    conn.close()

    assert is_plaintext_sqlite(db_file)

    app = create_app(
        {
            "TESTING": True,
            "WTF_CSRF_ENABLED": False,
            "RATELIMIT_ENABLED": False,
            "SQLALCHEMY_DATABASE_URI": f"sqlite:///{db_file}",
            "DB_KEY_FILE": str(key_file),
        }
    )

    assert not is_plaintext_sqlite(db_file)
    assert b"SensitiveLegacyText" not in db_file.read_bytes()
    assert b"LegacyTaskItem" not in db_file.read_bytes()

    bak_file = db_file.with_name(f"{db_file.name}.pre_notes.bak")
    if bak_file.exists():
        assert not is_plaintext_sqlite(bak_file)

    client = app.test_client()
    login_as(app, client, 1)

    notes = client.get("/api/notes?q=SensitiveLegacyText").get_json()
    assert [n["title"] for n in notes] == ["LegacyNote"]
    tasks = client.get("/api/tasks?date=2026-12-01").get_json()
    assert [t["content"] for t in tasks] == ["LegacyTaskItem"]

    with app.app_context():
        db.engine.dispose()
