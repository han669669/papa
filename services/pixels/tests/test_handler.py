import os
import tempfile
import unittest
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

    def test_health_action(self) -> None:
        res = handler.lambda_handler({"action": "health"})
        self.assertTrue(res["ok"])
        self.assertEqual(res["service"], "papa-pixels")


if __name__ == "__main__":
    unittest.main()
