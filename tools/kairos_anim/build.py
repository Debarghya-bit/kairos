"""Render Kairos's animated logo and wordmark with manim.

This is a build-time tool: the app never imports manim. It renders every
animation frame by frame, packs the frames into WebP sprite sheets and writes

    static/anim/*.webp          one sprite sheet per animation
    static/anim/manifest.json   frame size, grid and alignment box per sheet
    build_assets/kairos.ico     the Windows app icon

Run it from the repository root with the manim environment:

    py -3.13 -m venv .venv-manim
    .venv-manim\\Scripts\\python -m pip install -r requirements-anim.txt
    .venv-manim\\Scripts\\python tools\\kairos_anim\\build.py

The wordmark is rendered white on transparent and used as a CSS mask, so it
takes the theme's text colour. The logo keeps its brand colours.
"""

from __future__ import annotations

import json
import math
import sys
import tempfile
from pathlib import Path

import manimpango
import numpy as np
from PIL import Image, ImageFont

from manim import (
    DEGREES,
    Arc,
    Circle,
    Dot,
    Line,
    CapStyleType,
    RoundedRectangle,
    Scene,
    Text,
    UpdateFromAlphaFunc,
    VGroup,
    config,
    linear,
    tempconfig,
)
from manim.renderer.cairo_renderer import CairoRenderer
from manim.scene.scene_file_writer import SceneFileWriter

ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = ROOT / "static" / "anim"
FONT_DIR = ROOT / "static" / "fonts"
ICON_PATH = ROOT / "build_assets" / "kairos.ico"
FPS = 30

# Brand colours (keep in step with static/img/kairos.svg).
TILE = "#16130E"
GOLD = "#E8B04B"
GOLD_LIGHT = "#F7D58A"


# --------------------------------------------------------------------------
# Frame capture: keep manim's rendered frames in memory instead of encoding a
# video, so no ffmpeg or LaTeX is needed.
# --------------------------------------------------------------------------
_frames: list[np.ndarray] = []


def _add_frame(self, frame, num_frames=1):
    if self.skip_animations:
        return
    self.time += num_frames / config.frame_rate
    _frames.extend([np.array(frame)] * num_frames)


CairoRenderer.add_frame = _add_frame
for _name in (
    "begin_animation", "end_animation", "finish", "open_partial_movie_stream",
    "close_partial_movie_stream", "combine_to_movie", "combine_to_section_videos",
    "save_final_image", "print_file_ready_message",
):
    if hasattr(SceneFileWriter, _name):
        setattr(SceneFileWriter, _name, lambda self, *a, **k: None)


def capture(construct, px_w: int, px_h: int, units_w: float, units_h: float) -> list[np.ndarray]:
    """Run ``construct(scene)`` in a transparent scene and return its RGBA frames."""
    scene_cls = type("KairosScene", (Scene,), {"construct": lambda self: construct(self)})
    _frames.clear()
    with tempfile.TemporaryDirectory() as media, tempconfig({
        "pixel_width": px_w, "pixel_height": px_h,
        "frame_width": units_w, "frame_height": units_h,
        "frame_rate": FPS, "transparent": True, "background_opacity": 0,
        "disable_caching": True, "media_dir": media,
        "verbosity": "WARNING", "progress_bar": "none",
    }):
        scene_cls().render()
    return [_unpremultiply(f) for f in _frames]


def _unpremultiply(frame: np.ndarray) -> np.ndarray:
    """Cairo hands back premultiplied colour; WebP and CSS expect straight alpha."""
    rgba = frame.astype(np.float32)
    alpha = rgba[..., 3:4]
    rgb = np.where(alpha > 0, np.clip(rgba[..., :3] * 255.0 / np.maximum(alpha, 1), 0, 255), 0)
    return np.concatenate([rgb, alpha], axis=-1).round().astype(np.uint8)


def play_pose(scene: Scene, group, pose, duration: float):
    """Animate ``group`` by calling ``pose(group, rest, t)`` for t in [0, 1].

    Every animation starts and ends on the resting drawing, so a sprite can
    be swapped in for the real element without a visible jump.
    """
    rest = group.copy()

    def update(mob, alpha):
        mob.become(rest)
        pose(mob, rest, alpha)

    scene.add(group)
    scene.play(UpdateFromAlphaFunc(group, update, rate_func=linear, run_time=duration))
    group.become(rest)
    scene.wait(1 / FPS)


