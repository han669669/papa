"""The label check (tools/label_read.py): the word rules on their own, then Tesseract on drawn labels.

Run: PYTHONPATH=services/pixels python -m unittest discover -s services/pixels/tests -v
Needs the tesseract command with English and French data, as the Lambda image and CI install it.
"""
import importlib.util
import os
import shutil
import subprocess
import tempfile
import unittest

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
spec = importlib.util.spec_from_file_location("label_read", os.path.join(HERE, "tools", "label_read.py"))
label_read = importlib.util.module_from_spec(spec)
spec.loader.exec_module(label_read)

LABEL = "\n".join(
    [
        "Clinical Formulations with Integrity.",
        "The Ordinary.",
        "Niacinamide 10% + Zinc 1%",
        "High-Strength Vitamin and Mineral Blemish Formula",
    ]
)
WORDS = label_read.label_words(LABEL)


class WordRules(unittest.TestCase):
    def test_label_words_are_normalised_and_distinct(self):
        self.assertEqual(label_read.label_words("Empreintes d'Intégrité\nempreintes 10%"), ["empreintes", "dintegrite"])

    def test_all_words_read_passes(self):
        self.assertEqual(label_read.score(set(WORDS), LABEL)["verdict"], "pass")

    def test_two_respelled_words_are_a_mismatch(self):
        read = (set(WORDS) - {"integrity", "blemish"}) | {"integnty", "biemish"}
        res = label_read.score(read, LABEL)
        self.assertEqual(res["verdict"], "mismatch")
        self.assertIn(["integrity", "integnty"], res["respelled"])

    def test_letters_cut_off_at_an_end_are_not_a_respelling(self):
        read = (set(WORDS) - {"formulations"}) | {"ormulations"}
        res = label_read.score(read, LABEL)
        self.assertEqual(res["respelled"], [])
        self.assertEqual(res["verdict"], "pass")

    def test_confusable_letters_are_not_a_respelling(self):
        # OCR reads "Zinc" as "zine" on correct print: c and e are a known confusion. "zinc" is under 4 letters
        # long, so it is not compared; "clinical" read as "elinical" is.
        read = (set(WORDS) - {"clinical"}) | {"elinical"}
        self.assertEqual(label_read.score(read, LABEL)["respelled"], [])

    def test_a_word_wrong_only_at_its_end_is_a_weak_sign(self):
        read = (set(WORDS) - {"formulations"}) | {"formulationa"}
        res = label_read.score(read, LABEL)
        self.assertEqual(res["at_end"], [["formulations", "formulationa"]])
        self.assertEqual(res["verdict"], "pass")

    def test_any_doubtful_word_with_little_read_is_a_mismatch(self):
        read = {"clinical", "ordinary", "formulationa"}
        self.assertEqual(label_read.score(read, LABEL)["verdict"], "mismatch")

    def test_little_read_and_nothing_respelled_is_partial(self):
        self.assertEqual(label_read.score({"clinical", "ordinary"}, LABEL)["verdict"], "partial")

    def test_nothing_read_is_not_found(self):
        self.assertEqual(label_read.score({"hello", "world"}, LABEL)["verdict"], "not_found")

    def test_french_ligatures_become_plain_letters(self):
        self.assertEqual(label_read.norm("cœur"), "coeur")
        self.assertEqual(label_read.norm("Æther"), "aether")
        self.assertIn("coeur", label_read.label_words("Crème au cœur fondant"))
        self.assertEqual(label_read.norm("STRAẞE"), label_read.norm("STRAßE"))

    def test_a_failed_tesseract_read_raises_not_an_empty_scene(self):
        failed = subprocess.CompletedProcess(["tesseract"], 1, stdout="", stderr="boom")
        original = label_read.subprocess.run
        label_read.subprocess.run = lambda *a, **k: failed
        try:
            with tempfile.TemporaryDirectory() as td:
                with self.assertRaises(subprocess.CalledProcessError):
                    label_read._ocr(Image.new("L", (40, 40), 255), 11, td, label_read.time.monotonic() + 10)
        finally:
            label_read.subprocess.run = original

    def test_no_time_left_raises_a_timeout(self):
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(subprocess.TimeoutExpired):
                label_read._ocr(Image.new("L", (40, 40), 255), 11, td, label_read.time.monotonic())

    def test_too_few_words_cannot_be_checked(self):
        self.assertEqual(label_read.read_label("/no/such/file.png", "Oat\nbar")["verdict"], "too_few")


def draw_label(lines, path):
    """A pale bottle with a printed white label on a plain backdrop, at the size Papa's drafts come in."""
    img = Image.new("RGB", (1817, 2272), (178, 196, 206))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((640, 900, 1180, 2000), radius=60, fill=(232, 234, 233))
    d.rectangle((680, 1250, 1140, 1800), fill=(250, 250, 248))
    font = ImageFont.truetype(os.path.join(HERE, "fonts", "PlusJakartaSans.ttf"), 26)
    y = 1290
    for line in lines:
        d.text((700, y), line, fill=(30, 30, 30), font=font)
        y += 60
    img.save(path)


class ReadsDrawnLabels(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.td, ignore_errors=True)

    def test_tesseract_has_english_and_french(self):
        langs = subprocess.run(["tesseract", "--list-langs"], capture_output=True, text=True, check=True).stdout.split()
        self.assertIn("eng", langs)
        self.assertIn("fra", langs)

    def test_a_correct_label_passes(self):
        path = os.path.join(self.td, "ok.png")
        draw_label(["Clinical Formulations", "with Integrity.", "The Ordinary.", "Niacinamide 10% + Zinc 1%", "High-Strength Vitamin and", "Mineral Blemish Formula"], path)
        res = label_read.read_label(path, LABEL)
        self.assertEqual(res["verdict"], "pass", res)

    def test_a_respelled_label_is_a_mismatch(self):
        path = os.path.join(self.td, "bad.png")
        draw_label(["Clinical Formulations", "with Integnty.", "The Ordinary.", "Niacinamide 10% + Zinc 1%", "High-Strength Vitamin and", "Mineral Bremish Formola"], path)
        res = label_read.read_label(path, LABEL)
        self.assertEqual(res["verdict"], "mismatch", res)


if __name__ == "__main__":
    unittest.main()
