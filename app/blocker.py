import re
from pathlib import Path
from urllib.parse import urlsplit

from flask import Blueprint, current_app, jsonify
from flask_login import current_user, login_required

from windows import site_blocker

from .extensions import db, json_body

bp = Blueprint("blocker", __name__, url_prefix="/api/blocker")
MAX_SITES = 200
MAX_MINUTES = 24 * 60
# A dotted name ending in a letter-led label, so "localhost" and IP addresses can never be blocked.
_DOMAIN = re.compile(r"(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])")


def restore_file(app):
    return Path(app.instance_path) / "blocker-restore.json"


def clean_sites(values):
    """Turn typed addresses into bare domains: 'https://www.YouTube.com/feed' -> 'youtube.com'."""
    if not isinstance(values, list):
        raise ValueError("The list of websites is damaged.")
    sites = []
    for value in values:
        text = str(value).strip()
        if not text:
            continue
        try:
            host = urlsplit(text if "://" in text else f"//{text}").hostname or ""
            host = host.rstrip(".").removeprefix("www.").encode("idna").decode("ascii")
        except ValueError:
            host = ""
        if not _DOMAIN.fullmatch(host):
            raise ValueError(f"“{text[:60]}” is not a website address. Use something like youtube.com.")
        if host not in sites:
            sites.append(host)
    if len(sites) > MAX_SITES:
        raise ValueError(f"You can block up to {MAX_SITES} websites.")
    return sites


def _state():
    return jsonify({"sites": current_user.blocked_sites.split(), **site_blocker.status()})


@bp.route("", methods=["GET"])
@login_required
def state():
    return _state()


@bp.route("/start", methods=["POST"])
@login_required
def start():
    data = json_body()
    minutes = data.get("minutes")
    if minutes is not None and (type(minutes) is not int or not 1 <= minutes <= MAX_MINUTES):
        return jsonify({"error": f"Enter 1 to {MAX_MINUTES} minutes, or leave the timer empty."}), 400
    try:
        sites = clean_sites(data.get("sites"))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    if not sites:
        return jsonify({"error": "Add at least one website to block."}), 400
    current_user.blocked_sites = "\n".join(sites)
    db.session.commit()
    return _change(lambda: site_blocker.start(sites, minutes, restore_file(current_app)))


def _change(action):
    try:
        action()
    except site_blocker.BlockerError as exc:
        return jsonify({"error": str(exc)}), 409
    except OSError:
        current_app.logger.exception("Website blocking could not change the Windows setting")
        return jsonify({"error": "Windows did not accept the change, so blocking is off."}), 500
    return _state()


@bp.route("/pause", methods=["POST"])
@login_required
def pause():
    return _change(site_blocker.pause)


@bp.route("/resume", methods=["POST"])
@login_required
def resume():
    return _change(site_blocker.resume)


@bp.route("/stop", methods=["POST"])
@login_required
def stop():
    return _change(site_blocker.stop)
