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

            # A dark patch in one sub-cell of an otherwise bright band must fail dark-text contrast
            patched = Image.new("RGB", (1024, 1280), color=(245, 243, 238))
            patch_arr = np.asarray(patched).copy()
            patch_arr[50:260, 60:320] = (25, 27, 25)
            patched_path = os.path.join(td, "patched.png")
            Image.fromarray(patch_arr).save(patched_path)
            patched_res = handler.check_headline_zone_contrast(patched_path, text_rgb=(25, 27, 25), zone="top")
            self.assertFalse(patched_res["passes_lc40"])

    def test_photo_finish_tames_clipped_highlights_and_keeps_4x5_and_alpha(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            src = os.path.join(td, "hot.png")
            dst = os.path.join(td, "finished.png")
            Image.new("RGB", (1024, 1280), color=(255, 255, 255)).save(src)
            w, h = handler.apply_photo_finish(src, dst)
            self.assertEqual((w, h), (1024, 1280))
            out_arr = np.asarray(Image.open(dst))
            self.assertLess(int(out_arr.max()), 255)
            self.assertGreater(int(out_arr.min()), 235)

            rgba_src = os.path.join(td, "alpha.png")
            rgba_dst = os.path.join(td, "alpha_out.png")
            Image.new("RGBA", (1024, 1280), color=(255, 255, 255, 0)).save(rgba_src)
            handler.apply_photo_finish(rgba_src, rgba_dst)
            out_img = Image.open(rgba_dst)
            self.assertEqual(out_img.mode, "RGBA")
            self.assertEqual(int(np.asarray(out_img)[0, 0, 3]), 0)

    def test_health_action(self) -> None:
        res = handler.lambda_handler({"action": "health"})
        self.assertTrue(res["ok"])
        self.assertEqual(res["service"], "papa-pixels")

    def test_verify_reference_and_product_lock(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            # Tall bottle packshot (foreground aspect ratio ~0.5: 100w x 200h) on light studio background
            ref_path = os.path.join(td, "ref.png")
            ref_arr = np.full((300, 300, 3), 245, dtype=np.uint8)
            ref_arr[50:250, 100:200] = (30, 50, 90)
            Image.fromarray(ref_arr).save(ref_path)
            meta = handler.verify_reference_image(ref_path)
            self.assertEqual((meta["width"], meta["height"]), (300, 300))

            # Matching tall bottle silhouette in 4:5 creative center passes product lock
            good_path = os.path.join(td, "good_4x5.png")
            good_arr = np.full((1280, 1024, 3), 245, dtype=np.uint8)
            good_arr[340:940, 362:662] = (40, 60, 100)  # 300w x 600h => ratio 0.5
            Image.fromarray(good_arr).save(good_path)
            good_lock = handler.check_product_lock_proportions(good_path, ref_path)
            self.assertTrue(good_lock["passes_product_lock"])

            # Wide horizontal box silhouette in 4:5 creative fails product lock against tall bottle
            wrong_shape_path = os.path.join(td, "wrong_shape_4x5.png")
            wrong_arr = np.full((1280, 1024, 3), 245, dtype=np.uint8)
            wrong_arr[580:700, 260:760] = (40, 60, 100)  # 500w x 120h => ratio ~4.17
            Image.fromarray(wrong_arr).save(wrong_shape_path)
            wrong_lock = handler.check_product_lock_proportions(wrong_shape_path, ref_path)
            self.assertFalse(wrong_lock["passes_product_lock"])

            # Blank canvas also fails product lock
            blank_path = os.path.join(td, "blank_4x5.png")
            Image.new("RGB", (1024, 1280), color=(240, 240, 240)).save(blank_path)
            bad_lock = handler.check_product_lock_proportions(blank_path, ref_path)
            self.assertFalse(bad_lock["passes_product_lock"])

            # Transparent black RGBA packshot preserves alpha silhouette
            rgba_ref = os.path.join(td, "rgba_ref.png")
            rgba_arr = np.zeros((300, 300, 4), dtype=np.uint8)
            rgba_arr[50:250, 100:200] = (10, 10, 10, 255)
            Image.fromarray(rgba_arr, mode="RGBA").save(rgba_ref)
            rgba_lock = handler.check_product_lock_proportions(good_path, rgba_ref)
            self.assertTrue(rgba_lock["passes_product_lock"])

    def test_compose_places_exact_copy_and_logo(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            src, dst, logo = (os.path.join(td, n) for n in ("src.png", "dst.png", "logo.png"))
            # A mid-grey scene has poor contrast for both inks, so the scrim must act.
            Image.new("RGB", (1024, 1280), (128, 128, 128)).save(src)
            Image.new("RGBA", (400, 100), (255, 0, 0, 255)).save(logo)
            res = handler.compose_ad(src, dst, "Steeped 18 hours. Never bitter.", "Zero sugar.", logo)
            self.assertTrue(res["copy_exact"])
            self.assertEqual(" ".join(res["headline_lines"]), "Steeped 18 hours. Never bitter.")
            self.assertGreaterEqual(res["apca_lc"], 40.0)
            self.assertTrue(res["logo_placed"])
            with Image.open(dst) as out:
                self.assertEqual(out.size, (1024, 1280))
                # The logo is the real pixels, bottom left.
                self.assertEqual(out.convert("RGB").getpixel((90, 1280 - 80)), (255, 0, 0))
                # The scene below the copy and scrim is not changed.
                self.assertEqual(out.convert("RGB").getpixel((512, 900)), (128, 128, 128))
            with self.assertRaises(handler.Refused):
                handler.compose_ad(src, dst, "x" * 201, None, None)
            with self.assertRaises(handler.Refused):
                handler.compose_ad(src, dst, "Line\x07bell", None, None)
            # Everything the brief form accepts can be placed: a non-breaking space and a 200-character subline.
            res = handler.compose_ad(src, dst, "Zero\u00a0sugar. Always.", "word " * 39 + "ends.", None)
            self.assertTrue(res["copy_exact"])
            # A character the font cannot draw is a copy mismatch, not a pass.
            self.assertFalse(handler.compose_ad(src, dst, "日本の朝", None, None)["copy_exact"])
            # The same answer is available before a scene is bought.
            self.assertTrue(handler.lambda_handler({"action": "check_copy", "headline": "Six cartons. Ready to pour."})["placeable"])
            self.assertFalse(handler.lambda_handler({"action": "check_copy", "headline": "日本の朝"})["placeable"])
            self.assertFalse(handler.lambda_handler({"action": "check_copy", "headline": "W" * 120})["placeable"])
            # A scene-only ad gets no text.
            res = handler.compose_ad(src, dst, None, None, None)
            self.assertNotIn("headline_lines", res)

    def test_pack_holds_png_jpeg_and_manifest(self) -> None:
        import zipfile

        with tempfile.TemporaryDirectory() as td:
            src, dst = os.path.join(td, "a.png"), os.path.join(td, "pack.zip")
            Image.new("RGB", (1536, 1920), (40, 90, 60)).save(src)
            res = handler.build_pack([(src, "final-01")], '{"version":"papa.export.v1"}', dst)
            self.assertEqual(res["files"], ["png/final-01.png", "jpeg/final-01.jpg", "manifest.json"])
            with zipfile.ZipFile(dst) as pack:
                self.assertEqual(sorted(pack.namelist()), ["jpeg/final-01.jpg", "manifest.json", "png/final-01.png"])
                for name, fmt in (("png/final-01.png", "PNG"), ("jpeg/final-01.jpg", "JPEG")):
                    with Image.open(pack.open(name)) as img:
                        self.assertEqual((img.format, img.size), (fmt, (1536, 1920)))
        # Path tricks in file names and keys are refused before any download.
        os.environ["MEDIA_BUCKET"] = "test-bucket"
        bad = handler.lambda_handler(
            {
                "action": "pack_s3",
                "items": [{"key": "obj/9f86d081-884c-7d65-9a2f-eaa0c55ad015.png", "name": "../x"}],
                "manifest": "{}",
                "output_key": "obj/9f86d081-884c-7d65-9a2f-eaa0c55ad015.zip",
            }
        )
        self.assertEqual(bad["error"], "refused")

    def test_safe_s3_download_rejects_oversized(self) -> None:
        class FakeS3:
            def head_object(self, **_kwargs):
                return {"ContentLength": handler.MAX_BYTES + 1}

            def download_file(self, *_args):
                raise AssertionError("Should not download oversized object")

        with self.assertRaises(handler.Refused):
            handler._safe_s3_download(FakeS3(), "bucket", "obj/test.png", "/tmp/unused")


if __name__ == "__main__":
    unittest.main()