# --------------------------------------------------------------------------
# Easing helpers
# --------------------------------------------------------------------------
def clamp01(x):
    return max(0.0, min(1.0, x))


def window(t, start, length):
    return clamp01((t - start) / length)


def smooth(u):
    return u * u * (3 - 2 * u)


def ease_out_cubic(u):
    return 1 - (1 - u) ** 3


def ease_in_out(u):
    return 4 * u ** 3 if u < 0.5 else 1 - (-2 * u + 2) ** 3 / 2


def ease_out_back(u, s=1.7):
    u -= 1
    return 1 + (s + 1) * u ** 3 + s * u ** 2


def bump(t, start, length):
    """0 → 1 → 0 over the window, smooth at both ends."""
    u = window(t, start, length)
    return math.sin(math.pi * u) ** 2 if 0 < u < 1 else 0.0


def keyframes(t, frames):
    """Interpolate tuples of values between (time, values) keyframes with smoothstep."""
    if t <= frames[0][0]:
        return frames[0][1]
    for (t0, v0), (t1, v1) in zip(frames, frames[1:]):
        if t <= t1:
            u = smooth((t - t0) / (t1 - t0))
            return tuple(a + (b - a) * u for a, b in zip(v0, v1))
    return frames[-1][1]


def redraw(mob, rest, u, erase_until=0.45):
    """Erase a stroke from its start, then draw it back in from the start."""
    if u <= 0 or u >= 1:
        return
    if u < erase_until:
        mob.pointwise_become_partial(rest, ease_in_out(u / erase_until), 1)
    else:
        mob.pointwise_become_partial(rest, 0, max(1e-3, ease_out_cubic((u - erase_until) / (1 - erase_until))))


def scale_about_center(mob, factor):
    mob.scale(factor, about_point=mob.get_center())


# --------------------------------------------------------------------------
# Logo: an open clock ring, a hand, and the gold "moment" dot in the gap.
# Geometry in tile units (tile = 7 units, matching the 140-unit SVG / 20).
# --------------------------------------------------------------------------
LOGO_TILE = 7.0
LOGO_FRAME = 8.0
HAND_ANGLE = 60 * DEGREES


def polar(r, angle):
    return np.array([r * math.cos(angle), r * math.sin(angle), 0.0])


def build_logo():
    tile = RoundedRectangle(width=LOGO_TILE, height=LOGO_TILE, corner_radius=1.6, stroke_width=0)
    tile.set_fill(TILE, opacity=1)
    ring = Arc(radius=2.0, start_angle=30 * DEGREES, angle=-300 * DEGREES, stroke_color=GOLD, stroke_width=35)
    hand = Line(np.zeros(3), polar(1.39, HAND_ANGLE), stroke_color=GOLD, stroke_width=35)
    hub = Dot(radius=0.3, color=GOLD)
    moment = Dot(point=polar(2.0, HAND_ANGLE), radius=0.35, color=GOLD_LIGHT)
    ripple = Circle(radius=0.35, stroke_color=GOLD_LIGHT, stroke_width=12).move_to(moment.get_center())
    ripple.set_stroke(opacity=0)
    for mob in (ring, hand):
        mob.set_cap_style(CapStyleType.ROUND)
    return VGroup(tile, ring, hand, hub, moment, ripple)


def set_hand(hand, angle, length=1.39):
    hand.put_start_and_end_on(np.zeros(3) + 1e-4 * polar(1, angle), polar(length, angle))


def pose_ripple(ripple, u, max_r=1.15):
    if 0 < u < 1:
        center = polar(2.0, HAND_ANGLE)
        r = 0.35 + (max_r - 0.35) * ease_out_cubic(u)
        ripple.scale(r / 0.35, about_point=center)
        ripple.set_stroke(opacity=0.85 * (1 - u))


