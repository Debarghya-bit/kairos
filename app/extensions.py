from flask_limiter import Limiter
from flask_limiter.util import get_remote_address
from flask_login import LoginManager
from flask_sqlalchemy import SQLAlchemy
from flask_wtf.csrf import CSRFProtect

db = SQLAlchemy()
csrf = CSRFProtect()
login_manager = LoginManager()
# No global default: a blanket "240 per hour" throttled normal use of the JSON API
# (page load + autosave easily exceeds it). Sensitive routes set explicit limits.
limiter = Limiter(key_func=get_remote_address)
