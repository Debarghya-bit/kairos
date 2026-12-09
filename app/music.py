import threading
from collections import OrderedDict
from time import monotonic

from flask import Blueprint, current_app, jsonify, request
from flask_login import login_required
from ytmusicapi import YTMusic

from .extensions import limiter

bp = Blueprint("music", __name__, url_prefix="/api/music")
CACHE_SECONDS = 600
CACHE_MAX_ENTRIES = 256

_client = None
_client_lock = threading.Lock()


class _TTLCache:
    """Small thread-safe LRU cache with expiry, so memory stays bounded."""

    def __init__(self, max_entries, ttl):
        self._data = OrderedDict()
        self._lock = threading.Lock()
        self._max = max_entries
        self._ttl = ttl

    def get(self, key):
        with self._lock:
            hit = self._data.get(key)
            if not hit:
                return None
            if monotonic() - hit[0] >= self._ttl:
                del self._data[key]
                return None
            self._data.move_to_end(key)
            return hit[1]

    def set(self, key, value):
        with self._lock:
            self._data[key] = (monotonic(), value)
            self._data.move_to_end(key)
            while len(self._data) > self._max:
                self._data.popitem(last=False)


_search_cache = _TTLCache(CACHE_MAX_ENTRIES, CACHE_SECONDS)
_suggest_cache = _TTLCache(CACHE_MAX_ENTRIES, CACHE_SECONDS)


def _ytmusic():
    global _client
    if _client is None:
        with _client_lock:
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
    artists = ", ".join(artist.get("name", "") for artist in item.get("artists") or [] if artist.get("name"))
    return {"id": video_id, "title": item.get("title", "Untitled track"), "artist": artists or "Unknown artist",
            "album": (item.get("album") or {}).get("name", ""), "duration": item.get("duration", ""),
            "seconds": item.get("duration_seconds") or 0, "thumb": _thumbnail(item)}


@bp.route("/search")
@login_required
@limiter.limit("60 per minute")
def search():
    query = (request.args.get("q") or "").strip()[:100]
    if not query:
        return jsonify({"results": [], "error": "Enter a song or artist to search."}), 400
    key = query.lower()
    cached = _search_cache.get(key)
    if cached is not None:
        return jsonify({"results": cached})
    try:
        results = [track for item in _ytmusic().search(query, filter="songs", limit=10) if (track := _normalise(item))][:10]
    except Exception:
        current_app.logger.exception("YouTube Music search failed")
        return jsonify({"results": [], "error": "Music search is unavailable right now."}), 503
    _search_cache.set(key, results)
    return jsonify({"results": results})


@bp.route("/suggest")
@login_required
@limiter.limit("120 per minute")
def suggest():
    query = (request.args.get("q") or "").strip()[:100]
    if not query:
        return jsonify({"suggestions": []})
    key = query.lower()
    cached = _suggest_cache.get(key)
    if cached is not None:
        return jsonify({"suggestions": cached})
    try:
        suggestions = _ytmusic().get_search_suggestions(query)[:6]
    except Exception:
        return jsonify({"suggestions": []})
    _suggest_cache.set(key, suggestions)
    return jsonify({"suggestions": suggestions})