def logo_intro(g, rest, t):
    tile, ring, hand, hub, moment, ripple = g
    T = 2.0  # seconds, so windows below read as times
    s = t * T
    # Tile pops in.
    u = window(s, 0.0, 0.4)
    tile_scale = 0.55 + 0.45 * ease_out_back(u)
    if u < 1:
        tile.scale(max(tile_scale, 0.01))
        tile.set_fill(opacity=smooth(min(1, u * 1.8)))
    # Ring draws clockwise from two o'clock round to twelve.
    u = window(s, 0.22, 0.75)
    if u < 1:
        ring.pointwise_become_partial(rest[1], 0, max(1e-3, ease_in_out(u)))
        if u == 0:
            ring.set_stroke(opacity=0)
    # Hand grows from the hub and sweeps a full turn before settling.
    u = window(s, 0.55, 0.95)
    if u < 1:
        angle = HAND_ANGLE + (2 * math.pi + 30 * DEGREES) * (1 - ease_out_cubic(u))
        set_hand(hand, angle, 1.39 * smooth(min(1, u * 3)))
        hub.scale(max(1e-3, smooth(min(1, u * 3))))
        if u == 0:
            hand.set_stroke(opacity=0)
    # The moment arrives.
    u = window(s, 1.38, 0.32)
    if u < 1:
        moment.scale(max(1e-3, ease_out_back(u, 2.6)))
    pose_ripple(ripple, window(s, 1.5, 0.5))


def logo_hover(g, rest, t):
    tile, ring, hand, hub, moment, ripple = g
    u = window(t, 0.0, 0.78)
    if 0 < u < 1:
        set_hand(hand, HAND_ANGLE - 2 * math.pi * ease_in_out(u))
    scale_about_center(moment, 1 + 0.4 * bump(t, 0.66, 0.34))
    pose_ripple(ripple, window(t, 0.66, 0.34), max_r=1.05)
    scale_about_center(tile, 1 + 0.03 * bump(t, 0.6, 0.4))


def render_logo(pose, duration, px):
    frames = capture(lambda s: play_pose(s, build_logo(), pose, duration), px, px, LOGO_FRAME, LOGO_FRAME)
    unit = px / LOGO_FRAME
    pad = (LOGO_FRAME - LOGO_TILE) / 2 * unit
    return frames, [pad, pad, LOGO_TILE * unit, LOGO_TILE * unit]


def render_app_icon():
    frames = capture(lambda s: (s.add(build_logo()), s.wait(1 / FPS)), 256, 256, LOGO_TILE, LOGO_TILE)
    img = Image.fromarray(frames[-1], "RGBA")
    ICON_PATH.parent.mkdir(parents=True, exist_ok=True)
    img.save(ICON_PATH, sizes=[(s, s) for s in (16, 20, 24, 32, 40, 48, 64, 128, 256)])


# --------------------------------------------------------------------------
# Sidebar names in DM Sans (static/fonts), the font the app renders them in.
# --------------------------------------------------------------------------
EM = 64  # px per em in the sprite: 4× the sidebar's 16 px text
FONT_FAMILY = "DM Sans 14pt"
WEIGHTS = {400: "NORMAL", 500: "MEDIUM", 700: "BOLD"}


def build_name(text, weight, letter_spacing_em):
    """Lay out ``text`` at EM px/em with frame units = pixels; returns glyphs and ink box."""
    pil = ImageFont.truetype(str(FONT_DIR / f"DMSans-{weight}.ttf"), EM)
    left, _top, right, _bottom = pil.getbbox(text)
    mob = Text(text, font=FONT_FAMILY, weight=WEIGHTS[weight], color="#ffffff")
    mob.scale((right - left) / mob.width)
    for i, glyph in enumerate(mob.submobjects):
        glyph.shift(np.array([i * letter_spacing_em * EM, 0, 0]))
    for glyph in mob.submobjects:
        glyph.set_stroke(width=0).set_fill("#ffffff", opacity=1)
    return mob


def name_wave(g, rest, t):
    n = len(g)
    for i, glyph in enumerate(g):
        u = window(t, i / max(n, 1) * 0.42, 0.5)
        if 0 < u < 1:
            lift = math.sin(math.pi * u)
            bottom = rest[i].get_bottom()
            glyph.scale(1 + 0.14 * lift, about_point=bottom)
            glyph.shift(np.array([0, 0.26 * EM * ease_in_out(lift) * lift, 0]))


