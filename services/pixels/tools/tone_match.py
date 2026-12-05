#!/usr/bin/env python3
"""Tone match: give one area of a render the real colour from a brand photo, and keep its light pattern.

Why (owner, 30-11-2026, Dr. Ora engine v1 batch): the drink concept shows the powder mixed into water. He accepted it
"only if the liquid's color and everything's actually what i would get if i were to buy and mix it into water". The
model made the drink a saturated amber (mean RGB about 222,122,22); the brand's own photo of the mixed drink is a hazy
peach-apricot (219,138,75). Moving the drink's colour to the photo's colour (the mean and the spread in Lab) fixed it,
and the light in the glass stayed.

  python3 scripts/tone_match.py --render <picture> --ref <brand photo> --ref-box X0,Y0,X1,Y1 \\
      (--mask <mask.png> | --box X0,Y0,X1,Y1 [--hue LO,HI]) --out <picture>

--ref-box is a sample of the real colour in the brand photo (inside the drink, no glass edge or highlight). --mask is a
grey PNG the size of the render: white = the area to tone. Or --box with --hue (OpenCV hue 0 to 179; orange 5,25): the
largest area of that hue in the box. It prints the mean RGB of the area before and after, and of the sample; it writes
<out>.mask.png. Run it on the raw render, before photo_finish.py (give photo_finish.py --keep with the sample's colour).

Needs Python 3 with numpy and opencv-python-headless (scripts/requirements.txt).
"""
import argparse
import sys

import numpy as np

try:
    import cv2
except ImportError:  # pragma: no cover - the requirements install it
    sys.exit("tone_match.py needs opencv-python-headless: python3 -m pip install -r scripts/requirements.txt")


def box(text):
    v = [int(t) for t in text.split(",")]
    if len(v) != 4 or v[2] <= v[0] or v[3] <= v[1] or min(v) < 0:
        raise ValueError
    return v


def read(path, what, flags=cv2.IMREAD_COLOR):
    im = cv2.imread(path, flags)
    if im is None:
        sys.exit(f"cannot read {what} {path}")
    return im


def rgb(bgr):
    return ",".join(str(int(round(v))) for v in bgr[::-1])


def hue_area(rd, b, lo, hi):
    hsv = cv2.cvtColor(rd, cv2.COLOR_BGR2HSV)
    m = np.zeros(rd.shape[:2], np.uint8)
    x0, y0, x1, y1 = b
    s = hsv[y0:y1, x0:x1]
    m[y0:y1, x0:x1] = ((s[..., 0] >= lo) & (s[..., 0] <= hi) & (s[..., 1] > 60) & (s[..., 2] > 60)).astype(np.uint8)
    n, lbl, st, _ = cv2.connectedComponentsWithStats(m)
    if n < 2:
        sys.exit(f"tone_match: no pixel of hue {lo} to {hi} in --box")
    keep = 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))
    return cv2.morphologyEx((lbl == keep).astype(np.uint8), cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8)) > 0


def match(rd, sample, sel):
    lab = cv2.cvtColor(rd, cv2.COLOR_BGR2LAB).astype(np.float32)
    rl = cv2.cvtColor(sample, cv2.COLOR_BGR2LAB).astype(np.float32).reshape(-1, 3)
    src = lab[sel]
    res = lab.copy()
    for c in range(3):
        s_m, s_s = src[:, c].mean(), src[:, c].std() + 1e-3
        t_m, t_s = rl[:, c].mean(), rl[:, c].std()
        # the light pattern (L spread) is kept at 60% or more; a colour spread never grows
        k = min(1.0, max(0.6, t_s / s_s)) if c == 0 else min(1.0, t_s / s_s)
        res[..., c] = np.where(sel, (lab[..., c] - s_m) * k + t_m, lab[..., c])
    new = cv2.cvtColor(np.clip(res, 0, 255).astype(np.uint8), cv2.COLOR_LAB2BGR).astype(np.float32)
    f = cv2.GaussianBlur(sel.astype(np.float32), (0, 0), 2)[..., None]
    return (new * f + rd.astype(np.float32) * (1 - f)).astype(np.uint8)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--render", required=True)
    ap.add_argument("--ref", required=True)
    ap.add_argument("--ref-box", required=True)
    ap.add_argument("--mask")
    ap.add_argument("--box")
    ap.add_argument("--hue", help="LO,HI: OpenCV hue 0 to 179, with --box")
    ap.add_argument("--out", required=True)
    a = ap.parse_args(argv)
    rd = read(a.render, "render")
    ref = read(a.ref, "reference photo")
    H, W = rd.shape[:2]
    try:
        rb = box(a.ref_box)
        b = box(a.box) if a.box else None
    except ValueError:
        sys.exit("--ref-box and --box need X0,Y0,X1,Y1 in pixels with X0<X1 and Y0<Y1")
    if rb[2] > ref.shape[1] or rb[3] > ref.shape[0]:
        sys.exit("--ref-box is outside the reference photo")
    sample = ref[rb[1]:rb[3], rb[0]:rb[2]]
    if bool(a.mask) == bool(b):
        sys.exit("give --mask or --box (one of them)")
    if a.mask:
        m = read(a.mask, "--mask", cv2.IMREAD_GRAYSCALE)
        if m.shape != (H, W):
            sys.exit("--mask must be the size of the render")
        sel = m > 127
    else:
        if b[2] > W or b[3] > H:
            sys.exit("--box is outside the render")
        if not a.hue:
            sys.exit("--box needs --hue LO,HI (orange: 5,25)")
        try:
            lo, hi = (int(t) for t in a.hue.split(","))
        except ValueError:
            sys.exit("--hue needs LO,HI")
        sel = hue_area(rd, b, lo, hi)
    if sel.sum() < 100:
        sys.exit("tone_match: the area is empty or too small")
    before = rd[sel].mean(0)
    out = match(rd, sample, sel)
    cv2.imwrite(a.out, out, [cv2.IMWRITE_JPEG_QUALITY, 95])
    cv2.imwrite(a.out + ".mask.png", sel.astype(np.uint8) * 255)
    print(f"area RGB {rgb(before)} -> {rgb(out[sel].mean(0))}; real photo {rgb(sample.reshape(-1, 3).mean(0))} -> {a.out}")


if __name__ == "__main__":
    main()
