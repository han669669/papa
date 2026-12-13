"""Reads the product label in a scene with Tesseract, then compares it with the label words a person saved.

The image model draws the product from its photo and is told the label's words (engine-port plan, Nano Banana 3
port, step 4). It can still respell small print ("Integnty" for "Integrity"). This tool reads the words back.

Verdicts:
- pass: at least 85% of the saved words are read exactly, no word is respelled inside, and at most one only at its end.
- mismatch: two or more words are respelled inside, or any word is respelled and less than 60% are read, or three or
  more words are respelled in all. A critical defect.
- partial: the label was found but too little of it was read to be sure. A person checks it.
- not_found: no saved word was read anywhere in the scene. A person checks it.
- too_few: fewer than 3 words of 4 or more letters to compare. A person checks it.

OCR misreads some correct print too. Two kinds of miss are therefore not counted as a respelling: letters cut off the
ends of a word (the bottle's curve hides them), and a pair of letters that OCR confuses (c and e, 0 and o). A change in
only the last two letters of a long word counts as a weak sign: at the edge of a round label OCR misreads those too.
"""
from __future__ import annotations

import os
import re
import subprocess
import tempfile
import time
import unicodedata

from PIL import Image, ImageOps

MIN_WORD = 4
PASS_SHARE = 0.85
LOW_SHARE = 0.60
MAX_LINES = 30
# Pairs of characters that Tesseract confuses on small print. Folded before two words are compared.
FOLD = str.maketrans({"e": "c", "0": "o"})
TESSERACT_TIMEOUT_S = 20
# One time limit for all reads of one draft, well inside the pixel Lambda's limit. A slow read gives up and the
# draft is marked LABEL_UNCHECKED instead of timing out the render.
OCR_BUDGET_S = 30
# Letters that NFKD does not split into plain ones: French ligatures and the German sharp s.
LIGATURES = str.maketrans({"œ": "oe", "Œ": "OE", "æ": "ae", "Æ": "AE", "ß": "ss", "ẞ": "SS"})


def norm(word: str) -> str:
    """Lower case, no accents, letters, digits and % only."""
    plain = unicodedata.normalize("NFKD", word.translate(LIGATURES)).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9%]", "", plain)


def label_words(label_text: str) -> list[str]:
    """The distinct words of 4 or more characters on the saved label, in reading order."""
    seen: list[str] = []
    for line in str(label_text or "").splitlines()[:MAX_LINES]:
        for raw in line.split():
            w = norm(raw)
            if len(w) >= MIN_WORD and w not in seen:
                seen.append(w)
    return seen


