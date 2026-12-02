from functools import lru_cache
from time import monotonic

from flask import Blueprint, current_app, jsonify, request
from flask_login import login_required
from ytmusicapi import YTMusic

bp = Blueprint("music", __name__, url_prefix="/api/music")
_client = None
_cache = {}
CACHE_SECONDS = 600


def _ytmusic():
    global _client
    if _client is None:
        _client = YTMusic()
    return _client


def _thumbnail(item):
    thumbs = item.get("thumbnails") or []
    url = (thumbs[-1] if thumbs else {}).get("url", "")
    if "googleusercontent" in url and "=" in url:
        return f"{url.rsplit('=', 1)[0]}=w544-h544-l90-rj"
    return url


def _normalise(item):
    video_id = item.get("videoId")
    if not video_id:
        return None
    artists = ", ".join(artist.get("name", "") for artist in item.get("artists", []) if artist.get("name"))
    return {"id": video_id, "title": item.get("title", "Untitled track"), "artist": artists or "Unknown artist",
            "album": (item.get("album") or {}).get("name", ""), "duration": item.get("duration", ""),
            "seconds": item.get("duration_seconds") or 0, "thumb": _thumbnail(item)}


@bp.route("/search")
@login_required
def search():
    query = (request.args.get("q") or "").strip()[:100]
    if not query:
        return jsonify({"results": [], "error": "Enter a song or artist to search."}), 400
    key = query.lower()
    cached = _cache.get(key)
    if cached and monotonic() - cached[0] < CACHE_SECONDS:
        return jsonify({"results": cached[1]})
    try:
        results = [track for item in _ytmusic().search(query, filter="songs", limit=10) if (track := _normalise(item))][:10]
    except Exception:
        current_app.logger.exception("YouTube Music search failed")
        return jsonify({"results": [], "error": "Music search is unavailable right now."}), 503
    _cache[key] = (monotonic(), results)
    return jsonify({"results": results})


@bp.route("/suggest")
@login_required
def suggest():
    query = (request.args.get("q") or "").strip()[:100]
    if not query:
        return jsonify({"suggestions": []})
    try:
        return jsonify({"suggestions": _ytmusic().get_search_suggestions(query)[:6]})
    except Exception:
        return jsonify({"suggestions": []})
