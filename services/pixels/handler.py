"""Deterministic Python 3.13 pixel Lambda for Papa.

Security invariants:
- No database credentials, no provider API keys. The one outbound call: the brand's font, by name, from Google Fonts
  (fonts.googleapis.com for its CSS, then the font file from fonts.gstatic.com only; tools/headline.py google_font).
- Opaque S3 object keys only (strict regex, zero path traversal).
- Hard bounds on pixel count and byte size before image decoding.
"""

from __future__ import annotations

import contextlib
import io
import itertools
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import unicodedata
import zipfile
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

Image.MAX_IMAGE_PIXELS = 40_000_000
MAX_BYTES = 12_000_000
FORMATS = ["JPEG", "PNG", "WEBP"]

# Opaque object keys: e.g. obj/<hex-or-uuid>.<ext>
OPAQUE_KEY_RE = re.compile(r"^obj/[a-f0-9-]{16,64}\.(?:jpg|jpeg|png|webp)$")


class Refused(ValueError):
    """Raised when an input violates pixel safety or 4:5 invariants."""


ZIP_KEY_RE = re.compile(r"^obj/[a-f0-9-]{16,64}\.zip$")
PACK_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,79}$")
MAX_PACK_ITEMS = 20
MAX_MANIFEST_CHARS = 2_000_000


def build_pack(items: list[tuple[str, str]], manifest: str, dst_path: str) -> dict[str, Any]:
    """Write a campaign pack: each final as PNG and JPEG, plus the manifest."""
    files: list[str] = []
    with zipfile.ZipFile(dst_path, "w", compression=zipfile.ZIP_DEFLATED) as pack:
        for path, name in items:
            verify_four_by_five(path)
            with Image.open(path, formats=FORMATS) as img:
                rgb = img.convert("RGB")
            png = io.BytesIO()
            rgb.save(png, format="PNG", optimize=True)
            pack.writestr(f"png/{name}.png", png.getvalue(), compress_type=zipfile.ZIP_STORED)
            jpg = io.BytesIO()
            rgb.save(jpg, format="JPEG", quality=92, subsampling=0, optimize=True)
            pack.writestr(f"jpeg/{name}.jpg", jpg.getvalue(), compress_type=zipfile.ZIP_STORED)
            files += [f"png/{name}.png", f"jpeg/{name}.jpg"]
        pack.writestr("manifest.json", manifest)
    return {"ok": True, "files": files + ["manifest.json"]}


def is_opaque_key(key: Any) -> bool:
    return isinstance(key, str) and ".." not in key and bool(OPAQUE_KEY_RE.match(key))


def verify_four_by_five(path: str) -> tuple[int, int]:
    size = os.path.getsize(path)
    if size <= 0 or size > MAX_BYTES:
        raise Refused(f"Image byte size {size} exceeds limit {MAX_BYTES}.")
    with Image.open(path, formats=FORMATS) as img:
        if getattr(img, "is_animated", False) or getattr(img, "n_frames", 1) > 1:
            raise Refused("Animated images are not supported; Papa. produces static ads only.")
        width, height = img.size
        if width * height > Image.MAX_IMAGE_PIXELS:
            raise Refused(f"Image has {width * height} pixels; exceeds limit {Image.MAX_IMAGE_PIXELS}.")
        if abs(width * 5 - height * 4) > 4:
            raise Refused(f"Image is {width}x{height}; Papa. requires 4:5 static outputs.")
        try:
            img.load()
        except OSError as exc:
            raise Refused(f"Image failed to decode cleanly: {exc}") from exc
    return width, height


def _srgb_to_y(rgb: tuple[int, int, int]) -> float:
    r, g, b = (max(0, min(255, int(c))) / 255.0 for c in rgb)
    y = 0.2126729 * (r ** 2.4) + 0.7151522 * (g ** 2.4) + 0.0721750 * (b ** 2.4)
    return y if y > 0.022 else y + (0.022 - y) ** 1.414


def apca_contrast_lc(text_rgb: tuple[int, int, int], bg_rgb: tuple[int, int, int]) -> float:
    """Compute unsigned APCA-W3 (0.0.98G-4g) lightness contrast |Lc| in [0, 108]."""
    y_txt = _srgb_to_y(text_rgb)
    y_bg = _srgb_to_y(bg_rgb)
    if abs(y_bg - y_txt) < 0.0005:
        return 0.0
    if y_bg > y_txt:
        sapc = (y_bg ** 0.56 - y_txt ** 0.57) * 1.14
        lc = 0.0 if sapc < 0.1 else (sapc - 0.027) * 100.0
    else:
        sapc = (y_bg ** 0.65 - y_txt ** 0.62) * 1.14
        lc = 0.0 if sapc > -0.1 else (sapc + 0.027) * 100.0
    return round(abs(lc), 2)


