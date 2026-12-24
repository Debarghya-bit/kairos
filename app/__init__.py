import ctypes
import hashlib
import os
import secrets
import shutil
import sys
import threading
from datetime import date
from pathlib import Path

from flask import Flask, g, request
from sqlalchemy import text

from windows import site_blocker

from .extensions import csrf, db, limiter, login_manager


_PLACEHOLDER_SECRETS = {"", "replace-with-a-long-random-value", "development-only-change-me", "change-me"}


def _env(name: str):
    """Read KAIROS_<name>, falling back to the pre-rename ROUTINE_<name>."""
    return os.environ.get(f"KAIROS_{name}") or os.environ.get(f"ROUTINE_{name}")


def default_data_dir() -> Path:
    """Return the persistent user data directory for desktop/frozen runs."""
    override = _env("DATA_DIR")
    if override:
        return Path(override).expanduser().resolve()
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        portable_db = exe_dir / "instance" / "productivity.db"
        if portable_db.exists():
            return exe_dir
    local_app_data = os.environ.get("LOCALAPPDATA")
    base = Path(local_app_data) if local_app_data else (Path.home() / "AppData" / "Local")
    data_dir = base / "Kairos"
    legacy = base / "Routine"  # the app's name before it became Kairos
    if not data_dir.exists() and legacy.exists():
        try:
            legacy.rename(data_dir)
        except OSError:
            return legacy  # still in use or locked: keep working from the old folder
    return data_dir


def _resolve_desktop_secret_key(instance_path: str) -> str:
    """Load or create a persistent per-install Flask SECRET_KEY (DPAPI-protected on Windows)."""
    inst_dir = Path(instance_path)
    inst_dir.mkdir(parents=True, exist_ok=True)
    key_file = inst_dir / ".secret.key.dpapi"
    if os.name == "nt":
        from .db_crypto import _atomic_write_bytes, _dpapi_protect, _dpapi_unprotect

        if key_file.exists():
            raw = _dpapi_unprotect(key_file.read_bytes()).decode("utf-8").strip()
            if raw:
                return raw
        new_secret = secrets.token_hex(32)
        _atomic_write_bytes(key_file, _dpapi_protect(new_secret.encode("utf-8")))
        return new_secret

    plain_file = inst_dir / ".secret.key"
    if plain_file.exists():
        raw = plain_file.read_text(encoding="utf-8").strip()
        if raw:
            return raw
    new_secret = secrets.token_hex(32)
    plain_file.write_text(new_secret, encoding="utf-8")
    return new_secret


def _backup_dir(instance_path: str) -> Path:
    """Where automatic backups go: Documents, so they outlive the app's own folder, or beside a custom or portable database."""
    data_dir = Path(instance_path).parent
    local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
    if os.name != "nt" or _env("DATA_DIR") or data_dir not in (local / "Kairos", local / "Routine"):
        return Path(instance_path) / "backups"
    documents = ctypes.create_unicode_buffer(260)
    ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, documents)  # CSIDL_PERSONAL; follows a move to OneDrive
    return Path(documents.value or Path.home() / "Documents") / "Kairos Backups"


def _static_version(folder: Path) -> str:
    """Changes whenever a static file does (path, size or modification time)."""
    digest = hashlib.sha256()
    for path in sorted(p for p in folder.rglob("*") if p.is_file()):
        info = path.stat()
        digest.update(f"{path.relative_to(folder).as_posix()}|{info.st_size}|{info.st_mtime_ns}\n".encode())
    return digest.hexdigest()[:12]


