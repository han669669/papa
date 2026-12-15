import os
import re
import tempfile
import unittest
from unittest import mock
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

    def test_house_finish_is_the_a11_finish_and_repeatable(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            src, one, two = (os.path.join(td, n) for n in ("scene.png", "one.png", "two.png"))
            rng = np.random.default_rng(1)
            Image.fromarray(rng.integers(60, 200, (1280, 1024, 3), dtype=np.uint8)).save(src)
            self.assertEqual(handler.house_finish(src, one), (1024, 1280))
            handler.house_finish(src, two)
            with Image.open(one) as a, Image.open(two) as b:
                self.assertEqual(a.size, (1024, 1280))
                # The fixed seed gives the same grain each time; the finish changes the picture.
                self.assertTrue(np.array_equal(np.asarray(a), np.asarray(b)))
                self.assertFalse(np.array_equal(np.asarray(a.convert("RGB")), np.asarray(Image.open(src).convert("RGB"))))
            with self.assertRaises(handler.Refused):
                Image.new("RGB", (1000, 1000)).save(src)
                handler.house_finish(src, one)

    def test_idea_copy_style(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            src, dst = (os.path.join(td, n) for n in ("src.png", "dst.png"))
            Image.new("RGB", (1024, 1280), (240, 236, 228)).save(src)
            for style, head, sub in [("auto", "upper", "asis"), ("as_typed", "asis", "asis"), ("upper", "upper", "upper")]:
                with self.subTest(style=style), mock.patch.object(handler, "_run_tool", wraps=handler._run_tool) as run:
                    result = handler.house_compose(src, dst, "Lunch, sorted.", "Oats and dates.",
                                                  headline_case=style, subline_case=style,
                                                  accent_word="lunch,", accent_colour="#902010")
                    self.assertTrue(result["copy_exact"])
                    args = run.call_args.args[1]
                    self.assertEqual(args[args.index("--case") + 1], head)
                    self.assertEqual(args[args.index("--sub-case") + 1], sub)
                    with Image.open(dst) as out:
                        self.assertTrue(np.any(np.all(np.asarray(out.convert("RGB")) == (144, 32, 16), axis=2)))
            for word, accent in [("Café", "Cafe\u0301"), ("Cafe\u0301", "Café")]:
                with self.subTest(word=word), mock.patch.object(handler, "_run_tool", wraps=handler._run_tool) as run:
                    result = handler.house_compose(src, dst, f"{word} time", accent_word=accent, accent_colour="#902010")
                    self.assertTrue(result["copy_exact"])
                    self.assertIn(f"--accent={word.upper()}", run.call_args.args[1])
            for invalid in ({"accent_word": "Lunch,"}, {"accent_word": "Lunch,", "accent_colour": "red"},
                            {"headline_case": "lower"}, {"subline_case": "asis"},
                            {"accent_word": "Lunch", "accent_colour": "#902010"},
                            {"accent_word": "Lunch, sorted.", "accent_colour": "#902010"}):
                with self.subTest(invalid=invalid), self.assertRaises(handler.Refused):
                    handler.house_compose(src, dst, "Lunch, sorted.", **invalid)

    def test_house_headline_needs_logo_contrast_and_preserves_label_pixels(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            src, dst, logo = (os.path.join(td, n) for n in ("src.png", "dst.png", "mark.png"))
            scene = np.full((1280, 1024, 3), 245, dtype=np.uint8)
            # A high-frequency print pattern in the product area.
            scene[700:900, 400:600:2] = 20
            Image.fromarray(scene).save(src)
            Image.new("RGB", (240, 80), "white").save(logo)
            res = handler.house_compose(src, dst, "Tea for the day", "Ten bags", logo)
            self.assertTrue(res["copy_exact"])
            self.assertFalse(res["logo_placed"])
            self.assertEqual(res["defects"][-1]["code"], "LOGO_NOT_PLACED")
            self.assertEqual(res["defects"][-1]["severity"], "critical")
            self.assertIn("APCA", res["defects"][-1]["message"])
            with Image.open(dst) as out:
                np.testing.assert_array_equal(np.asarray(out)[700:900, 400:600], scene[700:900, 400:600])

    def test_house_compose_sets_logo_and_words_or_reports_why_not(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            src, dst, logo = (os.path.join(td, n) for n in ("src.png", "dst.png", "logo.jpg"))
            Image.new("RGB", (1024, 1280), (240, 236, 228)).save(src)
            # A square JPEG logo: converted to PNG and kept under 7% of the height, so it stays above the words.
            Image.new("RGB", (300, 300), (200, 30, 30)).save(logo)
            res = handler.house_compose(src, dst, "Lunch, sorted.", "Oats and dates.", logo)
            self.assertTrue(res["copy_exact"])
            self.assertTrue(res["logo_placed"])
            self.assertEqual(res["ink"], "191B19")
            # No brand font saved: the house font, with a warning (never a silent swap).
            self.assertEqual([d["code"] for d in res["defects"]], ["BRAND_FONT_MISSING"])
            with Image.open(dst) as out:
                arr = np.asarray(out.convert("RGB"))
                self.assertEqual(out.size, (1024, 1280))
                self.assertTrue(np.allclose(arr[int(1280 * 0.08), 512], (200, 30, 30), atol=4))  # the logo, top centre
                self.assertLess(int(arr[int(1280 * 0.15):int(1280 * 0.42)].min()), 60)  # dark words in the band
                self.assertEqual(tuple(arr[1200, 512]), (240, 236, 228))  # the scene below is not changed

            # A dark scene takes light words.
            Image.new("RGB", (1024, 1280), (30, 32, 30)).save(src)
            self.assertEqual(handler.house_compose(src, dst, "Lunch, sorted.", None, None)["ink"], "FBFAF7")

            # A hard edge through the words is refused: no words, and a critical defect that blocks the final.
            arr = np.full((1280, 1024, 3), 240, dtype=np.uint8)
            arr[:, 512:] = 20
            Image.fromarray(arr).save(src)
            res = handler.house_compose(src, dst, "Lunch, sorted.", None, None)
            self.assertFalse(res["copy_exact"])
            self.assertEqual([d["code"] for d in res["defects"]], ["BRAND_FONT_MISSING", "COPY_ON_EDGE"])
            self.assertEqual(res["defects"][1]["severity"], "critical")

            # The top of a tall product inside the lower part of the band (a real refusal, 06-12-2026: a bottle cap
            # at 36% of the height). The words take the shorter band above it, in the ink and with the logo.
            arr = np.full((1280, 1024, 3), (240, 236, 228), dtype=np.uint8)
            arr[int(1280 * 0.36):1100, 430:594] = (40, 28, 20)
            Image.fromarray(arr).save(src)
            # The house area alone refuses it: by its edge when no object top is known, by the object top when it is.
            with mock.patch.object(handler, "HOUSE_AREAS", (handler.HOUSE_AREA,)), mock.patch.object(handler, "object_top", lambda _p: None), \
                    mock.patch.object(handler, "side_columns", lambda _t: []):
                alone = handler.house_compose(src, dst, "Steeped 18 hours.", "Poured over ice.", logo)
            self.assertEqual([d["code"] for d in alone["defects"]], ["BRAND_FONT_MISSING", "COPY_ON_EDGE"])
            # A centred product that reaches 18% of the height leaves no room above it, and its sides are too narrow for
            # a 5% headline: no words, and a critical that says why and what to change.
            high = arr.copy()
            high[int(1280 * 0.18):int(1280 * 0.36), 430:594] = (40, 28, 20)
            Image.fromarray(high).save(src)
            refused = handler.house_compose(src, dst, "Steeped 18 hours.", "Poured over ice.", logo)
            self.assertFalse(refused["copy_exact"])
            self.assertIn(refused["defects"][-1]["code"], ("COPY_ON_PRODUCT", "COPY_DOES_NOT_FIT"))
            self.assertEqual(refused["defects"][-1]["severity"], "critical")
            self.assertIn("make the scene with the product lower or to one side", refused["defects"][-1]["message"])

            # The same high product to one side (Phase 4: product tops at 25% to 34% left no band): the words go in the
            # measured column beside it, left-aligned under the logo, and nothing is set on or over the product.
            side = np.full((1280, 1024, 3), (240, 236, 228), dtype=np.uint8)
            side[int(1280 * 0.22):1100, 640:840] = (40, 28, 20)
            Image.fromarray(side).save(src)
            tops = handler.free_tops(src)
            # The wide blur spreads an edge by about a strip and 3% of the height: the safe side.
            self.assertEqual(tops[:22], [1.0] * 22)  # plain left of x = 0.55
            self.assertTrue(all(0.18 <= t <= 0.23 for t in tops[25:33]))  # the product's top, at 22%
            columns = handler.side_columns(tops)
            self.assertEqual([c[0] for c in columns], ["left column"])
            self.assertLessEqual(columns[0][2], 640 / 1024 - handler.COLUMN_GAP + 0.001)
            res = handler.house_compose(src, dst, "Four weeks, for six dollars.", "US$6 for 30ml.", logo)
            self.assertTrue(res["copy_exact"])
            self.assertEqual(res["layout"], "left column")
            self.assertTrue(res["logo_placed"])
            with Image.open(dst) as out:
                placed = np.asarray(out.convert("RGB"))
                self.assertLess(int(placed[int(1280 * 0.15):int(1280 * 0.5), 72:560].min()), 60)  # the words, at the left
                self.assertTrue((placed[:, 590:] == side[:, 590:]).all())  # nothing beside or on the product
                self.assertTrue(np.allclose(placed[int(1280 * 0.08), 80], (200, 30, 30), atol=4))  # the logo heads the column
            Image.fromarray(arr).save(src)
            res = handler.house_compose(src, dst, "Steeped 18 hours.", "Poured over ice.", logo)
            self.assertTrue(res["copy_exact"])
            self.assertLessEqual(float(re.search(r"bottom ([0-9.]+)% of the height", res["report"]).group(1)), 32.0)  # 4% above the top
            self.assertTrue(res["logo_placed"])
            self.assertEqual([d["code"] for d in res["defects"]], ["BRAND_FONT_MISSING"])
            with Image.open(dst) as out:
                placed = np.asarray(out.convert("RGB"))
                self.assertLess(int(placed[int(1280 * 0.15):int(1280 * 0.33)].min()), 60)  # the words, above the product
                self.assertTrue((placed[int(1280 * 0.335):] == arr[int(1280 * 0.335):]).all())  # nothing set on or beside it

            # Window shadows that read as an object at 25% of the height (Phase 4 v2, 12-12-2026): the only area left is
            # 6% high, and the words came out small (here 50 px, 3.9% of the height; on the draft about 1%). Under MIN_HEAD the words do not fit: a critical, no words.
            Image.new("RGB", (1024, 1280), (200, 210, 190)).save(src)
            with mock.patch.object(handler, "object_top", lambda _p: 0.25), mock.patch.object(handler, "free_tops", lambda _p: [0.25] * handler.STRIPS):
                with mock.patch.object(handler, "MIN_HEAD", 0.0):  # with no floor, the words were set, tiny
                    self.assertTrue(handler.house_compose(src, dst, "Four weeks, for six dollars.", "US$6 for 30ml.", None)["copy_exact"])
                tiny = handler.house_compose(src, dst, "Four weeks, for six dollars.", "US$6 for 30ml.", None)
            self.assertFalse(tiny["copy_exact"])
            self.assertEqual(tiny["defects"][-1]["code"], "COPY_DOES_NOT_FIT")
            self.assertEqual(tiny["defects"][-1]["severity"], "critical")

            # A pale dropper tip on a cream wall (Phase 4, 11-12-2026): too soft for the edge check, so the words once ran
            # down onto it. The object top is found, and the words end at least 4% of the height above it.
            arr = np.full((1280, 1024, 3), (238, 229, 216), dtype=np.uint8)
            arr[int(1280 * 0.39):int(1280 * 0.47), 492:532] = (255, 255, 255)
            arr[int(1280 * 0.47):1100, 420:604] = (226, 228, 226)
            Image.fromarray(arr).save(src)
            top = handler.object_top(src)
            self.assertAlmostEqual(top, 0.39, delta=0.01)
            res = handler.house_compose(src, dst, "Water-based, with no oil or alcohol.", "10% niacinamide, 1% zinc, vegan.", logo)
            self.assertTrue(res["copy_exact"])
            bottom = float(re.search(r"bottom ([0-9.]+)% of the height", res["report"]).group(1))
            self.assertLessEqual(bottom, top * 100 - 4)
            # A product that rises into the logo band is found there. A dark edge on a light wall is found up to 3% high
            # (the wide blur spreads it upwards): the safe side, the words sit a little higher.
            tall = np.full((1280, 1024, 3), (238, 229, 216), dtype=np.uint8)
            tall[int(1280 * 0.08):1100, 470:554] = (60, 50, 40)
            Image.fromarray(tall).save(src)
            self.assertTrue(0.05 <= handler.object_top(src) <= 0.08)
            # A plain scene has no object, and a split that runs from the top is the backdrop, not an object.
            Image.new("RGB", (1024, 1280), (240, 236, 228)).save(src)
            self.assertIsNone(handler.object_top(src))
            split = np.full((1280, 1024, 3), 240, dtype=np.uint8)
            split[:, 512:] = 20
            Image.fromarray(split).save(src)
            self.assertIsNone(handler.object_top(src))

            # Image only: the logo alone. A busy top refuses the logo: a critical defect, so the ad cannot go on.
            Image.new("RGB", (1024, 1280), (240, 236, 228)).save(src)
            self.assertTrue(handler.house_compose(src, dst, None, None, logo)["logo_placed"])
            noisy = np.random.default_rng(2).integers(0, 255, (1280, 1024, 3), dtype=np.uint8)
            Image.fromarray(noisy).save(src)
            res = handler.house_compose(src, dst, None, None, logo)
            self.assertFalse(res["logo_placed"])
            self.assertEqual([(d["code"], d["severity"]) for d in res["defects"]], [("LOGO_NOT_PLACED", "critical")])
            with self.assertRaises(handler.Refused):
                handler.house_compose(src, dst, "x" * 201, None, None)

    def test_brand_font_is_fetched_by_name_or_the_house_font_is_used_with_a_warning(self) -> None:
        calls: list[tuple[str, int]] = []
        real = handler.headline_tool.google_font
        try:
            # Google Fonts has the family at 700, not 800: the nearest heavy weight is used for the headline.
            def google_font(family: str, wght: int, cache: str) -> str | None:
                calls.append((family, wght))
                return handler.FONT_PATH if wght != 800 else None

            handler.headline_tool.google_font = google_font
            head, sub, note = handler.brand_fonts("DM Sans", "Lunch, sorted.", "Oats and dates.")
            self.assertEqual((head, sub, note), (handler.FONT_PATH, handler.FONT_PATH, None))
            self.assertEqual(calls, [("DM Sans", 800), ("DM Sans", 700), ("DM Sans", 600)])

            # Not on Google Fonts (or no network): the house font and a warning, and the words are still set.
            handler.headline_tool.google_font = lambda family, wght, cache: None
            head, _, note = handler.brand_fonts("Not A Real Font", "Lunch, sorted.", None)
            self.assertEqual(head, handler.FONT_PATH)
            self.assertEqual((note["code"], note["severity"]), ("BRAND_FONT_NOT_USED", "warning"))
            with tempfile.TemporaryDirectory() as td:
                src, dst = os.path.join(td, "src.png"), os.path.join(td, "dst.png")
                Image.new("RGB", (1024, 1280), (240, 236, 228)).save(src)
                res = handler.house_compose(src, dst, "Lunch, sorted.", None, None, "Not A Real Font")
                self.assertTrue(res["copy_exact"])
                self.assertEqual([d["code"] for d in res["defects"]], ["BRAND_FONT_NOT_USED"])

            # The name goes into a font URL: anything but letters, digits and single spaces is refused.
            for bad in ("DM Sans&text=x", "../etc", "a" * 61, "DM  Sans"):
                with self.assertRaises(handler.Refused):
                    handler.brand_fonts(bad, "Lunch.", None)
        finally:
            handler.headline_tool.google_font = real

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
            self.assertTrue(good_lock["measured"])
            self.assertTrue(wrong_lock["measured"])

            # A staged scene: the right bottle stands on a dark table that runs out of the frame. The box takes in the
            # table, so the check cannot measure the bottle and says so, rather than failing it.
            scene_path = os.path.join(td, "scene_4x5.png")
            scene_arr = np.full((1280, 1024, 3), 245, dtype=np.uint8)
            scene_arr[900:, :] = (120, 90, 60)
            scene_arr[340:940, 362:662] = (40, 60, 100)
            Image.fromarray(scene_arr).save(scene_path)
            scene_lock = handler.check_product_lock_proportions(scene_path, ref_path)
            self.assertFalse(scene_lock["passes_product_lock"])
            self.assertFalse(scene_lock["measured"])

            # A staged scene whose whole set happens to have the bottle's shape is not a pass either.
            lucky_path = os.path.join(td, "lucky_4x5.png")
            lucky_arr = np.full((1280, 1024, 3), 245, dtype=np.uint8)
            lucky_arr[0:1280, 362:662] = (40, 60, 100)  # a column from top to bottom: ratio about 0.25
            lucky_arr[64:1216, 312:712] = (40, 60, 100)  # wider in the middle: inside the checked crop the set is about 400 x 1152 px, ratio about 0.35, near the 0.5 bottle
            Image.fromarray(lucky_arr).save(lucky_path)
            lucky_lock = handler.check_product_lock_proportions(lucky_path, ref_path)
            self.assertFalse(lucky_lock["measured"])
            self.assertFalse(lucky_lock["passes_product_lock"])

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
            # A headline that needs more than 3 lines at the smallest size is refused before a scene is bought.
            self.assertFalse(handler.lambda_handler({"action": "check_copy", "headline": "word " * 39 + "ends."})["placeable"])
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