def check_headline_zone_contrast(
    path: str,
    text_rgb: tuple[int, int, int] | None = None,
    zone: str = "top",
) -> dict[str, Any]:
    """Verify APCA Lc >= 40.0 legibility across a 2x4 sub-grid of the headline safe band.

    When text_rgb is omitted, checks both dark ink (25, 27, 25) and light ink (250, 250, 248)
    and returns the higher worst-case contrast so both light-on-dark and dark-on-light headlines pass.
    """
    width, height = verify_four_by_five(path)
    if zone not in ("top", "bottom"):
        raise Refused(f"Unsupported headline zone: {zone!r}")
    with Image.open(path, formats=FORMATS) as img:
        arr = np.asarray(img.convert("RGB"), dtype=np.float32)
    x0, x1 = int(width * 0.06), int(width * 0.94)
    if zone == "top":
        y0, y1 = int(height * 0.04), int(height * 0.24)
    else:
        y0, y1 = int(height * 0.76), int(height * 0.96)
    band = arr[y0:y1, x0:x1]
    mean_rgb = tuple(int(round(float(v))) for v in band.mean(axis=(0, 1)))

    # Evaluate worst-case APCA contrast across a 2x4 grid so a low-contrast patch is never masked
    candidates = [text_rgb] if text_rgb is not None else [(25, 27, 25), (250, 250, 248)]
    rows = np.array_split(band, 2, axis=0)
    cell_rgbs = [
        tuple(int(round(float(v))) for v in cell.mean(axis=(0, 1)))
        for row in rows
        for cell in np.array_split(row, 4, axis=1)
    ]
    best_min_lc = max(
        (min(apca_contrast_lc(ink, c_rgb) for c_rgb in cell_rgbs) if cell_rgbs else apca_contrast_lc(ink, mean_rgb))
        for ink in candidates
    )

    return {
        "ok": True,
        "zone": zone,
        "avg_bg_rgb": list(mean_rgb),
        "apca_lc": best_min_lc,
        "passes_lc40": best_min_lc >= 40.0,
    }


def verify_reference_image(path: str) -> dict[str, Any]:
    """Validate an uploaded visual reference image (non-animated, safe size/pixels, any aspect)."""
    size = os.path.getsize(path)
    if size <= 0 or size > MAX_BYTES:
        raise Refused(f"Reference image byte size {size} exceeds limit {MAX_BYTES}.")
    with Image.open(path, formats=FORMATS) as img:
        if getattr(img, "is_animated", False) or getattr(img, "n_frames", 1) > 1:
            raise Refused("Animated reference images are not supported.")
        width, height = img.size
        fmt = img.format
        if width < 64 or height < 64:
            raise Refused(f"Reference image {width}x{height} is below minimum 64x64 resolution.")
        if width * height > Image.MAX_IMAGE_PIXELS:
            raise Refused(f"Reference image has {width * height} pixels; exceeds limit {Image.MAX_IMAGE_PIXELS}.")
        try:
            img.load()
        except OSError as exc:
            raise Refused(f"Reference image failed to decode cleanly: {exc}") from exc
    ratio = round(width / height, 4)
    return {
        "ok": True,
        "width": width,
        "height": height,
        "aspect_ratio": f"{ratio:.4f}",
        "format": fmt,
    }


def _foreground_aspect_ratio(img: Image.Image) -> tuple[float, float]:
    """Estimate foreground subject bounding-box aspect ratio (w/h) and tonal std."""
    ratio, std, _ = _foreground_box(img)
    return ratio, std


def _foreground_box(img: Image.Image) -> tuple[float, float, bool]:
    """Foreground bounding-box aspect ratio (w/h), tonal std, and whether the box touches the frame.

    Downsamples large images to <=512px max side to bound memory, using alpha mask when transparent.
    A box that touches the frame is not one product: a table edge, a wall line or a prop runs out of the picture.
    """
    thumb = img.copy()
    thumb.thumbnail((512, 512), Image.Resampling.BILINEAR)
    rgba = thumb.convert("RGBA")
    arr_rgba = np.asarray(rgba, dtype=np.float32)
    alpha = arr_rgba[:, :, 3]
    rgb = arr_rgba[:, :, :3]
    # Composite onto white for tonal std when transparent
    if float(alpha.min()) < 250.0:
        a = (alpha / 255.0)[:, :, None]
        comp = rgb * a + 128.0 * (1.0 - a)
        gray = 0.299 * comp[:, :, 0] + 0.587 * comp[:, :, 1] + 0.114 * comp[:, :, 2]
        ys, xs = np.where(alpha >= 16.0)
        std = max(float(gray.std()), float(alpha.std()))
        if ys.size < 16 or xs.size < 16:
            return 0.0, std, False
        bw = int(xs.max() - xs.min() + 1)
        bh = int(ys.max() - ys.min() + 1)
        return bw / max(1, bh), std, _touches_frame(xs, ys, alpha.shape)

    gray = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    std = float(gray.std())
    border = np.concatenate([gray[0, :], gray[-1, :], gray[:, 0], gray[:, -1]])
    bg = float(np.median(border))
    diff = np.abs(gray - bg)
    thresh = max(12.0, float(diff.mean() + 0.75 * diff.std()))
    ys, xs = np.where(diff >= thresh)
    if ys.size < 16 or xs.size < 16:
        return 0.0, std, False
    bw = int(xs.max() - xs.min() + 1)
    bh = int(ys.max() - ys.min() + 1)
    return bw / max(1, bh), std, _touches_frame(xs, ys, gray.shape)


def _touches_frame(xs: np.ndarray, ys: np.ndarray, shape: tuple[int, ...]) -> bool:
    h, w = shape[0], shape[1]
    return bool(xs.min() <= 0 or ys.min() <= 0 or xs.max() >= w - 1 or ys.max() >= h - 1)


