"""Verify WCAG AA (>= 4.5:1) contrast across every theme x accent combination."""
import re
import sys
from pathlib import Path

TOKENS_PATH = Path(__file__).resolve().parents[1] / "static" / "css" / "tokens.css"


def hex_to_rgb(value: str) -> tuple[int, int, int]:
    h = value.strip().lstrip("#")
    return tuple(int(h[i : i + 2], 16) for i in (0, 2, 4))


def srgb_to_linear(c: int) -> float:
    s = c / 255.0
    return s / 12.92 if s <= 0.03928 else ((s + 0.055) / 1.055) ** 2.4


def luminance(rgb: tuple[int, int, int]) -> float:
    r, g, b = (srgb_to_linear(ch) for ch in rgb)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast_ratio(fg_hex: str, bg_rgb: tuple[int, int, int]) -> float:
    l1 = luminance(hex_to_rgb(fg_hex))
    l2 = luminance(bg_rgb)
    hi, lo = max(l1, l2), min(l1, l2)
    return (hi + 0.05) / (lo + 0.05)


def blend(fg_hex: str, bg_hex: str, alpha: float) -> tuple[int, int, int]:
    fg = hex_to_rgb(fg_hex)
    bg = hex_to_rgb(bg_hex)
    return tuple(round(fg[i] * alpha + bg[i] * (1.0 - alpha)) for i in range(3))


def parse_block(text: str, selector_pattern: str) -> dict[str, str]:
    match = re.search(selector_pattern + r"\s*\{([^}]*)\}", text, re.DOTALL)
    if not match:
        raise ValueError(f"Missing CSS block for {selector_pattern}")
    return dict(re.findall(r"(--[a-z-]+)\s*:\s*(#[0-9a-fA-F]{6})", match.group(1)))


def main() -> int:
    css = TOKENS_PATH.read_text(encoding="utf-8")
    base = parse_block(css, r":root")

    themes = {
        "clay": dict(base),
        "graphite": {**base, **parse_block(css, r'html\[data-theme="graphite"\]')},
        "paper": {**base, **parse_block(css, r'html\[data-theme="paper"\]')},
        "sage": {**base, **parse_block(css, r'html\[data-theme="sage"\]')},
    }
    accents = {
        name: parse_block(css, rf'html\[data-accent="{name}"\]')
        for name in ("tangerine", "sage", "terracotta", "teal")
    }
    graphite_accent_overrides = {
        name: parse_block(css, rf'html\[data-theme="graphite"\]\[data-accent="{name}"\]')
        for name in ("tangerine", "sage", "terracotta", "teal")
    }

    failures = []
    checked = 0
    for theme_name, theme_vars in themes.items():
        for accent_name, accent_vars in accents.items():
            tokens = {**theme_vars, **accent_vars}
            if theme_name == "graphite":
                tokens.update(graphite_accent_overrides[accent_name])

            bg_opaque = {
                "surface": hex_to_rgb(tokens["--surface"]),
                "well": hex_to_rgb(tokens["--well"]),
                "ground": hex_to_rgb(tokens["--ground"]),
                "surface@60%": blend(tokens["--surface"], tokens["--ground"], 0.40),
            }
            for fg_key in ("--ink", "--muted", "--accent-text", "--success", "--danger"):
                for bg_name, bg_rgb in bg_opaque.items():
                    ratio = contrast_ratio(tokens[fg_key], bg_rgb)
                    checked += 1
                    if ratio < 4.5:
                        failures.append(
                            f"{theme_name}/{accent_name}: {fg_key} ({tokens[fg_key]}) on {bg_name} = {ratio:.2f}:1"
                        )

            for accent_bg in ("--accent", "--accent-strong"):
                ratio = contrast_ratio(tokens["--on-accent"], hex_to_rgb(tokens[accent_bg]))
                checked += 1
                if ratio < 4.5:
                    failures.append(
                        f"{theme_name}/{accent_name}: --on-accent ({tokens['--on-accent']}) on {accent_bg} ({tokens[accent_bg]}) = {ratio:.2f}:1"
                    )

    if failures:
        print("CONTRAST CHECK FAILED:")
        for item in failures:
            print("  -", item)
        return 1
    print(f"contrast check passed: {checked} token pairs across {len(themes)} themes x {len(accents)} accents (>= 4.5:1)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
