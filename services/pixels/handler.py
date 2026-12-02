"""Deterministic Python 3.13 pixel Lambda foundation for Papa.

Security invariants:
- No database credentials, no provider API keys, no outbound internet calls.
- Opaque S3 object keys only (strict regex, zero path traversal).
- Hard bounds on pixel count and byte size before image decoding.
"""

from __future__ import annotations

import os
import re
import sys
import tempfile
from typing import Any

from PIL import Image

Image.MAX_IMAGE_PIXELS = 40_000_000
MAX_BYTES = 12_000_000
FORMATS = ["JPEG", "PNG", "WEBP"]

# Opaque object keys: e.g. obj/<hex-or-uuid>.<ext>
OPAQUE_KEY_RE = re.compile(r"^obj/[a-f0-9-]{16,64}\.(?:jpg|jpeg|png|webp)$")


class Refused(ValueError):
    """Raised when an input violates pixel safety or 4:5 invariants."""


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


def lambda_handler(event: dict[str, Any], _context: Any = None) -> dict[str, Any]:
    action = event.get("action")
    if action == "health":
        return {
            "ok": True,
            "service": "papa-pixels",
            "python": sys.version.split()[0],
        }

    if action == "verify_s3_4x5":
        import boto3

        bucket = os.environ.get("MEDIA_BUCKET", "")
        key = event.get("key")
        if not bucket or not is_opaque_key(key):
            raise Refused("Invalid opaque media key or missing MEDIA_BUCKET.")

        s3 = boto3.client("s3")
        with tempfile.NamedTemporaryFile(suffix=".img") as tmp:
            s3.download_file(bucket, key, tmp.name)
            width, height = verify_four_by_five(tmp.name)
            return {"ok": True, "key": key, "width": width, "height": height, "aspect": "4:5"}

    raise Refused(f"Unsupported pixel action: {action!r}")