def check_product_lock_proportions(creative_path: str, reference_path: str) -> dict[str, Any]:
    """Deterministic product-lock check comparing creative foreground silhouette aspect ratio against reference."""
    c_w, c_h = verify_four_by_five(creative_path)
    ref_meta = verify_reference_image(reference_path)
    with Image.open(creative_path, formats=FORMATS) as c_img, Image.open(reference_path, formats=FORMATS) as r_img:
        r_upright = ImageOps.exif_transpose(r_img)
        # Use 90% central canvas so large full-frame product shots are not clipped
        mx, my = int(c_w * 0.05), int(c_h * 0.05)
        hero_crop = c_img.crop((mx, my, c_w - mx, c_h - my))
        hero_ratio, hero_std, hero_touches = _foreground_box(hero_crop)
        ref_ratio, ref_std = _foreground_aspect_ratio(r_upright)
    ratio_delta = 1.0 if (hero_ratio <= 0.0 or ref_ratio <= 0.0) else abs(hero_ratio - ref_ratio) / max(ref_ratio, 1e-6)
    passes = hero_std >= 4.0 and ref_std >= 2.0 and hero_ratio > 0.0 and ref_ratio > 0.0 and ratio_delta <= 0.35
    # A staged scene (a surface, a wall, props) has foreground out to the frame, so the box is the whole set and not the
    # product. Then the shape is not measured here, and a person or the AI checks it against the product photo.
    # A pass on the whole set's box proves nothing either, so every frame-touching scene is unmeasured (cubic, PR #160).
    measured = not hero_touches
    passes = passes and measured
    return {
        "ok": True,
        "passes_product_lock": passes,
        "measured": measured,
        "creative_size": [c_w, c_h],
        "reference_size": [ref_meta["width"], ref_meta["height"]],
        "hero_aspect_ratio": round(hero_ratio, 4),
        "reference_aspect_ratio": round(ref_ratio, 4),
        "aspect_ratio_delta": round(ratio_delta, 4),
        "hero_detail_std": round(hero_std, 2),
        "reference_detail_std": round(ref_std, 2),
    }


FONT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts", "PlusJakartaSans.ttf")
INK_DARK = (25, 27, 25)
INK_LIGHT = (250, 250, 248)
MAX_COPY_CHARS = 200


def _font(size: int, weight: int) -> ImageFont.FreeTypeFont:
    font = ImageFont.truetype(FONT_PATH, size)
    font.set_variation_by_axes([weight])
    return font


def _wrap(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, max_width: int) -> list[str]:
    """Greedy word wrap. Every word of the input appears once, in order."""
    lines: list[str] = []
    current = ""
    for word in text.split():
        trial = f"{current} {word}".strip()
        if not current or draw.textlength(trial, font=font) <= max_width:
            current = trial
        else:
            lines.append(current)
            current = word
    if current:
        lines.append(current)
    return _balance(draw, text.split(), font, len(lines)) if 1 < len(lines) <= 3 else lines


def _balance(draw: ImageDraw.ImageDraw, words: list[str], font: ImageFont.FreeTypeFont, count: int) -> list[str]:
    """Same words, same order, same line count, with the most even line widths."""
    best: list[str] = []
    best_width = float("inf")
    for cuts in itertools.combinations(range(1, len(words)), count - 1):
        bounds = (0, *cuts, len(words))
        lines = [" ".join(words[a:b]) for a, b in zip(bounds, bounds[1:])]
        width = max(draw.textlength(line, font=font) for line in lines)
        if width < best_width:
            best, best_width = lines, width
    return best


def _fit(draw: ImageDraw.ImageDraw, text: str, size: int, min_size: int, weight: int, max_width: int, max_lines: int,
         strict: bool = False):
    """Fonts down to min_size. A subline may run past max_lines at the smallest size; a strict fit (the headline) is
    refused there, so the pre-check does not pass words that the house compose then cannot set."""
    while True:
        font = _font(size, weight)
        lines = _wrap(draw, text, font, max_width)
        widest = max((draw.textlength(line, font=font) for line in lines), default=0)
        if (len(lines) <= max_lines and widest <= max_width) or size <= min_size:
            if widest > max_width:
                raise Refused("Copy contains a word that does not fit the ad width.")
            if strict and len(lines) > max_lines:
                raise Refused(f"Copy needs more than {max_lines} lines at the smallest size.")
            return font, lines
        size = max(min_size, int(size * 0.92))


def _worst_lc(arr: np.ndarray, ink: tuple[int, int, int]) -> float:
    cells = [c for row in np.array_split(arr, 2, axis=0) for c in np.array_split(row, 4, axis=1)]
    return min(
        apca_contrast_lc(ink, tuple(int(round(float(v))) for v in cell.mean(axis=(0, 1)))) for cell in cells
    )


def _font_draws(font: ImageFont.FreeTypeFont, text: str) -> bool:
    """False when the font has no glyph for a character and would draw a missing-character box."""
    missing = font.getmask("\uffff")
    blank = (bytes(missing), missing.size)
    for ch in set(text):
        if ch.isspace():
            continue
        mask = font.getmask(ch)
        if (bytes(mask), mask.size) == blank:
            return False
    return True


# The a11-adgen picture tools (tools/, docs/plans/2026-12-05-engine-port.md). They report a refusal with sys.exit(message).
TOOLS_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools")
if TOOLS_DIR not in sys.path:
    sys.path.insert(0, TOOLS_DIR)
import headline as headline_tool  # noqa: E402
import label_read as label_read_tool  # noqa: E402
import photo_finish as photo_finish_tool  # noqa: E402

