import os
import tempfile
import unittest
import numpy as np
from PIL import Image

import handler


class TestPixelsHandler(unittest.TestCase):
    def test_opaque_key_validation(self) -> None:
        self.assertTrue(handler.is_opaque_key("obj/9f86d081-884c-7d65-9a2f-eaa0c55ad015.png"))
        self.assertFalse(handler.is_opaque_key("brands/acme/logo.png"))
        self.assertFalse(handler.is_opaque_key("obj/../secret.png"))
        self.assertFalse(handler.is_opaque_key("obj/short.png"))

    def test_verify_four_by_five_accepts_4x5_and_rejects_square(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            good = os.path.join(td, "good.png")
            Image.new("RGB", (1024, 1280), color=(245, 243, 238)).save(good)
            self.assertEqual(handler.verify_four_by_five(good), (1024, 1280))

            bad = os.path.join(td, "bad.png")
            Image.new("RGB", (1000, 1000), color=(245, 243, 238)).save(bad)
            with self.assertRaises(handler.Refused):
                handler.verify_four_by_five(bad)

    def test_apca_contrast_and_headline_zone_gate(self) -> None:
        self.assertGreater(handler.apca_contrast_lc((25, 27, 25), (245, 243, 238)), 90.0)
        self.assertLess(handler.apca_contrast_lc((220, 220, 220), (245, 243, 238)), 25.0)

        with tempfile.TemporaryDirectory() as td:
            light_bg = os.path.join(td, "light.png")
            Image.new("RGB", (1024, 1280), color=(245, 243, 238)).save(light_bg)
            good = handler.check_headline_zone_contrast(light_bg, text_rgb=(25, 27, 25), zone="top")
            self.assertTrue(good["passes_lc40"])
            bad = handler.check_headline_zone_contrast(light_bg, text_rgb=(230, 228, 224), zone="top")
            self.assertFalse(bad["passes_lc40"])

    def test_photo_finish_tames_clipped_highlights_and_keeps_4x5(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "hot.png")
            dst = os.path.join(td, "finished.png")
            Image.new("RGB", (1024, 1280), color=(255, 255, 255)).save(src)
            w, h = handler.apply_photo_finish(src, dst)
            self.assertEqual((w, h), (1024, 1280))
            out_arr = np.asarray(Image.open(dst))
            self.assertLess(int(out_arr.max()), 255)
            self.assertGreater(int(out_arr.min()), 235)

    def test_health_action(self) -> None:
        res = handler.lambda_handler({"action": "health"})
        self.assertTrue(res["ok"])
        self.assertEqual(res["service"], "papa-pixels")


if __name__ == "__main__":
    unittest.main()
