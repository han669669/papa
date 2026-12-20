"""Small synthetic packshots. No image provider, network or customer files."""
import os
import tempfile
import unittest

import numpy as np
from PIL import Image, ImageDraw, ImageFont

import handler


INK = (30, 55, 100)
FRONT = (220, 360, 420, 680)


def carton(colour=230):
    image = Image.new("RGB", (640, 800), (colour,) * 3)
    ImageDraw.Draw(image).rectangle(FRONT, fill=INK)
    return image


def bottle(offset=0, tilt=0):
    image = Image.new("RGB", (640, 800), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((220, 400, 420, 720), fill=INK)
    x = 320 + offset
    draw.polygon([(x - 50 + tilt, 300), (x + 50 + tilt, 300), (x + 50, 400), (x - 50, 400)], fill=INK)
    return image


class TestScene(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.src = os.path.join(directory.name, "scene.png")
        self.ref = os.path.join(directory.name, "reference.png")

    def check(self, image, reference):
        image.save(self.src)
        reference.save(self.ref)
        return handler.check_product_lock_proportions(self.src, self.ref)

    def test_texture_sweep_soft_shadow_and_prop_at_frame_edge(self):
        y, x = np.mgrid[:800, :640]
        shadow = 60 * np.exp(-((x - 440) / 140) ** 2 - ((y - 680) / 18) ** 2)
        grey = 235 - 80 * x / 640 - shadow + np.random.default_rng(8).normal(0, 6, x.shape)
        image = Image.fromarray(grey.clip(0, 255).astype("uint8")).convert("RGB")
        draw = ImageDraw.Draw(image)
        draw.rectangle((0, 450, 100, 660), fill="brown")
        draw.rectangle(FRONT, fill=INK)
        result = self.check(image, carton())
        self.assertTrue(result["measured"])
        self.assertTrue(result["passes_product_lock"])
        self.assertLess(result["aspect_ratio_delta"], .02)
        self.assertEqual(result["defects"], [])

    def test_two_similar_objects_are_ambiguous(self):
        image = carton()
        ImageDraw.Draw(image).rectangle((20, 360, 190, 680), fill=INK)
        self.assertFalse(self.check(image, carton())["measured"])
        self.assertFalse(self.check(carton(), image)["measured"])

    def test_thin_cast_shadow_does_not_add_width(self):
        image = carton()
        ImageDraw.Draw(image).rectangle((420, 674, 600, 680), fill="#646464")
        result = self.check(image, carton())
        self.assertTrue(result["passes_product_lock"])
        self.assertLess(result["aspect_ratio_delta"], .02)

    def test_open_outline_never_measures_the_print_panel_alone(self):
        image = Image.new("RGB", (640, 800), "white")
        draw = ImageDraw.Draw(image)
        draw.line([(220, 620), (220, 360), (420, 360), (420, 620)], fill=INK, width=4)
        draw.rectangle((250, 430, 390, 550), fill=INK)
        self.assertFalse(self.check(image, carton())["measured"])

    def test_frontal_carton_thirty_percent_too_wide(self):
        image = carton()
        ImageDraw.Draw(image).rectangle((190, 360, 450, 680), fill=INK)
        result = self.check(image, carton())
        self.assertTrue(result["measured"])
        self.assertFalse(result["passes_product_lock"])

    def test_severe_taper_compared_to_rectangular_reference(self):
        image = Image.new("RGB", (640, 800), "white")
        ImageDraw.Draw(image).polygon([(260, 360), (380, 360), (420, 680), (220, 680)], fill=INK)
        result = self.check(image, carton())
        self.assertTrue(result["passes_product_lock"])
        self.assertEqual(result["defects"][0]["code"], "BOX_FACE_DISTORTED")
        self.assertEqual(result["defects"][0]["severity"], "warning")
        self.assertEqual(self.check(image, image)["defects"], [])

    def test_only_a_changed_cap_warns(self):
        for image in (bottle(offset=32), bottle(tilt=26)):
            result = self.check(image, bottle())
            self.assertTrue(result["passes_product_lock"])
            self.assertEqual(result["defects"][0]["code"], "CAP_MISALIGNED")
            self.assertEqual(self.check(image, image)["defects"], [])

    def test_reserved_band_catches_letters_and_symbols_before_composition(self):
        font = ImageFont.truetype(handler.FONT_PATH, 36)
        for mark in ("X", "SAMPLE", None):
            image = carton()
            draw = ImageDraw.Draw(image)
            if mark:
                draw.text((240, 60), mark, fill=INK, font=font)
            else:
                draw.ellipse((70, 70, 130, 130), outline=INK, width=9)
            result = self.check(image, carton())
            self.assertTrue(result["passes_product_lock"])
            self.assertEqual(result["defects"][0]["code"], "BACKDROP_MARK")
        image = carton()
        ImageDraw.Draw(image).text((240, 420), "SAMPLE", fill="white", font=font)
        self.assertEqual(self.check(image, carton())["defects"], [])

    def finish(self, image, look):
        image.save(self.src)
        handler.house_finish(self.src, self.ref, look)
        with Image.open(self.ref) as result:
            return np.array(result)

    def test_clean_paper_and_uncertain_measurements_are_unchanged(self):
        for image in (carton(), Image.new("RGB", (640, 800), "#404040")):
            np.testing.assert_array_equal(self.finish(image, "warm_studio"), np.asarray(image))

    def test_refuses_unknown_looks(self):
        for look in ("warm_stduio", "", 7, ["phone_photo"]):
            with self.assertRaises(handler.Refused):
                self.finish(carton(), look)

    def test_skip_studio_boundary_in_either_direction_and_narrow_bands(self):
        for axis in (0, 1):
            image = np.array(carton())
            band = image[:240].swapaxes(0, axis)
            band[:len(band) // 2] -= 30
            np.testing.assert_array_equal(self.finish(Image.fromarray(image), "warm_studio"), image)
        # A narrow band above a tall product is too small for a broad light estimate.
        image = Image.new("RGB", (640, 800), "#e6e6e6")
        ImageDraw.Draw(image).rectangle((220, 120, 420, 680), fill=INK)
        rgb = np.array(image)
        y, x = np.mgrid[:800, :640]
        rgb -= (30 * np.exp(-((x - 320) ** 2 + (y - 45) ** 2) / 500)).astype(np.uint8)[:, :, None]
        np.testing.assert_array_equal(self.finish(Image.fromarray(rgb), "colour_block"), rgb)

    def test_only_measured_studio_clouds_lift(self):
        image = np.array(carton())
        y, x = np.mgrid[:800, :640]
        cloud = 32 * np.exp(-((x - 300) ** 2 + (y - 100) ** 2) / 750)
        image -= cloud.astype(np.uint8)[:, :, None]
        for look in ("warm_studio", "colour_block"):
            result = self.finish(Image.fromarray(image), look)
            self.assertGreater(result[100, 300, 0], image[100, 300, 0])
            self.assertLessEqual(np.abs(result.astype(int) - image).max(), 10)
            np.testing.assert_array_equal(result[240:], image[240:])
        for look in ("phone_photo", "real_surface", "top_down"):
            np.testing.assert_array_equal(self.finish(Image.fromarray(image), look), image)

    def test_exposure_preserves_highlights_product_and_every_label_word(self):
        image = Image.new("RGB", (1817, 2272), "#404040")
        draw = ImageDraw.Draw(image)
        draw.rectangle((10, 10, 40, 40), fill=(254, 229, 128))
        draw.rectangle((640, 1060, 1170, 1730), fill="#101010")
        draw.rectangle((680, 1230, 1130, 1570), fill="white")
        font = ImageFont.truetype(handler.FONT_PATH, 36)
        label = "English Breakfast\nBlack Tea Leaves\nMorning Blend"
        draw.multiline_text((700, 1270), label, fill="black", font=font, spacing=24)
        result = self.finish(image, "real_surface")
        self.assertTrue(64 < result[300, 300, 0] <= 70)
        self.assertEqual(result.max(), 255)
        self.assertEqual(tuple(result[20, 20]), (254, 229, 128))
        np.testing.assert_array_equal(result[1060:1731, 640:1171], np.asarray(image)[1060:1731, 640:1171])
        for path in (self.src, self.ref):
            read = handler.label_read_tool.read_label(path, label)
            self.assertEqual(read["verdict"], "pass", read)
            self.assertEqual(read["read"], read["total"])

    def pack(self, fill, backdrop=(230, 230, 230)):
        image = Image.new("RGB", (640, 800), backdrop)
        ImageDraw.Draw(image).rectangle(FRONT, fill=fill)
        return image

    def test_pack_colour_shift_warns_on_noticeable_hue_cast_and_desaturation(self):
        cases = [
            ("red to orange", (195, 35, 35), (225, 115, 25), (230, 230, 230)),
            ("white to blue", (235, 233, 230), (175, 200, 238), (60, 60, 60)),
            ("beige to yellow", (218, 204, 182), (235, 210, 95), (60, 60, 60)),
            ("vivid blue to grey", (35, 95, 205), (125, 128, 132), (230, 230, 230)),
        ]
        for label, ref_rgb, draft_rgb, bg in cases:
            with self.subTest(label=label):
                result = self.check(self.pack(draft_rgb, bg), self.pack(ref_rgb, bg))
                self.assertTrue(result["measured"])
                self.assertTrue(result["passes_product_lock"])
                codes = [d["code"] for d in result["defects"]]
                self.assertIn("PACK_COLOUR_SHIFT", codes)
                defect = next(d for d in result["defects"] if d["code"] == "PACK_COLOUR_SHIFT")
                self.assertEqual(defect["severity"], "warning")

    def test_pack_colour_shift_tolerates_honest_studio_lighting_and_specular_highlights(self):
        red = (195, 35, 35)
        white = (235, 233, 230)
        beige = (218, 204, 182)
        honest_cases = [
            ("red +25% brighter", red, (235, 65, 65), (230, 230, 230)),
            ("red -25% darker", red, (146, 26, 26), (230, 230, 230)),
            ("red warm studio WB", red, (205, 42, 28), (230, 230, 230)),
            ("red cool studio WB", red, (186, 38, 48), (230, 230, 230)),
            ("white warm studio WB", white, (242, 235, 220), (60, 60, 60)),
            ("white cool studio WB", white, (224, 232, 242), (60, 60, 60)),
            ("beige warm studio WB", beige, (226, 207, 176), (60, 60, 60)),
            ("beige -25% darker", beige, (164, 153, 136), (60, 60, 60)),
        ]
        for label, ref_rgb, draft_rgb, bg in honest_cases:
            with self.subTest(label=label):
                result = self.check(self.pack(draft_rgb, bg), self.pack(ref_rgb, bg))
                self.assertTrue(result["measured"])
                self.assertEqual([d for d in result["defects"] if d["code"] == "PACK_COLOUR_SHIFT"], [])

        # Glossy specular highlight strip + cast shadow across part of the pack
        glossy = self.pack(red)
        draw = ImageDraw.Draw(glossy)
        draw.rectangle((250, 360, 285, 680), fill=(254, 254, 254))
        draw.rectangle((360, 560, 420, 680), fill=(18, 10, 10))
        result = self.check(glossy, self.pack(red))
        self.assertTrue(result["measured"])
        self.assertEqual([d for d in result["defects"] if d["code"] == "PACK_COLOUR_SHIFT"], [])

    def test_pack_colour_shift_skips_gracefully_when_silhouette_unisolated(self):
        blank = Image.new("RGB", (640, 800), (200, 100, 50))
        result = self.check(blank, self.pack((195, 35, 35)))
        self.assertFalse(result["measured"])
        self.assertEqual([d for d in result["defects"] if d["code"] == "PACK_COLOUR_SHIFT"], [])

    def test_pack_colour_shift_backdrop_change_never_leaks_into_unchanged_white_or_black_pack(self):
        for label, pack_rgb in (
            ("pure white", (255, 255, 255)),
            ("near white", (249, 249, 249)),
            ("matte black", (18, 18, 18)),
        ):
            with self.subTest(label=label):
                ref = self.pack(pack_rgb, backdrop=(30, 80, 210))
                draft = self.pack(pack_rgb, backdrop=(210, 40, 40))
                result = self.check(draft, ref)
                self.assertEqual([d for d in result["defects"] if d["code"] == "PACK_COLOUR_SHIFT"], [])

    def test_pack_colour_shift_skips_bimodal_two_tone_packs_without_false_alarm(self):
        def two_tone(label_share, scale=1.0):
            bg = (230, 230, 230)
            red = tuple(int(np.clip(round(c * scale), 0, 255)) for c in (195, 35, 35))
            off_white = tuple(int(np.clip(round(c * scale), 0, 255)) for c in (242, 240, 235))
            image = Image.new("RGB", (640, 800), bg)
            draw = ImageDraw.Draw(image)
            x0, y0, x1, y1 = FRONT
            draw.rectangle((x0, y0, x1, y1), fill=red)
            label_h = int(round((y1 - y0) * label_share))
            draw.rectangle((x0 + 8, y0 + 8, x1 - 8, y0 + label_h), fill=off_white)
            return image

        ref = two_tone(0.48)
        for label, draft in (
            ("label share 48% to 52%", two_tone(0.52)),
            ("two-tone +25% exposure", two_tone(0.52, scale=1.25)),
            ("two-tone -25% exposure", two_tone(0.52, scale=0.75)),
        ):
            with self.subTest(label=label):
                result = self.check(draft, ref)
                self.assertEqual([d for d in result["defects"] if d["code"] == "PACK_COLOUR_SHIFT"], [])

    def test_pack_colour_shift_catches_pure_white_beige_cliff_and_pure_red_to_orange(self):
        cases = [
            ("pure white to blue", (255, 255, 255), (175, 200, 238), (60, 60, 60)),
            ("beige(172) to yellow", (218, 204, 172), (235, 210, 95), (60, 60, 60)),
            ("beige(158) to yellow", (218, 204, 158), (235, 210, 95), (60, 60, 60)),
            ("vivid red to blue-grey", (195, 35, 35), (125, 128, 146), (230, 230, 230)),
            ("pure red to orange", (255, 0, 0), (255, 128, 0), (230, 230, 230)),
        ]
        for label, ref_rgb, draft_rgb, bg in cases:
            with self.subTest(label=label):
                result = self.check(self.pack(draft_rgb, bg), self.pack(ref_rgb, bg))
                self.assertTrue(result["measured"])
                codes = [d["code"] for d in result["defects"]]
                self.assertIn("PACK_COLOUR_SHIFT", codes)
                defect = next(d for d in result["defects"] if d["code"] == "PACK_COLOUR_SHIFT")
                self.assertEqual(defect["severity"], "warning")

        # Pure red with golden-hour warm / cool studio lighting still produces zero false alarms.
        for label, draft_rgb in (("golden-hour warm", (255, 24, 0)), ("cool studio", (235, 10, 25))):
            with self.subTest(label=label):
                result = self.check(self.pack(draft_rgb, (230, 230, 230)), self.pack((255, 0, 0), (230, 230, 230)))
                self.assertEqual([d for d in result["defects"] if d["code"] == "PACK_COLOUR_SHIFT"], [])