# House layout (creative-playbook 7.6): the logo centred at the top, the words in the plain band under it, in the
# display style the owner approved (capitals, heavy weight, tight leading, a bold subline).
HOUSE_AREA = "0.07,0.15,0.93,0.42"
# A real scene often has the top of a tall product inside the lower part of that band. The words then try a
# shorter band that ends above it, before they are refused.
HOUSE_AREAS = (HOUSE_AREA, "0.07,0.15,0.93,0.33")
LOGO_TOP = 0.045
# The smallest headline, x the picture height (owner's bar, 12-12-2026, Phase 4 v2): window shadows on a wall read as an
# object near the top, the words area shrank, and the headline came out about 1% high, unreadable on a phone. The house
# headline is 6% to 9% high; under 5% the words do not fit, and a person makes the scene again.
MIN_HEAD = 0.05
LOGO_MAX_WIDTH = 0.25
LOGO_MAX_HEIGHT = 0.07
INKS = ("191B19", "FBFAF7")
# The brand font (creative-playbook 7.5). Kept between calls while the function stays warm.
FONT_CACHE = os.path.join(tempfile.gettempdir(), "papa-fonts")
FAMILY_RE = re.compile(r"^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$")
HEAD_WEIGHTS = (800, 700, 900, 600, 500, 400)  # a heavy headline, else the nearest weight the family has (a display font may have only 400)
SUB_WEIGHTS = (600, 500, 700, 400, 800)
FONT_FETCH_SECONDS = 20  # the function has 60 s; a slow font host must not use them all


def _run_tool(main: Any, argv: list[str]) -> tuple[bool, str]:
    """Runs a tool's main(argv). Returns (True, its report) or (False, the reason it refused)."""
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            main(argv)
    except SystemExit as exc:
        if exc.code not in (None, 0):
            return False, str(exc.code)
    return True, out.getvalue()


def house_finish(src_path: str, dst_path: str) -> tuple[int, int]:
    """The a11-adgen real-camera finish (creative-playbook 7.7), with a fixed grain seed so a re-run gives the same picture."""
    width, height = verify_four_by_five(src_path)
    ok, report = _run_tool(photo_finish_tool.main, ["--in", src_path, "--out", dst_path, "--seed", "7"])
    if not ok:
        raise Refused(f"The photo finish refused the picture: {report}")
    return width, height


def _logo_png(logo_path: str, dst: str, width: int, height: int) -> float:
    """The logo as a PNG (the tool reads PNG only). Returns its width as a share of the picture, kept under LOGO_MAX_HEIGHT."""
    with Image.open(logo_path, formats=FORMATS) as raw:
        logo = ImageOps.exif_transpose(raw).convert("RGBA")
    if logo.getbbox():
        logo = logo.crop(logo.getbbox())
    logo.save(dst, format="PNG")
    by_height = LOGO_MAX_HEIGHT * height * logo.width / max(1, logo.height) / width
    return round(min(LOGO_MAX_WIDTH, by_height), 4)


def _defect(code: str, severity: str, message: str) -> dict[str, str]:
    return {"code": code, "severity": severity, "message": message[:300]}


def _file_draws(path: str, text: str) -> bool:
    try:
        return _font_draws(ImageFont.truetype(path, 48), text)
    except OSError:
        return False


def brand_fonts(family: str | None, headline: str, subline: str | None) -> tuple[str, str, dict[str, str] | None]:
    """The headline and subline font files: the brand's Google font, or the house font and a warning that says why."""
    if not family:
        return FONT_PATH, FONT_PATH, _defect("BRAND_FONT_MISSING", "warning", "No brand font is saved, so the words are set in the house font.")
    if not isinstance(family, str) or len(family) > 60 or not FAMILY_RE.match(family):
        raise Refused("Invalid font_family.")
    start = time.monotonic()

    def first(weights: tuple[int, ...], text: str) -> str | None:
        for w in weights:
            if time.monotonic() - start > FONT_FETCH_SECONDS:
                return None
            path = headline_tool.google_font(family, w, FONT_CACHE)
            if path:
                # One weight lacks a letter: the others will too. Stop here.
                return path if _file_draws(path, text) else None
        return None

    head = first(HEAD_WEIGHTS, headline)
    sub = first(SUB_WEIGHTS, subline) if head and subline else head
    if head and sub:
        return head, sub, None
    return FONT_PATH, FONT_PATH, _defect(
        "BRAND_FONT_NOT_USED",
        "warning",
        f"The font {family} could not be loaded from Google Fonts, or it has no letter for a character in your words, "
        "so the words are set in the house font. Check the name as Google Fonts shows it.",
    )


def object_top(path: str) -> float | None:
    """The top of the highest object in the scene, x the height, or None (Phase 4, 11-12-2026: a white dropper tip on a
    cream wall reached 39% of the height, inside the words area, and no edge check saw it).

    A row counts when at least 8 pixels across the words' width show fine detail (an outline, not a soft shadow or a
    light fall-off), and the object is the first run of 20 such rows that starts on a plain row.
    """
    with Image.open(path, formats=FORMATS) as img:
        gray = img.convert("L")
        if gray.height != 1280:
            gray = gray.resize((round(gray.width * 1280 / gray.height), 1280))
    fine = np.asarray(gray.filter(ImageFilter.GaussianBlur(2)), dtype=np.float32)
    wide = np.asarray(gray.filter(ImageFilter.GaussianBlur(20)), dtype=np.float32)
    w = fine.shape[1]
    rows = (np.abs(fine - wide)[:, int(w * 0.07):int(w * 0.93)] > 10).sum(axis=1) >= 8  # 6 took soft window shadows
    # An object starts on a plain row. Detail that already runs from above the search line is the backdrop (a wall
    # split, a window frame), and the edge check judges it.
    # The scan starts at the top, so a product that rises into the logo band is found too (cubic, PR #161).
    for y in range(1, 1280 - 20):
        if not rows[y - 1] and rows[y:y + 20].all():
            return round(y / 1280, 4)
    return None