def distance(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def _folded(word: str) -> str:
    return word.replace("rn", "m").replace("vv", "w").translate(FOLD)


def respelling(want: str, read: set[str], wanted: set[str]) -> str | None:
    """The read word that looks like a respelling of `want`, or None.

    A respelling has about the same length and one to a few changed letters inside the word. A word cut short at
    either end, a word that is itself on the label, and a difference of confusable letters only are not respellings.
    """
    best: tuple[int, str] | None = None
    for got in read:
        if len(got) < 3 or got in wanted or abs(len(got) - len(want)) > 1:
            continue
        if got in want:  # cut off at an end
            continue
        d = distance(want, got)
        if d == 0 or d > max(1, len(want) // 3):
            continue
        if distance(_folded(want), _folded(got)) == 0:
            continue
        if best is None or d < best[0]:
            best = (d, got)
    return best[1] if best else None


def at_end_only(want: str, got: str) -> bool:
    """True when the two words differ only in their last two letters, and the word is long enough to tell."""
    keep = len(want) - 2
    return len(want) >= 8 and keep > 0 and want[:keep] == got[:keep]


def score(read_words: set[str], label_text: str) -> dict:
    """Compares the words read in the scene with the saved label words."""
    wanted_list = label_words(label_text)
    wanted = set(wanted_list)
    if len(wanted_list) < 3:
        return {"verdict": "too_few", "read": 0, "total": len(wanted_list), "respelled": [], "at_end": [], "missing": []}
    read = {w for w in read_words if w}
    found = [w for w in wanted_list if w in read]
    respelled: list[list[str]] = []
    at_end: list[list[str]] = []
    missing: list[str] = []
    for w in wanted_list:
        if w in read:
            continue
        got = respelling(w, read, wanted)
        if got and at_end_only(w, got):
            at_end.append([w, got])
        elif got:
            respelled.append([w, got])
        else:
            missing.append(w)
    share = len(found) / len(wanted_list)
    # A difference at the end of a word alone is a weak sign (a cut last letter). It counts towards a mismatch only
    # with other signs: with fewer than 60% of the words read, or with 3 or more differences in all.
    if not found and not respelled and not at_end:
        verdict = "not_found"
    elif len(respelled) >= 2 or ((respelled or at_end) and share < LOW_SHARE) or len(respelled) + len(at_end) >= 3:
        verdict = "mismatch"
    elif share >= PASS_SHARE and not respelled and len(at_end) <= 1:
        verdict = "pass"
    else:
        verdict = "partial"
    return {
        "verdict": verdict,
        "read": len(found),
        "total": len(wanted_list),
        "respelled": respelled,
        "at_end": at_end,
        "missing": missing,
    }


def _ocr(image: Image.Image, psm: int, td: str, deadline: float) -> list[tuple[str, int, int, int, int]]:
    """Words with their boxes: (word, left, top, width, height). A failed or late read raises SubprocessError."""
    left = deadline - time.monotonic()
    if left < 1:
        raise subprocess.TimeoutExpired("tesseract", OCR_BUDGET_S)
    path = os.path.join(td, f"ocr-{psm}-{image.width}.png")
    image.save(path)
    env = {**os.environ, "OMP_THREAD_LIMIT": "1"}
    done = subprocess.run(
        ["tesseract", path, "-", "-l", "eng+fra", "--psm", str(psm), "tsv"],
        capture_output=True,
        text=True,
        timeout=min(TESSERACT_TIMEOUT_S, left),
        env=env,
        check=False,
    )
    # A failed read is not an empty scene: the caller marks the draft unchecked, never "label not found".
    if done.returncode != 0:
        raise subprocess.CalledProcessError(done.returncode, "tesseract")
    out = done.stdout
    rows = []
    for line in out.splitlines()[1:]:
        parts = line.split("\t")
        if len(parts) == 12 and parts[11].strip():
            w = norm(parts[11])
            if w:
                rows.append((w, int(parts[6]), int(parts[7]), int(parts[8]), int(parts[9])))
    return rows


def read_words(path: str, label_text: str) -> set[str]:
    """Reads the scene once to find the label, then reads that part again, larger, in two layouts."""
    wanted = set(label_words(label_text))
    image = ImageOps.exif_transpose(Image.open(path)).convert("L")
    deadline = time.monotonic() + OCR_BUDGET_S
    with tempfile.TemporaryDirectory() as td:
        rows = _ocr(image, 11, td, deadline)
        words = {r[0] for r in rows}
        anchors = [r for r in rows if r[0] in wanted]
        if anchors:
            x0 = min(r[1] for r in anchors)
            y0 = min(r[2] for r in anchors)
            x1 = max(r[1] + r[3] for r in anchors)
            y1 = max(r[2] + r[4] for r in anchors)
            pad = max(x1 - x0, y1 - y0) * 0.35
            box = (max(0, int(x0 - pad)), max(0, int(y0 - pad)), min(image.width, int(x1 + pad)), min(image.height, int(y1 + pad)))
            crop = image.crop(box)
            scale = max(1, min(4, 1400 // max(crop.width, 1)))
            crop = ImageOps.autocontrast(crop.resize((crop.width * scale, crop.height * scale), Image.LANCZOS))
            for psm in (6, 11):
                words |= {r[0] for r in _ocr(crop, psm, td, deadline)}
    return words


def read_label(path: str, label_text: str) -> dict:
    """Reads the label in the scene at `path` and compares it with `label_text`."""
    if len(label_words(label_text)) < 3:
        return score(set(), label_text)
    return score(read_words(path, label_text), label_text)