def create_app(test_config=None):
    is_frozen = getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS")
    if is_frozen:
        bundle_dir = Path(sys._MEIPASS)
        template_folder = str(bundle_dir / "templates")
        static_folder = str(bundle_dir / "static")
    else:
        template_folder = "../templates"
        static_folder = "../static"

    flask_kwargs = {
        "instance_relative_config": True,
        "template_folder": template_folder,
        "static_folder": static_folder,
    }
    is_desktop = is_frozen or _env("DESKTOP") == "1"
    if is_desktop or _env("DATA_DIR"):
        flask_kwargs["instance_path"] = str(default_data_dir() / "instance")
    if is_desktop:
        # The window may keep static files without asking again: a changed file changes the
        # version in every address. The scripts and styles refer to each other by relative
        # path, so they inherit it. The development server keeps checking on every load.
        static_dir = (Path(__file__).parent / static_folder).resolve()
        flask_kwargs["static_url_path"] = f"/static/{_static_version(static_dir)}"

    app = Flask(__name__, **flask_kwargs)
    if is_desktop:
        app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 365 * 24 * 3600
    Path(app.instance_path).mkdir(parents=True, exist_ok=True)

    is_production = os.environ.get("FLASK_ENV") == "production"
    is_testing = bool(test_config and test_config.get("TESTING"))
    secret = (test_config or {}).get("SECRET_KEY") or os.environ.get("SECRET_KEY")
    if secret in _PLACEHOLDER_SECRETS:
        secret = None
    if not secret and is_testing:
        secret = secrets.token_hex(32)
    if not secret:
        # Never fall back to a well-known key: anyone who knows it can forge a
        # session cookie for any account. Generate and keep a private random key
        # in the instance folder instead (never served, git-ignored).
        secret = _resolve_desktop_secret_key(app.instance_path)
    if is_production and os.environ.get("FLASK_DEBUG") == "1":
        raise RuntimeError("FLASK_DEBUG must be off when FLASK_ENV=production")
    app.config.from_mapping(
        SECRET_KEY=secret,
        SESSION_COOKIE_NAME="routine_session",
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        # Desktop/local runs are plain http://127.0.0.1; set SESSION_COOKIE_SECURE=1
        # when serving over HTTPS.
        SESSION_COOKIE_SECURE=os.environ.get("SESSION_COOKIE_SECURE") == "1",
        REMEMBER_COOKIE_HTTPONLY=True,
        REMEMBER_COOKIE_SAMESITE="Lax",
        MAX_CONTENT_LENGTH=256 * 1024 * 1024,  # above MAX_BACKUP_BYTES; every upload route has its own, lower limit
        SESSION_LIMITS=True,
        SQLALCHEMY_DATABASE_URI=os.environ.get("DATABASE_URL", "sqlite:///productivity.db"),
        SQLALCHEMY_TRACK_MODIFICATIONS=False,
        WTF_CSRF_TIME_LIMIT=None,
        RATELIMIT_STORAGE_URI=os.environ.get("RATELIMIT_STORAGE_URI", "memory://"),
        BACKUP_DIR=_backup_dir(app.instance_path),
        # Kairos serves this computer only: a web page that points its own domain at 127.0.0.1 is refused.
        # Set TRUSTED_HOSTS to a comma-separated list when serving it from anywhere else.
        TRUSTED_HOSTS=os.environ.get("TRUSTED_HOSTS", "127.0.0.1,localhost").split(","),
    )
    if test_config:
        app.config.update(test_config)

    db_uri = str(app.config.get("SQLALCHEMY_DATABASE_URI") or "")
    db_key = None
    if db_uri.startswith("sqlite:"):
        from .db_crypto import attach_engine_encryption, ensure_encrypted_sqlite, resolve_db_key, sqlcipher_dbapi

        db_key = resolve_db_key(app)
        ensure_encrypted_sqlite(app, db_key)
        engine_opts = dict(app.config.get("SQLALCHEMY_ENGINE_OPTIONS") or {})
        engine_opts.setdefault("module", sqlcipher_dbapi)
        # A large import holds the database for many seconds; other saves wait for it instead of failing after 5.
        engine_opts.setdefault("connect_args", {"timeout": 60})
        app.config["SQLALCHEMY_ENGINE_OPTIONS"] = engine_opts

    db.init_app(app)
    csrf.init_app(app)
    limiter.init_app(app)
    login_manager.init_app(app)
    login_manager.login_view = "auth.login"
    # The sign-in screen explains itself; a red "please log in" banner on every
    # launch read like an error.
    login_manager.login_message = None
    login_manager.session_protection = "basic"

    from .security import (
        account_scope,
        apply_security_headers,
        check_account_header,
        csp_nonce,
        purge_all_sessions,
        validate_request_session,
    )

    # One change at a time. Many changes look first and then write, so without this a double click could
    # fail, or make two notes for one day.
    turn = threading.Lock()

    @app.before_request
    def take_turn():
        if request.method not in ("GET", "HEAD", "OPTIONS"):
            turn.acquire()
            g.has_turn = True

    @app.teardown_request
    def end_turn(_error):
        if g.pop("has_turn", False):
            turn.release()

    app.before_request(validate_request_session)
    app.before_request(check_account_header)
    app.after_request(apply_security_headers)
    app.jinja_env.globals["csp_nonce"] = csp_nonce
    app.jinja_env.globals["account_scope"] = account_scope

    from .auth import bp as auth_bp
    from .backup import bp as backup_bp
    from .blocker import bp as blocker_bp, restore_file
    from .calendar_file import bp as calendar_file_bp
    from .cycle import bp as cycle_bp
    from .dashboard import bp as dashboard_bp
    from .focus import bp as focus_bp, close_open_sessions
    from .habits import bp as habits_bp
    from .notes import bp as notes_bp, migrate_notes_schema
    from .planner import bp as planner_bp
    from .projects import bp as projects_bp
    from .reminders import bp as reminders_bp
    from .reports import bp as reports_bp
    from .settings import bp as settings_bp
    from .stats import bp as stats_bp
    from .tasks import bp as tasks_bp

    app.register_blueprint(auth_bp)
    app.register_blueprint(notes_bp)
    app.register_blueprint(tasks_bp)
    app.register_blueprint(stats_bp)
    app.register_blueprint(cycle_bp)
    app.register_blueprint(dashboard_bp)
    app.register_blueprint(habits_bp)
    app.register_blueprint(backup_bp)
    app.register_blueprint(blocker_bp)
    app.register_blueprint(calendar_file_bp)
    app.register_blueprint(focus_bp)
    app.register_blueprint(planner_bp)
    app.register_blueprint(projects_bp)
    app.register_blueprint(reminders_bp)
    app.register_blueprint(reports_bp)
    app.register_blueprint(settings_bp)

    # A block that outlived the last run (power cut, or its helper was killed too).
    try:
        site_blocker.restore(restore_file(app))
    except OSError:
        app.logger.exception("Could not undo an old website block")

    with app.app_context():
        if db_key is not None:
            attach_engine_encryption(db.engine, db_key)
            _backup_before_upgrade(app, db_key)
        db.create_all()
        _migrate_task_columns()
        migrate_notes_schema()
        close_open_sessions()
        # Every start of the app begins signed out: sessions from a previous run
        # cannot be resumed without entering the password again.
        purge_all_sessions()
    return app