# Layout from measurement (docs/plans/2026-12-05-engine-port.md, Nano Banana 3 port, step 3). The scene is cut into
# STRIPS columns, and each one's free height is measured. A side column holds the words where the band above the
# product is too short (Phase 4: product tops at 25% to 34% of the height left no band for a 5% headline).
STRIPS = 40
COLUMN_MIN_WIDTH = 0.25  # the words' width, x the picture width, after the gap to the product
COLUMN_MAX_WIDTH = 0.50  # wider than this is the band's job
COLUMN_MIN_HEIGHT = 0.25  # x the height, under the logo
COLUMN_BOTTOM = 0.60
COLUMN_GAP = 0.05  # between the words and the product, x the width (0.03 let a headline touch a dropper cap)
WORDS_TOP = 0.15
MARGIN = 0.07


def free_tops(path: str) -> list[float]:
    """The top of the first object in each of STRIPS columns, x the height (1.0: nothing found). Same signal as
    object_top: fine detail, an object starting on a plain row; a strip counts a row when 15% of it shows detail."""
    with Image.open(path, formats=FORMATS) as img:
        gray = img.convert("L")
        if gray.height != 1280:
            gray = gray.resize((round(gray.width * 1280 / gray.height), 1280))
    fine = np.asarray(gray.filter(ImageFilter.GaussianBlur(2)), dtype=np.float32)
    wide = np.asarray(gray.filter(ImageFilter.GaussianBlur(20)), dtype=np.float32)
    detail = np.abs(fine - wide) > 10
    w = detail.shape[1]
    tops: list[float] = []
    for i in range(STRIPS):
        a, b = int(w * i / STRIPS), int(w * (i + 1) / STRIPS)
        rows = detail[:, a:b].sum(axis=1) >= max(2, int((b - a) * 0.15))
        starts = np.flatnonzero(~rows[:-21] & np.array([rows[y:y + 20].all() for y in range(1, 1280 - 20)]))
        tops.append(round(float(starts[0] + 1) / 1280, 4) if starts.size else 1.0)
    return tops


def _free_over(tops: list[float], x0: float, x1: float) -> float:
    return min(tops[int(x0 * STRIPS):max(int(x0 * STRIPS) + 1, math.ceil(x1 * STRIPS))])


def side_columns(tops: list[float]) -> list[tuple[str, float, float, float, float]]:
    """The left and right columns beside the product: (name, x0, x1, y1, free top), the wider first. Each is the
    widest that keeps COLUMN_MIN_HEIGHT of plain scene under the logo, and stays COLUMN_GAP from the product."""
    found = []
    for side in ("left", "right"):
        best = None
        for k in range(math.ceil((MARGIN + COLUMN_MIN_WIDTH + COLUMN_GAP) * STRIPS), STRIPS):
            x0, x1 = (MARGIN, k / STRIPS) if side == "left" else (1 - k / STRIPS, 1 - MARGIN)
            if not COLUMN_MIN_WIDTH <= x1 - x0 - COLUMN_GAP <= COLUMN_MAX_WIDTH:
                continue
            free = _free_over(tops, x0, x1)
            if free - 0.04 - WORDS_TOP >= COLUMN_MIN_HEIGHT:
                best = (x0, x1, free)
        if best:
            x0, x1, free = best
            x0, x1 = (x0, x1 - COLUMN_GAP) if side == "left" else (x0 + COLUMN_GAP, x1)
            found.append((f"{side} column", round(x0, 4), round(x1, 4), round(min(COLUMN_BOTTOM, free - 0.04), 4), float(free)))
    return sorted(found, key=lambda c: c[1] - c[2])


def _copy_case(value: str, default: str) -> str:
    if value not in ("auto", "upper", "as_typed"):
        raise Refused("Choose auto, upper or as_typed.")
    if value == "auto":
        return default
    return "upper" if value == "upper" else "asis"


