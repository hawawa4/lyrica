#!/usr/bin/env python3
"""Generates the Android launcher icons from the desktop icon (the Lyrica hat).

Writes into crates/desktop/gen/android/app/src/main/res/:
- mipmap-*/ic_launcher_foreground.png: the adaptive icon's foreground (Android 8+),
  the hat inside the 108dp canvas's safe zone, over the solid background colour in
  values/ic_launcher_background.xml (see mipmap-anydpi-v26/ic_launcher*.xml).
- mipmap-*/ic_launcher.png, ic_launcher_round.png: the pre-adaptive (Android 7)
  icons, the hat on a rounded square / circle of that colour.

Run via `just android-icons` (needs Pillow) after changing crates/desktop/icons/icon.png.
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "crates/desktop/icons/icon.png"
RES = ROOT / "crates/desktop/gen/android/app/src/main/res"
BACKGROUND = "#FAF5EA"  # warm paper white; keep in sync with values/ic_launcher_background.xml

DENSITIES = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}
# Hat size as a fraction of the canvas. The adaptive foreground is masked to at
# least the central 66/108 of its canvas, so it stays inside that.
FOREGROUND_FRACTION = 0.47
LEGACY_FRACTION = 0.74
ROUND_FRACTION = 0.64


def hat() -> Image.Image:
    image = Image.open(SOURCE).convert("RGBA")
    return image.crop(image.getbbox())


def place(logo: Image.Image, size: int, fraction: float, canvas: Image.Image | None = None) -> Image.Image:
    """`logo` scaled so its longer side is `fraction` of `size`, centred on `canvas` (transparent if none)."""
    canvas = canvas or Image.new("RGBA", (size, size), (0, 0, 0, 0))
    scale = size * fraction / max(logo.size)
    scaled = logo.resize((round(logo.width * scale), round(logo.height * scale)), Image.LANCZOS)
    canvas.alpha_composite(scaled, ((size - scaled.width) // 2, (size - scaled.height) // 2))
    return canvas


def shape(size: int, round_icon: bool) -> Image.Image:
    """A background-coloured rounded square (or circle), supersampled for smooth edges."""
    ss = 4
    big = Image.new("RGBA", (size * ss, size * ss), (0, 0, 0, 0))
    draw = ImageDraw.Draw(big)
    inset = round(size * ss / 48)  # 1dp margin of the 48dp legacy grid
    box = (inset, inset, size * ss - inset - 1, size * ss - inset - 1)
    if round_icon:
        draw.ellipse(box, fill=BACKGROUND)
    else:
        draw.rounded_rectangle(box, radius=size * ss * 0.18, fill=BACKGROUND)
    return big.resize((size, size), Image.LANCZOS)


def main() -> None:
    logo = hat()
    for name, density in DENSITIES.items():
        out = RES / f"mipmap-{name}"
        out.mkdir(parents=True, exist_ok=True)
        place(logo, round(108 * density), FOREGROUND_FRACTION).save(out / "ic_launcher_foreground.png", optimize=True)
        legacy = round(48 * density)
        place(logo, legacy, LEGACY_FRACTION, shape(legacy, False)).save(out / "ic_launcher.png", optimize=True)
        place(logo, legacy, ROUND_FRACTION, shape(legacy, True)).save(out / "ic_launcher_round.png", optimize=True)
        print(f"mipmap-{name}: done")


if __name__ == "__main__":
    main()