def _backup_before_upgrade(app, db_key):
    """Copy a database that is about to get new tables or columns, and check the copy. Without one, nothing is changed.

    To go back, quit Kairos and rename the copy to productivity.db.
    """
    from .db_crypto import resolve_sqlite_path, verify_encrypted_sqlite

    db_file = resolve_sqlite_path(app)
    have = {}
    for table, column in db.session.execute(text(
            "SELECT m.name, c.name FROM sqlite_schema m JOIN pragma_table_info(m.name) c WHERE m.type = 'table'")):
        have.setdefault(table, set()).add(column)
    db.session.remove()
    if db_file is None or "user" not in have:
        return
    if all({c.name for c in table.columns} <= have.get(table.name, set()) for table in db.metadata.sorted_tables):
        return
    copy = db_file.with_name(f"{db_file.name}.before-upgrade-{date.today().isoformat()}.bak")
    if not copy.exists():
        partial = copy.with_suffix(".tmp")
        shutil.copy2(db_file, partial)
        verify_encrypted_sqlite(partial, db_key)
        os.replace(partial, copy)
    for old in sorted(db_file.parent.glob(f"{db_file.name}.before-upgrade-*.bak"))[:-3]:
        old.unlink()


def _migrate_task_columns():
    """Preserve existing SQLite task data while adding calendar/time columns."""
    columns = {row[1] for row in db.session.execute(text("PRAGMA table_info(task)"))}
    if not columns:
        return
    if "date" not in columns:
        db.session.execute(text("ALTER TABLE task ADD COLUMN date DATE"))
    if "date_str" in columns:
        db.session.execute(
            text("UPDATE task SET date = date(date_str) WHERE date IS NULL AND date_str IS NOT NULL")
        )
        for idx_row in db.session.execute(text("PRAGMA index_list(task)")).fetchall():
            idx_name = idx_row[1]
            idx_cols = [c[2] for c in db.session.execute(text(f'PRAGMA index_info("{idx_name}")')).fetchall()]
            if "date_str" in idx_cols:
                db.session.execute(text(f'DROP INDEX IF EXISTS "{idx_name}"'))
        db.session.execute(text("ALTER TABLE task DROP COLUMN date_str"))
    migrations = [
        ("start_time", "ALTER TABLE task ADD COLUMN start_time VARCHAR(5)"),
        ("end_time", "ALTER TABLE task ADD COLUMN end_time VARCHAR(5)"),
        ("all_day", "ALTER TABLE task ADD COLUMN all_day BOOLEAN NOT NULL DEFAULT 1"),
        ("description", "ALTER TABLE task ADD COLUMN description TEXT NOT NULL DEFAULT ''"),
        ("color", "ALTER TABLE task ADD COLUMN color VARCHAR(20) NOT NULL DEFAULT ''"),
        ("reminders", "ALTER TABLE task ADD COLUMN reminders TEXT NOT NULL DEFAULT '[]'"),
        ("recurrence", "ALTER TABLE task ADD COLUMN recurrence VARCHAR(10) NOT NULL DEFAULT ''"),
        ("repeat_day", "ALTER TABLE task ADD COLUMN repeat_day INTEGER"),
        ("subtasks", "ALTER TABLE task ADD COLUMN subtasks TEXT NOT NULL DEFAULT '[]'"),
        ("note_id", "ALTER TABLE task ADD COLUMN note_id INTEGER REFERENCES note(id) ON DELETE SET NULL"),
        ("kind", "ALTER TABLE task ADD COLUMN kind VARCHAR(5) NOT NULL DEFAULT 'task'"),
        ("deadline", "ALTER TABLE task ADD COLUMN deadline DATE"),
        ("earliest", "ALTER TABLE task ADD COLUMN earliest DATE"),
        ("estimate", "ALTER TABLE task ADD COLUMN estimate INTEGER"),
        ("pinned", "ALTER TABLE task ADD COLUMN pinned BOOLEAN NOT NULL DEFAULT 0"),
        ("project_id", "ALTER TABLE task ADD COLUMN project_id INTEGER REFERENCES project(id) ON DELETE SET NULL"),
        ("after_id", "ALTER TABLE task ADD COLUMN after_id INTEGER REFERENCES task(id) ON DELETE SET NULL"),
        ("ref_note_id", "ALTER TABLE task ADD COLUMN ref_note_id INTEGER REFERENCES note(id) ON DELETE SET NULL"),
        ("sessions", "ALTER TABLE task ADD COLUMN sessions TEXT NOT NULL DEFAULT '[]'"),
        ("repeat_rule", "ALTER TABLE task ADD COLUMN repeat_rule TEXT NOT NULL DEFAULT '{}'"),
        ("created_at", "ALTER TABLE task ADD COLUMN created_at DATETIME"),
        ("completed_at", "ALTER TABLE task ADD COLUMN completed_at DATETIME"),
    ]
    for col_name, ddl in migrations:
        if col_name not in columns:
            db.session.execute(text(ddl))
    db.session.execute(text("CREATE INDEX IF NOT EXISTS ix_task_user_date ON task (user_id, date)"))
    for column in ("note_id", "project_id", "after_id", "ref_note_id"):
        db.session.execute(text(f"CREATE INDEX IF NOT EXISTS ix_task_{column} ON task ({column})"))
    user_columns = {row[1] for row in db.session.execute(text('PRAGMA table_info("user")'))}
    for col_name, ddl in [
        ("gender", 'ALTER TABLE "user" ADD COLUMN gender VARCHAR(10)'),
        ("cycle_len", 'ALTER TABLE "user" ADD COLUMN cycle_len INTEGER'),
        ("period_len", 'ALTER TABLE "user" ADD COLUMN period_len INTEGER'),
        ("blocked_sites", 'ALTER TABLE "user" ADD COLUMN blocked_sites TEXT NOT NULL DEFAULT \'\''),
        ("auto_backup_key", 'ALTER TABLE "user" ADD COLUMN auto_backup_key BLOB'),
        ("auto_backup_on", 'ALTER TABLE "user" ADD COLUMN auto_backup_on BOOLEAN NOT NULL DEFAULT 0'),
        ("settings", 'ALTER TABLE "user" ADD COLUMN settings TEXT NOT NULL DEFAULT \'{}\''),
    ]:
        if user_columns and col_name not in user_columns:
            db.session.execute(text(ddl))
    habit_columns = {row[1] for row in db.session.execute(text("PRAGMA table_info(habit)"))}
    for col_name, ddl in [
        ("project_id", "ALTER TABLE habit ADD COLUMN project_id INTEGER REFERENCES project(id) ON DELETE SET NULL"),
        ("at_time", "ALTER TABLE habit ADD COLUMN at_time VARCHAR(5)"),
        ("minutes", "ALTER TABLE habit ADD COLUMN minutes INTEGER"),
        ("focus_goal", "ALTER TABLE habit ADD COLUMN focus_goal INTEGER"),
    ]:
        if habit_columns and col_name not in habit_columns:
            db.session.execute(text(ddl))
    db.session.commit()