def house_compose(
    src_path: str,
    dst_path: str,
    headline: str | None = None,
    subline: str | None = None,
    logo_path: str | None = None,
    font_family: str | None = None,
    *,
    headline_case: str = "auto",
    subline_case: str = "auto",
    accent_word: str | None = None,
    accent_colour: str | None = None,
) -> dict[str, Any]:
    """Sets the logo and the approved words with tools/headline.py. Its refusals become QA defects, never a silent pass."""
    width, height = verify_four_by_five(src_path)
    for copy in (headline, subline):
        if copy is not None and (not copy.strip() or len(copy) > MAX_COPY_CHARS or any(unicodedata.category(ch).startswith("C") for ch in copy)):
            raise Refused("Copy must be 1 to 200 characters with no control characters.")
    result: dict[str, Any] = {"ok": True, "width": width, "height": height, "logo_placed": False, "defects": []}
    td = os.path.dirname(dst_path)
    logo_args: list[str] = []
    if logo_path:
        png = os.path.join(td, "logo.png")
        logo_args = ["--logo", png, "--logo-width", str(_logo_png(logo_path, png, width, height)), "--logo-top", str(LOGO_TOP)]

    head_case = _copy_case(headline_case, "upper")
    sub_case = _copy_case(subline_case, "asis")
    if accent_word is not None:
        if not isinstance(accent_word, str) or not re.fullmatch(r"[^\s|]+", accent_word) or not headline:
            raise Refused("Choose one headline word.")
        if not isinstance(accent_colour, str) or not re.fullmatch(r"#[0-9A-Fa-f]{6}", accent_colour):
            raise Refused("An accent word needs a six-digit brand colour.")
    if headline:
        placed_head = headline.upper() if head_case == "upper" else headline
        placed_sub = subline.upper() if subline and sub_case == "upper" else subline
        head_font, sub_font, font_note = brand_fonts(font_family, placed_head, placed_sub)
        if font_note:
            result["defects"].append(font_note)
        base = ["--in", src_path, "--out", dst_path, "--font", head_font, "--sub-font", sub_font,
                "--cache", os.path.join(td, "fonts"), f"--headline={headline}", "--wght", "800", "--sub-wght", "600",
                "--case", head_case, "--sub-case", sub_case, "--leading", "1.0" if head_case == "upper" else "1.05",
                "--min-head", str(MIN_HEAD)]
        if subline:
            base.append(f"--subline={subline}")
        if accent_word and accent_colour:
            # Pass the spelling that will be drawn, including punctuation. A leading dash is part of the word.
            target = unicodedata.normalize("NFC", accent_word).upper()
            matches = [
                word for word in placed_head.replace("|", " ").split()
                if unicodedata.normalize("NFC", word).upper() == target
            ]
            if not matches:
                raise Refused("Choose a word in the headline, including its punctuation.")
            base += [f"--accent={matches[0]}", "--accent-color", accent_colour]
        # The house band first: the words centred under the logo, above the highest object.
        band = ["--align", "center"]
        top = object_top(src_path)
        if top is not None:
            band += ["--product-top", str(top)]  # the words end at least 4% of the height above the highest object
        areas = [("band", area, band) for area in HOUSE_AREAS]
        if top is not None and top - 0.04 > 0.15:  # and an area that ends just there; headline.py decides if the words fit
            areas.append(("band", f"0.07,0.15,0.93,{top - 0.04:.4f}", band))
        # Then a column beside the product, measured strip by strip: the words left-aligned under the logo, up to
        # MAX_COLUMN_LINES headline lines (the Examples page sets a narrow column in 4).
        for name, x0, x1, y1, free in side_columns(free_tops(src_path)):
            column = ["--align", "left", "--max-lines", str(headline_tool.MAX_COLUMN_LINES), "--product-top", str(free), "--logo-x", str(x0)]
            areas.append((name, f"{x0},{WORDS_TOP},{x1},{y1}", column))
        reasons: list[str] = []
        for with_logo in ([True, False] if logo_args else [False]):
            for (name, area, extra), ink in itertools.product(areas, INKS):
                logo = logo_args if with_logo else []
                if not with_logo:  # --logo-x only places a logo
                    extra = [v for i, v in enumerate(extra) if v != "--logo-x" and (i == 0 or extra[i - 1] != "--logo-x")]
                ok, report = _run_tool(headline_tool.main, base + extra + ["--area", area, "--color", ink] + logo)
                if ok:
                    result.update({"copy_exact": True, "ink": ink, "logo_placed": with_logo, "layout": name, "report": report.strip()[-300:]})
                    if logo_args and not with_logo:
                        result["defects"].append(_defect("LOGO_NOT_PLACED", "critical", f"The logo could not sit above the words, so this ad cannot go on: {next((r for r in reasons if 'logo' in r), reasons[0])}"))
                    return result
                reasons.append(report)
            if not any("logo" in r for r in reasons):
                break  # the words failed on their own; dropping the logo cannot help
        # No placement passed: show the scene with no words, and block the final.
        with Image.open(src_path, formats=FORMATS) as scene:
            scene.convert("RGB").save(dst_path, format="PNG")
        # A headline under MIN_HEAD in the last area is the real reason, not the product top in the first area.
        words = next((r for r in reasons if "min-head" in r), next((r for r in reasons if "logo" not in r), reasons[0]))
        code = ("COPY_LOW_CONTRAST" if "hard to read" in words else "COPY_ON_EDGE" if "edge runs" in words
                else "COPY_DOES_NOT_FIT" if "do not fit" in words or "min-head" in words else "COPY_ON_PRODUCT" if "product top" in words
                else "COPY_NOT_PLACED")
        result.update({"copy_exact": False})
        room = " No band above the product and no column beside it had room: make the scene with the product lower or to one side." if code in ("COPY_DOES_NOT_FIT", "COPY_ON_PRODUCT") else ""
        result["defects"].append(_defect(code, "critical", f"The headline could not be set:{room} {words}"))
        return result

    if logo_args:
        ok, report = _run_tool(headline_tool.main, ["--in", src_path, "--out", dst_path] + logo_args)
        if ok:
            result["logo_placed"] = True
            return result
        result["defects"].append(_defect("LOGO_NOT_PLACED", "critical", f"The logo was not placed, so this ad cannot go on: {report}"))
    with Image.open(src_path, formats=FORMATS) as scene:
        scene.convert("RGB").save(dst_path, format="PNG")
    return result


def check_copy(headline: Any, subline: Any) -> dict[str, Any]:
    """Says if the copy can be placed exactly, before any scene is bought. Lays it out on a blank draft."""
    if not isinstance(headline, str) or (subline is not None and not isinstance(subline, str)):
        return {"ok": True, "placeable": False}
    with tempfile.TemporaryDirectory() as td:
        src, dst = os.path.join(td, "blank.png"), os.path.join(td, "out.png")
        Image.new("RGB", (1024, 1280), (128, 128, 128)).save(src)
        try:
            return {"ok": True, "placeable": compose_ad(src, dst, headline, subline).get("copy_exact") is True}
        except Refused:
            return {"ok": True, "placeable": False}