def name_intro(g, rest, t):
    s = t * 2.0
    for i, glyph in enumerate(g):
        u = window(s, 0.9 + i * 0.12, 0.4)
        if u < 1:
            glyph.shift(np.array([0, -0.38 * EM * (1 - ease_out_back(u, 1.4)), 0]))
            glyph.set_fill(opacity=smooth(u))


def render_name(text, weight, pose, duration, letter_spacing_em=0.0):
    probe = build_name(text, weight, letter_spacing_em)
    ink_w, ink_h = probe.width, probe.height
    pad_x, pad_y = 0.22 * EM, 0.5 * EM
    w = int(math.ceil(ink_w + 2 * pad_x)) // 2 * 2 + 2
    h = int(math.ceil(ink_h + 2 * pad_y)) // 2 * 2 + 2

    def construct(scene):
        mob = build_name(text, weight, letter_spacing_em)
        mob.move_to(np.zeros(3))
        play_pose(scene, VGroup(*mob.submobjects), pose, duration)

    frames = capture(construct, w, h, w, h)
    box = [(w - ink_w) / 2, (h - ink_h) / 2, ink_w, ink_h]
    return frames, box


# --------------------------------------------------------------------------
# Sprite sheets
# --------------------------------------------------------------------------
def write_sheet(key, frames, box, kind, manifest):
    count = len(frames)
    fh, fw = frames[0].shape[:2]
    cols = max(1, min(count, round(math.sqrt(count * fh / fw))))
    while cols * fw > 8000:
        cols -= 1
    rows = math.ceil(count / cols)
    sheet = Image.new("RGBA", (cols * fw, rows * fh), (0, 0, 0, 0))
    for i, frame in enumerate(frames):
        sheet.paste(Image.fromarray(frame, "RGBA"), ((i % cols) * fw, (i // cols) * fh))
    if kind == "mask":
        # Only alpha matters for a mask; flat white RGB compresses far better.
        alpha = sheet.getchannel("A")
        sheet = Image.merge("RGBA", (*(Image.new("L", sheet.size, 255),) * 3, alpha))
    file_name = f"{key}.webp"
    sheet.save(OUT_DIR / file_name, "WEBP", lossless=True, method=6)
    manifest[key] = {
        "file": file_name, "kind": kind, "frames": count, "fps": FPS,
        "cols": cols, "rows": rows, "fw": fw, "fh": fh,
        "box": [round(v, 2) for v in box],
    }
    size_kb = (OUT_DIR / file_name).stat().st_size / 1024
    print(f"  {key:<22} {count:>3} frames  {fw}x{fh}  {size_kb:6.1f} KB")


NAME_DURATION = 0.9

NAMES = [
    # key, text, weight, letter spacing (em) — as styled in static/css/layout.css
    ("kairos", "Kairos", 700, -0.04),
]


def main(argv):
    only = set(argv)
    for ttf in sorted(FONT_DIR.glob("DMSans-*.ttf")):
        manimpango.register_font(str(ttf))
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    manifest_path = OUT_DIR / "manifest.json"
    manifest = json.loads(manifest_path.read_text()) if only and manifest_path.exists() else {}

    def wanted(key):
        return not only or key in only

    print("Logo")
    if wanted("logo-intro"):
        write_sheet("logo-intro", *render_logo(logo_intro, 2.0, 192), "image", manifest)
    if wanted("logo-hover"):
        write_sheet("logo-hover", *render_logo(logo_hover, 1.0, 112), "image", manifest)
    if wanted("app-icon"):
        render_app_icon()
        print(f"  app icon -> {ICON_PATH.relative_to(ROOT)}")
    print("Names")
    if wanted("name-kairos-intro"):
        write_sheet("name-kairos-intro", *render_name("Kairos", 700, name_intro, 2.0, -0.04), "mask", manifest)
    for key, text, weight, spacing in NAMES:
        if wanted(f"name-{key}"):
            write_sheet(f"name-{key}", *render_name(text, weight, name_wave, NAME_DURATION, spacing), "mask", manifest)

    manifest_path.write_text(json.dumps(dict(sorted(manifest.items())), indent=1) + "\n")
    print(f"Wrote {manifest_path.relative_to(ROOT)}")


if __name__ == "__main__":
    main(sys.argv[1:])
