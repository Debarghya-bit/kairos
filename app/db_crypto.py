"""Full-database SQLCipher encryption and Windows DPAPI key management."""

import ctypes
import ctypes.wintypes as wintypes
import os
import re
import secrets
import shutil
import tempfile
from pathlib import Path

import sqlcipher3.dbapi2 as sqlcipher_dbapi
from sqlalchemy import event

SQLITE_HEADER = b"SQLite format 3\x00"
# Never change: existing databases are keyed with this (it predates the Kairos name).
_DPAPI_ENTROPY = b"RoutineProductivityApp-SQLCipher-v1"
_CRYPTPROTECT_UI_FORBIDDEN = 0x01
_HEX_KEY_RE = re.compile(r"^[0-9a-fA-F]{64}$")
_X_HEX_KEY_RE = re.compile(r"^x'([0-9a-fA-F]{64})'$")


class _DATA_BLOB(ctypes.Structure):
    _fields_ = [
        ("cbData", wintypes.DWORD),
        ("pbData", ctypes.POINTER(ctypes.c_ubyte)),
    ]


def _make_blob(data: bytes):
    if not data:
        return _DATA_BLOB(0, None), None
    buf = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    return _DATA_BLOB(len(data), buf), buf


def _dpapi_protect(plaintext: bytes) -> bytes:
    if os.name != "nt":
        raise RuntimeError("Windows DPAPI is only available on Windows.")
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32

    in_blob, _in_buf = _make_blob(plaintext)
    entropy_blob, _ent_buf = _make_blob(_DPAPI_ENTROPY)
    out_blob = _DATA_BLOB()

    ok = crypt32.CryptProtectData(
        ctypes.byref(in_blob),
        "RoutineDBKey",
        ctypes.byref(entropy_blob),
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        raise ctypes.WinError()
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        kernel32.LocalFree(out_blob.pbData)


def _dpapi_unprotect(ciphertext: bytes) -> bytes:
    if os.name != "nt":
        raise RuntimeError("Windows DPAPI is only available on Windows.")
    crypt32 = ctypes.windll.crypt32
    kernel32 = ctypes.windll.kernel32

    in_blob, _in_buf = _make_blob(ciphertext)
    entropy_blob, _ent_buf = _make_blob(_DPAPI_ENTROPY)
    out_blob = _DATA_BLOB()

    ok = crypt32.CryptUnprotectData(
        ctypes.byref(in_blob),
        None,
        ctypes.byref(entropy_blob),
        None,
        None,
        _CRYPTPROTECT_UI_FORBIDDEN,
        ctypes.byref(out_blob),
    )
    if not ok:
        raise RuntimeError(
            "Unable to decrypt database key via Windows DPAPI. "
            "Run under the Windows user account that created the database or set DB_ENCRYPTION_KEY."
        )
    try:
        return ctypes.string_at(out_blob.pbData, out_blob.cbData)
    finally:
        kernel32.LocalFree(out_blob.pbData)


def resolve_sqlite_path(app) -> Path | None:
    """Return the filesystem Path for a file-backed SQLite URI, or None for memory/non-SQLite."""
    uri = str(app.config.get("SQLALCHEMY_DATABASE_URI") or "")
    if not uri.startswith("sqlite:///"):
        return None
    raw_path = uri[len("sqlite:///") :].split("?", 1)[0]
    if not raw_path or raw_path == ":memory:" or raw_path.startswith("file::memory:"):
        return None
    db_file = Path(raw_path)
    if not db_file.is_absolute():
        db_file = Path(app.instance_path) / db_file
    return db_file


def _is_within(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def _default_key_file(app, db_file: Path) -> Path:
    configured = app.config.get("DB_KEY_FILE") or os.environ.get("DB_KEY_FILE")
    if configured:
        return Path(configured)
    instance_dir = Path(app.instance_path)
    # Keep temporary test databases isolated from the real instance key file.
    if app.config.get("TESTING") and not _is_within(db_file, instance_dir):
        return db_file.with_name(f".{db_file.name}.key.dpapi")
    return instance_dir / ".db.key.dpapi"


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f"{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def resolve_db_key(app) -> str:
    """Obtain or provision the database encryption key for this app."""
    explicit = app.config.get("DB_ENCRYPTION_KEY") or os.environ.get("DB_ENCRYPTION_KEY")
    if explicit:
        if "\x00" in str(explicit):
            raise ValueError("DB_ENCRYPTION_KEY cannot contain NUL bytes.")
        return str(explicit)

    cached = app.extensions.get("db_crypto_key")
    if cached:
        return cached

    db_file = resolve_sqlite_path(app)
    if db_file is None:
        ephemeral = secrets.token_hex(32)
        app.extensions["db_crypto_key"] = ephemeral
        return ephemeral

    key_file = _default_key_file(app, db_file)
    if os.name == "nt":
        if key_file.exists():
            raw = _dpapi_unprotect(key_file.read_bytes()).decode("utf-8").strip()
            if not raw:
                raise RuntimeError(f"Decrypted key in {key_file} is empty.")
            app.extensions["db_crypto_key"] = raw
            return raw

        new_key = secrets.token_hex(32)
        _atomic_write_bytes(key_file, _dpapi_protect(new_key.encode("utf-8")))
        app.extensions["db_crypto_key"] = new_key
        return new_key

    # POSIX fallback when running outside Windows without DB_ENCRYPTION_KEY.
    if os.environ.get("FLASK_ENV") == "production":
        raise RuntimeError("DB_ENCRYPTION_KEY must be set in production on non-Windows hosts.")
    if key_file.exists():
        raw = key_file.read_text(encoding="utf-8").strip()
        app.extensions["db_crypto_key"] = raw
        return raw
    new_key = secrets.token_hex(32)
    _atomic_write_bytes(key_file, new_key.encode("utf-8"))
    try:
        os.chmod(key_file, 0o600)
    except OSError:
        pass
    app.extensions["db_crypto_key"] = new_key
    return new_key


def format_sqlcipher_key_literal(secret: str) -> str:
    """Format a key string as a raw SQLCipher hex key (x'...') or passphrase."""
    if _HEX_KEY_RE.match(secret):
        return f"x'{secret.lower()}'"
    match = _X_HEX_KEY_RE.match(secret)
    if match:
        return f"x'{match.group(1).lower()}'"
    return secret


def _pragma_key_sql(secret: str) -> str:
    formatted = format_sqlcipher_key_literal(secret)
    if formatted.startswith("x'") and formatted.endswith("'"):
        return f'PRAGMA key = "{formatted}"'
    escaped = formatted.replace("'", "''")
    return f"PRAGMA key = '{escaped}'"


def apply_sqlcipher_pragmas(dbapi_connection, db_key: str) -> None:
    """Configure key and security pragmas on a fresh sqlcipher3 connection."""
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute(_pragma_key_sql(db_key))
        cursor.execute("PRAGMA foreign_keys = ON")
    finally:
        cursor.close()


def is_plaintext_sqlite(db_file: Path) -> bool:
    if not db_file.exists() or db_file.stat().st_size < len(SQLITE_HEADER):
        return False
    with db_file.open("rb") as fh:
        return fh.read(len(SQLITE_HEADER)) == SQLITE_HEADER


def secure_delete_file(path: Path) -> None:
    """Overwrite file contents with zeros before unlinking."""
    if not path.exists() or not path.is_file():
        return
    size = path.stat().st_size
    if size > 0:
        with path.open("r+b") as fh:
            fh.seek(0)
            chunk = b"\x00" * min(size, 65536)
            remaining = size
            while remaining > 0:
                to_write = min(remaining, len(chunk))
                fh.write(chunk[:to_write])
                remaining -= to_write
            fh.flush()
            os.fsync(fh.fileno())
    path.unlink(missing_ok=True)


def _remove_sqlite_sidecars(db_file: Path) -> None:
    for suffix in ("-wal", "-shm", "-journal"):
        sidecar = db_file.with_name(f"{db_file.name}{suffix}")
        secure_delete_file(sidecar)


def encrypt_plaintext_sqlite(db_file: Path, db_key: str, copy_fn=None) -> None:
    """Convert an existing plaintext SQLite file in-place to an encrypted SQLCipher database."""
    copy_impl = copy_fn or shutil.copy2
    fd, tmp_bak_name = tempfile.mkstemp(prefix=f"{db_file.name}.", suffix=".plain.bak", dir=str(db_file.parent))
    os.close(fd)
    tmp_bak = Path(tmp_bak_name)

    enc_fd, tmp_enc_name = tempfile.mkstemp(prefix=f"{db_file.name}.", suffix=".enc.tmp", dir=str(db_file.parent))
    os.close(enc_fd)
    tmp_enc = Path(tmp_enc_name)
    # sqlcipher_export expects a fresh target path; remove the empty placeholder first.
    tmp_enc.unlink(missing_ok=True)

    try:
        # Take a backup first (respects tests patching app.notes.migrate.shutil.copy2).
        copy_impl(db_file, tmp_bak)

        key_param = format_sqlcipher_key_literal(db_key)
        src_conn = sqlcipher_dbapi.connect(str(db_file))
        try:
            # Flush any WAL frames into the main file before exporting.
            try:
                src_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            except sqlcipher_dbapi.Error:
                pass
            src_conn.execute("ATTACH DATABASE ? AS encrypted KEY ?", (str(tmp_enc), key_param))
            src_conn.execute("SELECT sqlcipher_export('encrypted')")
            src_conn.execute("DETACH DATABASE encrypted")
        finally:
            src_conn.close()

        # Verify the newly encrypted file opens and passes integrity check.
        verify_conn = sqlcipher_dbapi.connect(str(tmp_enc))
        try:
            apply_sqlcipher_pragmas(verify_conn, db_key)
            status = verify_conn.execute("PRAGMA integrity_check").fetchone()
            if not status or status[0] != "ok":
                raise RuntimeError(f"Encrypted database integrity check failed: {status}")
        finally:
            verify_conn.close()

        os.replace(tmp_enc, db_file)
        _remove_sqlite_sidecars(db_file)
    finally:
        tmp_enc.unlink(missing_ok=True)
        secure_delete_file(tmp_bak)


def verify_encrypted_sqlite(db_file: Path, db_key: str) -> None:
    """Confirm an existing non-empty encrypted database can be opened with db_key."""
    if not db_file.exists() or db_file.stat().st_size == 0:
        return
    conn = sqlcipher_dbapi.connect(str(db_file))
    try:
        apply_sqlcipher_pragmas(conn, db_key)
        conn.execute("SELECT count(*) FROM sqlite_schema").fetchone()
    except sqlcipher_dbapi.DatabaseError as exc:
        raise RuntimeError(
            f"Cannot unlock encrypted database '{db_file}'. "
            "Verify DB_ENCRYPTION_KEY or Windows DPAPI key file."
        ) from exc
    finally:
        conn.close()


def ensure_encrypted_sqlite(app, db_key: str) -> None:
    """Ensure any existing file-backed SQLite database is encrypted and unlockable."""
    db_file = resolve_sqlite_path(app)
    if db_file is None or not db_file.exists() or db_file.stat().st_size == 0:
        return
    if is_plaintext_sqlite(db_file):
        from .notes import migrate as notes_migrate

        encrypt_plaintext_sqlite(db_file, db_key, copy_fn=notes_migrate.shutil.copy2)
    else:
        verify_encrypted_sqlite(db_file, db_key)


def attach_engine_encryption(engine, db_key: str) -> None:
    """Attach a per-engine SQLAlchemy connect listener that unlocks SQLCipher."""

    @event.listens_for(engine, "connect")
    def _on_connect(dbapi_connection, _connection_record):
        apply_sqlcipher_pragmas(dbapi_connection, db_key)
        # SQLite's own lower() only knows ASCII, so "École" never matched "école".
        dbapi_connection.create_function("lower", 1, lambda s: s.lower() if isinstance(s, str) else s)