def compose_ad(
    src_path: str,
    dst_path: str,
    headline: str | None = None,
    subline: str | None = None,
    logo_path: str | None = None,
) -> dict[str, Any]:
    """Place the exact approved copy and the real logo on a 4:5 scene. No model is involved."""
    width, height = verify_four_by_five(src_path)
    for copy in (headline, subline):
        if copy is not None and (not copy.strip() or len(copy) > MAX_COPY_CHARS or any(unicodedata.category(ch).startswith("C") for ch in copy)):
            raise Refused("Copy must be 1 to 200 characters with no control characters.")
    with Image.open(src_path, formats=FORMATS) as img:
        canvas = img.convert("RGB")

    margin = int(width * 0.07)
    result: dict[str, Any] = {"ok": True, "width": width, "height": height, "logo_placed": False}

    if headline:
        draw = ImageDraw.Draw(canvas)
        max_width = width - 2 * margin
        h_font, h_lines = _fit(draw, headline.strip(), int(width * 0.088), max(int(width * 0.05), int(height * MIN_HEAD)), 600, max_width, 3, strict=True)
        s_font, s_lines = (None, [])
        if subline:
            s_font, s_lines = _fit(draw, subline.strip(), int(width * 0.038), int(width * 0.028), 400, max_width, 2)
        h_step = int(h_font.size * 1.06)
        s_step = int(s_font.size * 1.3) if s_font else 0
        gap = int(width * 0.022) if s_lines else 0
        block_h = h_step * len(h_lines) + gap + s_step * len(s_lines)
        top = margin
        zone = (margin, top, width - margin, min(height, top + block_h))

        arr = np.asarray(canvas, dtype=np.float32)
        band = arr[zone[1] : zone[3], zone[0] : zone[2]]
        ink = max((INK_LIGHT, INK_DARK), key=lambda candidate: _worst_lc(band, candidate))
        if _worst_lc(band, ink) < 60.0:
            # A soft scrim behind the copy. The scene below the copy block is not changed.
            fade_end = min(height, zone[3] + int(height * 0.12))
            ramp = np.ones(height, dtype=np.float32)
            ramp[fade_end:] = 0.0
            if fade_end > zone[3]:
                ramp[zone[3] : fade_end] = np.linspace(1.0, 0.0, fade_end - zone[3])
            strength = (0.55 * ramp)[:, None, None]
            target = 0.0 if ink == INK_LIGHT else 255.0
            arr = arr * (1.0 - strength) + target * strength
            canvas = Image.fromarray(np.clip(np.round(arr), 0, 255).astype(np.uint8), mode="RGB")
            draw = ImageDraw.Draw(canvas)
            band = arr[zone[1] : zone[3], zone[0] : zone[2]]

        y = top
        for line in h_lines:
            draw.text((margin, y), line, font=h_font, fill=ink)
            y += h_step
        y += gap
        for line in s_lines:
            draw.text((margin, y), line, font=s_font, fill=ink)
            y += s_step

        result.update(
            {
                "headline_lines": h_lines,
                "subline_lines": s_lines,
                "ink_rgb": list(ink),
                "apca_lc": _worst_lc(band, ink),
                "copy_exact": " ".join(h_lines) == " ".join(headline.split())
                and (not subline or " ".join(s_lines) == " ".join(subline.split()))
                and _font_draws(h_font, headline + (subline or "")),
            }
        )

    if logo_path:
        with Image.open(logo_path, formats=FORMATS) as raw:
            # A camera JPEG can store its rotation in EXIF. Apply it, or the logo lands sideways.
            logo = ImageOps.exif_transpose(raw).convert("RGBA")
        scale = min((width * 0.24) / logo.width, (height * 0.07) / logo.height)
        size = (max(1, int(round(logo.width * scale))), max(1, int(round(logo.height * scale))))
        logo = logo.resize(size, Image.LANCZOS)
        canvas.paste(logo, (margin, height - margin - size[1]), logo)
        result["logo_placed"] = True

    canvas.save(dst_path, format="PNG", optimize=True)
    return result



def _safe_s3_download(s3_client: Any, bucket: str, key: str, dest: str) -> None:
    head = s3_client.head_object(Bucket=bucket, Key=key)
    content_len = int(head.get("ContentLength", 0))
    if content_len <= 0 or content_len > MAX_BYTES:
        raise Refused(f"S3 object size {content_len} bytes exceeds allowed bounds.")
    s3_client.download_file(bucket, key, dest)


