import os
from pathlib import Path

from flask import Flask
from sqlalchemy import text

from .extensions import csrf, db, limiter, login_manager


def create_app(test_config=None):
    app = Flask(__name__, instance_relative_config=True, template_folder="../templates", static_folder="../static")
    is_production = os.environ.get("FLASK_ENV") == "production"
    secret = os.environ.get("SECRET_KEY")
    if is_production and not secret:
        raise RuntimeError("SECRET_KEY must be set when FLASK_ENV=production")
    app.config.from_mapping(
        SECRET_KEY=secret or "development-only-change-me",
        SQLALCHEMY_DATABASE_URI=os.environ.get("DATABASE_URL", "sqlite:///productivity.db"),
        SQLALCHEMY_TRACK_MODIFICATIONS=False,
        WTF_CSRF_TIME_LIMIT=None,
        RATELIMIT_STORAGE_URI=os.environ.get("RATELIMIT_STORAGE_URI", "memory://"),
    )
    if test_config:
        app.config.update(test_config)

    Path(app.instance_path).mkdir(parents=True, exist_ok=True)
    db.init_app(app)
    csrf.init_app(app)
    limiter.init_app(app)
    login_manager.init_app(app)
    login_manager.login_view = "auth.login"
    login_manager.login_message_category = "error"

    from .auth import bp as auth_bp
    from .music import bp as music_bp
    from .notes import bp as notes_bp
    from .stats import bp as stats_bp
    from .tasks import bp as tasks_bp

    app.register_blueprint(auth_bp)
    app.register_blueprint(notes_bp)
    app.register_blueprint(tasks_bp)
    app.register_blueprint(stats_bp)
    app.register_blueprint(music_bp)

    with app.app_context():
        db.create_all()
        _migrate_task_columns()
    return app


def _migrate_task_columns():
    """Preserve existing SQLite task data while adding calendar/time columns."""
    columns = {row[1] for row in db.session.execute(text("PRAGMA table_info(task)"))}
    if not columns:
        return
    changed = False
    if "date" not in columns:
        db.session.execute(text("ALTER TABLE task ADD COLUMN date DATE"))
        changed = True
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
        changed = True
    migrations = [
        ("start_time", "ALTER TABLE task ADD COLUMN start_time VARCHAR(5)"),
        ("end_time", "ALTER TABLE task ADD COLUMN end_time VARCHAR(5)"),
        ("all_day", "ALTER TABLE task ADD COLUMN all_day BOOLEAN NOT NULL DEFAULT 1"),
        ("description", "ALTER TABLE task ADD COLUMN description TEXT NOT NULL DEFAULT ''"),
        ("color", "ALTER TABLE task ADD COLUMN color VARCHAR(20) NOT NULL DEFAULT ''"),
    ]
    for col_name, ddl in migrations:
        if col_name not in columns:
            db.session.execute(text(ddl))
            changed = True
    if changed:
        db.session.commit()
