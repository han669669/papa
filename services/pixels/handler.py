"""Deterministic Python 3.13 pixel Lambda for Papa.

Security invariants:
- No database credentials, no provider API keys, no outbound internet calls.
- Opaque S3 object keys only (strict regex, zero path traversal).
- Hard bounds on pixel count and byte size before image decoding.
"""

from __future__ import annotations

import io
import itertools
import os
import re
import sys
import tempfile
import unicodedata
import zipfile
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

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


def apply_photo_finish(src_path: str, dst_path: str) -> tuple[int, int]:
    """Deterministic real-camera pastel-shoulder highlight roll-off (preserves 4:5 geometry and alpha)."""
    width, height = verify_four_by_five(src_path)
    with Image.open(src_path, formats=FORMATS) as img:
        has_alpha = img.mode in ("RGBA", "LA") or "transparency" in img.info
        if has_alpha:
            rgba = img.convert("RGBA")
            rgb_arr = np.asarray(rgba, dtype=np.float32)
            rgb = rgb_arr[..., :3] / 255.0
            alpha = rgb_arr[..., 3:4].astype(np.uint8)
        else:
            rgb = np.asarray(img.convert("RGB"), dtype=np.float32) / 255.0
            alpha = None

    # Gentle highlight shoulder above 0.85 to tame clipped synthetic highlights
    shoulder = 0.85
    above = rgb > shoulder
    rgb = np.where(above, shoulder + (1.0 - shoulder) * np.tanh((rgb - shoulder) / (1.0 - shoulder)), rgb)
    out_rgb = np.clip(np.round(rgb * 255.0), 0, 255).astype(np.uint8)
    if alpha is not None:
        out_rgba = np.concatenate([out_rgb, alpha], axis=-1)
        Image.fromarray(out_rgba, mode="RGBA").save(dst_path, format="PNG", optimize=True)
    else:
        Image.fromarray(out_rgb, mode="RGB").save(dst_path, format="PNG", optimize=True)
    return width, height


def verify_reference_image(path: str) -> dict[str, Any]:
    """Validate an uploaded visual reference image (non-animated, safe size/pixels, any aspect)."""
    size = os.path.getsize(path)
    if size <= 0 or size > MAX_BYTES:
        raise Refused(f"Reference image byte size {size} exceeds limit {MAX_BYTES}.")
    with Image.open(path, formats=FORMATS) as img:
        if getattr(img, "is_animated", False) or getattr(img, "n_frames", 1) > 1:
            raise Refused("Animated reference images are not supported.")
        width, height = img.size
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
    }


def _foreground_aspect_ratio(img: Image.Image) -> tuple[float, float]:
    """Estimate foreground subject bounding-box aspect ratio (w/h) and tonal std.

    Downsamples large images to <=512px max side to bound memory, using alpha mask when transparent.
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
            return 0.0, std
        bw = int(xs.max() - xs.min() + 1)
        bh = int(ys.max() - ys.min() + 1)
        return bw / max(1, bh), std

    gray = 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]
    std = float(gray.std())
    border = np.concatenate([gray[0, :], gray[-1, :], gray[:, 0], gray[:, -1]])
    bg = float(np.median(border))
    diff = np.abs(gray - bg)
    thresh = max(12.0, float(diff.mean() + 0.75 * diff.std()))
    ys, xs = np.where(diff >= thresh)
    if ys.size < 16 or xs.size < 16:
        return 0.0, std
    bw = int(xs.max() - xs.min() + 1)
    bh = int(ys.max() - ys.min() + 1)
    return bw / max(1, bh), std


def check_product_lock_proportions(creative_path: str, reference_path: str) -> dict[str, Any]:
    """Deterministic product-lock check comparing creative foreground silhouette aspect ratio against reference."""
    c_w, c_h = verify_four_by_five(creative_path)
    ref_meta = verify_reference_image(reference_path)
    with Image.open(creative_path, formats=FORMATS) as c_img, Image.open(reference_path, formats=FORMATS) as r_img:
        r_upright = ImageOps.exif_transpose(r_img)
        # Use 90% central canvas so large full-frame product shots are not clipped
        mx, my = int(c_w * 0.05), int(c_h * 0.05)
        hero_crop = c_img.crop((mx, my, c_w - mx, c_h - my))
        hero_ratio, hero_std = _foreground_aspect_ratio(hero_crop)
        ref_ratio, ref_std = _foreground_aspect_ratio(r_upright)
    ratio_delta = 1.0 if (hero_ratio <= 0.0 or ref_ratio <= 0.0) else abs(hero_ratio - ref_ratio) / max(ref_ratio, 1e-6)
    passes = hero_std >= 4.0 and ref_std >= 2.0 and hero_ratio > 0.0 and ref_ratio > 0.0 and ratio_delta <= 0.35
    return {
        "ok": True,
        "passes_product_lock": passes,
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


def _fit(draw: ImageDraw.ImageDraw, text: str, size: int, min_size: int, weight: int, max_width: int, max_lines: int):
    while True:
        font = _font(size, weight)
        lines = _wrap(draw, text, font, max_width)
        widest = max((draw.textlength(line, font=font) for line in lines), default=0)
        if (len(lines) <= max_lines and widest <= max_width) or size <= min_size:
            if widest > max_width:
                raise Refused("Copy contains a word that does not fit the ad width.")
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
        h_font, h_lines = _fit(draw, headline.strip(), int(width * 0.088), int(width * 0.05), 600, max_width, 3)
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
                res = compose_ad(src, dst, event.get("headline"), event.get("subline"), logo_path)
                s3.upload_file(dst, bucket, out_key, ExtraArgs={"ContentType": "image/png"})
                return {**res, "key": key, "output_key": out_key}

            if action == "photo_finish_s3":
                out_key = event.get("output_key")
                if not is_opaque_key(out_key):
                    raise Refused("Invalid opaque output_key.")
                dst = os.path.join(td, "dst.png")
                width, height = apply_photo_finish(src, dst)
                s3.upload_file(dst, bucket, out_key, ExtraArgs={"ContentType": "image/png"})
                return {"ok": True, "key": key, "output_key": out_key, "width": width, "height": height}

    raise Refused(f"Unsupported pixel action: {action!r}")