def _pack_s3(event: dict[str, Any]) -> dict[str, Any]:
    bucket = os.environ.get("MEDIA_BUCKET", "")
    items = event.get("items")
    manifest = event.get("manifest")
    out_key = event.get("output_key")
    try:
        if not bucket:
            raise Refused("Media bucket is not configured.")
        if not isinstance(out_key, str) or ".." in out_key or not ZIP_KEY_RE.match(out_key):
            raise Refused("Invalid opaque output_key.")
        if not isinstance(manifest, str) or len(manifest) > MAX_MANIFEST_CHARS:
            raise Refused("Invalid manifest.")
        if not isinstance(items, list) or not 1 <= len(items) <= MAX_PACK_ITEMS:
            raise Refused("A pack holds 1 to 20 finals.")
        names: set[str] = set()
        for item in items:
            if not isinstance(item, dict) or not is_opaque_key(item.get("key")):
                raise Refused("Invalid opaque key.")
            name = item.get("name")
            if not isinstance(name, str) or not PACK_NAME_RE.match(name) or name in names:
                raise Refused("Invalid file name.")
            names.add(name)
        import boto3

        s3 = boto3.client("s3")
        with tempfile.TemporaryDirectory() as td:
            local: list[tuple[str, str]] = []
            for index, item in enumerate(items):
                path = os.path.join(td, f"{index}.img")
                _safe_s3_download(s3, bucket, item["key"], path)
                local.append((path, item["name"]))
            dst = os.path.join(td, "pack.zip")
            res = build_pack(local, manifest, dst)
            s3.upload_file(dst, bucket, out_key, ExtraArgs={"ContentType": "application/zip"})
            return {**res, "output_key": out_key}
    except Refused as exc:
        return {"ok": False, "error": "refused", "message": str(exc)}


def lambda_handler(event: dict[str, Any], _context: Any = None) -> dict[str, Any]:
    action = event.get("action")
    if action == "health":
        return {
            "ok": True,
            "service": "papa-pixels",
            "python": sys.version.split()[0],
        }
    if action == "pack_s3":
        return _pack_s3(event)
    if action == "check_copy":
        return check_copy(event.get("headline"), event.get("subline"))

    if action in (
        "verify_s3_4x5",
        "check_headline_contrast",
        "photo_finish_s3",
        "verify_reference_s3",
        "check_product_lock_s3",
        "read_label_s3",
        "compose_s3",
    ):
        import boto3

        bucket = os.environ.get("MEDIA_BUCKET", "")
        key = event.get("key")
        if not bucket or not is_opaque_key(key):
            raise Refused("Invalid opaque media key or missing MEDIA_BUCKET.")

        s3 = boto3.client("s3")
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "src.img")
            if action == "verify_reference_s3":
                try:
                    _safe_s3_download(s3, bucket, key, src)
                    res = verify_reference_image(src)
                    return {**res, "key": key}
                except (Refused, OSError, ValueError) as exc:
                    return {"ok": False, "key": key, "error": str(exc)}

            _safe_s3_download(s3, bucket, key, src)

            if action == "verify_s3_4x5":
                width, height = verify_four_by_five(src)
                return {"ok": True, "key": key, "width": width, "height": height, "aspect": "4:5"}

            if action == "check_product_lock_s3":
                ref_key = event.get("reference_key")
                if not is_opaque_key(ref_key):
                    raise Refused("Invalid opaque reference_key.")
                ref_path = os.path.join(td, "ref.img")
                _safe_s3_download(s3, bucket, ref_key, ref_path)
                res = check_product_lock_proportions(src, ref_path)
                return {**res, "key": key, "reference_key": ref_key}

            if action == "read_label_s3":
                # Customer text, used only as the words to compare with. Never a command line argument.
                label_text = event.get("label_text")
                if not isinstance(label_text, str) or len(label_text) > 1500:
                    raise Refused("label_text must be a string of at most 1500 characters.")
                try:
                    res = label_read_tool.read_label(src, label_text)
                except (OSError, subprocess.SubprocessError) as exc:
                    return {"ok": False, "key": key, "error": f"The label could not be read: {type(exc).__name__}."}
                return {"ok": True, **res, "key": key}

            if action == "check_headline_contrast":
                raw_rgb = event.get("text_rgb")
                parsed_rgb: tuple[int, int, int] | None = None
                if raw_rgb is not None:
                    if not isinstance(raw_rgb, list) or len(raw_rgb) != 3:
                        raise Refused("text_rgb must be a 3-element RGB list.")
                    parsed_rgb = (int(raw_rgb[0]), int(raw_rgb[1]), int(raw_rgb[2]))
                zone = str(event.get("zone", "top"))
                res = check_headline_zone_contrast(src, parsed_rgb, zone)
                return {**res, "key": key}

            if action == "compose_s3":
                out_key = event.get("output_key")
                if not is_opaque_key(out_key):
                    raise Refused("Invalid opaque output_key.")
                logo_key = event.get("logo_key")
                logo_path = None
                if logo_key is not None:
                    if not is_opaque_key(logo_key):
                        raise Refused("Invalid opaque logo_key.")
                    logo_path = os.path.join(td, "logo.img")
                    _safe_s3_download(s3, bucket, logo_key, logo_path)
                dst = os.path.join(td, "dst.png")
                res = house_compose(
                    src, dst, event.get("headline"), event.get("subline"), logo_path, event.get("font_family"),
                    headline_case=event.get("headline_case", "auto"), subline_case=event.get("subline_case", "auto"),
                    accent_word=event.get("accent_word"), accent_colour=event.get("accent_colour"),
                )
                s3.upload_file(dst, bucket, out_key, ExtraArgs={"ContentType": "image/png"})
                return {**res, "key": key, "output_key": out_key}

            if action == "photo_finish_s3":
                out_key = event.get("output_key")
                if not is_opaque_key(out_key):
                    raise Refused("Invalid opaque output_key.")
                dst = os.path.join(td, "dst.png")
                width, height = house_finish(src, dst)
                s3.upload_file(dst, bucket, out_key, ExtraArgs={"ContentType": "image/png"})
                return {"ok": True, "key": key, "output_key": out_key, "width": width, "height": height}

    raise Refused(f"Unsupported pixel action: {action!r}")
