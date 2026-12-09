"""Test helper: sign a test client in through a real server-side session."""

import secrets

from app.extensions import db
from app.models import AuthSession
from app.security import SESSION_TOKEN_KEY, _hash_token, utcnow


def login_as(app, client, user_id):
    token = secrets.token_urlsafe(32)
    with app.app_context():
        now = utcnow()
        db.session.add(AuthSession(token_hash=_hash_token(token), user_id=int(user_id), created_at=now, last_seen=now))
        db.session.commit()
    with client.session_transaction() as sess:
        sess["_user_id"] = str(user_id)
        sess[SESSION_TOKEN_KEY] = token
