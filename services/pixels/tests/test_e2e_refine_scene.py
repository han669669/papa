"""The refine step of the paid live test asks for a backdrop that its own near-white logo can stand on.

Offline: the real test logo and the real logo check, on drawn backdrops. It does not prove what fal.ai paints.
"""
import re
import tempfile
import unittest
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageColor

import handler

SCRIPTS = Path(__file__).resolve().parents[3] / "scripts"
LOGO = SCRIPTS / "fixtures" / "e2e-logo.png"
PRODUCT = SCRIPTS / "fixtures" / "e2e-product.png"
SIZE = (1817, 2272)
PALE = "#E8E4DC"  # a sample of the old "pale stone" and "empty pale space"


def refine_scene() -> str:
    """The scene that the live test really sends."""
    found = re.findall(r'const round = \{ scene: "([^"]+)"', (SCRIPTS / "e2e-live.mjs").read_text(encoding="utf-8"))
    assert len(found) == 1, "the refine scene of the live test was not found"
    return found[0]


def compose(picture: Image.Image) -> dict[str, Any]:
    with tempfile.TemporaryDirectory() as td:
        src, dst = str(Path(td, "src.png")), str(Path(td, "dst.png"))
        picture.save(src)
        return handler.house_compose(src, dst, "Steeped 18 hours.", "Poured over ice.", str(LOGO))


def logo_faults(result: dict[str, Any]) -> list[dict[str, Any]]:
    return [d for d in result["defects"] if d["code"] == "LOGO_NOT_PLACED"]


class TestE2eRefineScene(unittest.TestCase):
    def assert_refused(self, picture: Image.Image, why: str) -> None:
        result = compose(picture)
        self.assertFalse(result["logo_placed"])
        faults = logo_faults(result)
        self.assertEqual([d["severity"] for d in faults], ["critical"])
        self.assertIn(why, faults[0]["message"])

    def assert_placed(self, picture: Image.Image) -> None:
        result = compose(picture)
        self.assertTrue(result["logo_placed"], result["defects"])
        self.assertEqual(logo_faults(result), [])

    def test_the_old_pale_backdrop_fails_the_contrast_rule(self) -> None:
        self.assert_refused(Image.new("RGB", SIZE, PALE), "APCA")

    def test_the_scene_asks_for_a_backdrop_that_passes(self) -> None:
        scene = refine_scene()
        colours = re.findall(r"#[0-9A-Fa-f]{6}\b", scene)
        self.assertEqual(len(colours), 1, scene)
        self.assertIn("empty dark space at the top", scene)
        self.assertNotRegex(scene, r"(?i)\b(pale|white|bright|cream)\b")
        self.assert_placed(Image.new("RGB", SIZE, colours[0]))
        # Soft light can lift the backdrop: a mid grey still passes.
        rgb = ImageColor.getrgb(colours[0])
        self.assert_placed(Image.new("RGB", SIZE, tuple(c + 60 for c in rgb)))

    def test_a_real_dark_photo_passes(self) -> None:
        with Image.open(PRODUCT) as photo:
            self.assert_placed(photo.convert("RGB").resize(SIZE))

    def test_a_dark_set_with_a_pale_top_still_fails(self) -> None:
        # Light falls off from pale at the top to dark at the foot, with no hard edge that could read as the product.
        fall = np.linspace(ImageColor.getrgb(PALE), (30, 30, 28), SIZE[1])[:, None, :]
        self.assert_refused(Image.fromarray(np.broadcast_to(fall, (SIZE[1], SIZE[0], 3)).astype(np.uint8)), "APCA")

    def test_a_busy_dark_top_still_fails(self) -> None:
        dark = np.full((SIZE[1], SIZE[0], 3), 30, dtype=np.uint8)
        dark[: int(SIZE[1] * 0.15)][(np.indices((int(SIZE[1] * 0.15), SIZE[0])) // 24).sum(axis=0) % 2 == 0] = 90
        self.assert_refused(Image.fromarray(dark), "busy")


if __name__ == "__main__":
    unittest.main()
