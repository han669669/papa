#!/usr/bin/env python3
"""Print patch: put a small printed area back from the real pack pixels of the lock, where a render rewrote it.

Why (owner, 30-11-2026, Dr. Ora engine v1 batch): the high final rewrote small print on all 4 finals. The model invented
the text of the round award badge ("BEST OVERALL WHITENING", "BEST CONSUMER") and garbled the small lines on the sachet.
Reprinting the whole face from a shop packshot made the label soft, and he saw it at once ("why is the draft so
blurry"). The fix he praised puts back only the wrong area, from the lock skeleton (the real print at the right size,
angle and place), and keeps the render's light.

Two modes:
  disc  a badge, seal or sticker with its own dark ground: the script finds the dark shape in --box of the skeleton,
        finds its shift in the render, and pastes the real one, toned to the render's black and paper.
  ink   small print on a plain (also tinted) face: the render's wrong ink is filled with its own paper, then the real
        ink from the skeleton is laid on it. The render's paper, creases and light stay.

  python3 scripts/print_patch.py --skel <lock skeleton> --render <picture> --out <picture> --mode disc --box X0,Y0,X1,Y1 \\
      [--occluder <mask.png>] [--search 25]
  python3 scripts/print_patch.py --skel <lock skeleton> --render <picture> --out <picture> --mode ink \\
      (--box X0,Y0,X1,Y1 | --mask <mask.png>) [--search 6]

--box is the area round the print, in the pixels of the render (the skeleton is scaled to the render when it has the
same shape). --occluder is a grey PNG the size of the render: white = an object in front of the badge (a sachet), whose
render pixels stay. --mask (ink) is a grey PNG: white = the area of the print, for print on a turned face. The script
stops when the skeleton has no print in the area, or when the best shift is at the edge of --search (then the render
moved the product: measure it with lock_measure.py first). It writes <out>.crop.jpg (before and after) for the check at
full size. Run it on the raw render, before paper_clean.py, photo_finish.py and headline.py.

Needs Python 3 with numpy and opencv-python-headless (scripts/requirements.txt).
"""
import argparse
import sys

import numpy as np

try:
    import cv2
except ImportError:  # pragma: no cover - the requirements install it
    sys.exit("print_patch.py needs opencv-python-headless: python3 -m pip install -r scripts/requirements.txt")

DARK = 70  # grey level under which a pixel is the badge's dark ground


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


def shift_of(a, b, w, rng):
    """The (dx, dy) of b that best matches a, inside weight w, with |d| <= rng. a, b, w: float arrays of one size + margin."""
    best = None
    for dy, dx in [(0, 0)] + [(y, x) for y in range(-rng, rng + 1) for x in range(-rng, rng + 1)]:
        bb = np.roll(np.roll(b, -dy, 0), -dx, 1)
        e = (((a - bb) ** 2) * w).sum() / max(w.sum(), 1)
        if best is None or e < best[0]:  # a tie keeps the zero shift
            best = (e, dx, dy)
    return best[1], best[2]


def disc(sk, rd, b, occ, rng):
    H, W = rd.shape[:2]
    x0, y0, x1, y1 = b
    g = cv2.cvtColor(sk.astype(np.uint8), cv2.COLOR_BGR2GRAY)
    sub = cv2.morphologyEx((g[y0:y1, x0:x1] < DARK).astype(np.uint8), cv2.MORPH_CLOSE, np.ones((9, 9), np.uint8))
    cnts, _ = cv2.findContours(sub, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not cnts or cv2.contourArea(max(cnts, key=cv2.contourArea)) < 200:
        sys.exit("print_patch: no dark badge in --box of the skeleton (check the box, or use --mode ink)")
    shape = np.zeros((H, W), np.uint8)
    cv2.drawContours(shape, [max(cnts, key=cv2.contourArea) + [x0, y0]], -1, 1, -1)
    shape = cv2.dilate(shape, np.ones((7, 7), np.uint8))
    bx, by, bw, bh = cv2.boundingRect(shape)
    rg = cv2.cvtColor(rd.astype(np.uint8), cv2.COLOR_BGR2GRAY)
    m = rng + 30
    Y0, Y1, X0, X1 = max(by - m, 0), min(by + bh + m, H), max(bx - m, 0), min(bx + bw + m, W)
    vis = np.ones((H, W), np.float32) if occ is None else 1 - occ
    dx, dy = shift_of((g < DARK).astype(np.float32)[Y0:Y1, X0:X1], (rg < DARK).astype(np.float32)[Y0:Y1, X0:X1],
                      vis[Y0:Y1, X0:X1], rng)
    if max(abs(dx), abs(dy)) == rng:
        sys.exit(f"print_patch: the best shift ({dx}, {dy}) is at the edge of --search {rng}: measure the product first")
    M = np.float32([[1, 0, dx], [0, 1, dy]])
    skw = cv2.warpAffine(sk, M, (W, H))
    dw = cv2.warpAffine(shape.astype(np.float32), M, (W, H))
    ring = (cv2.dilate(dw, np.ones((41, 41), np.uint8)) > 0.5) & (cv2.dilate(dw, np.ones((11, 11), np.uint8)) < 0.5)
    if occ is not None:
        ring &= occ < 0.5
    pap = ring & (rg >= np.percentile(rg[ring], 40))  # the paper of the ring, not its shadows or print
    rp, sp = np.median(rd[pap], 0), np.median(skw[pap], 0)
    inn = dw > 0.5
    if occ is not None:  # the black point comes from the badge that shows, never from the object in front
        inn &= occ < 0.5
        if inn.sum() < 100:
            sys.exit("print_patch: too little of the badge shows round --occluder to match its black")
    rb = np.percentile(rd[inn & (rg < DARK)], 20, 0) if (inn & (rg < DARK)).any() else np.percentile(rd[inn], 5, 0)
    sb = np.percentile(skw[inn], 5, 0)
    gain = (rp - rb) / np.maximum(sp - sb, 1)
    new = np.clip(skw * gain + (rb - gain * sb), 0, 255)
    a = cv2.GaussianBlur(dw, (0, 0), 1.2)
    if occ is not None:
        a = a * (1 - occ)
    return rd * (1 - a[..., None]) + new * a[..., None], (dx, dy), (bx + dx, by + dy, bw, bh)


def ink(sk, rd, region, rng):
    H, W = rd.shape[:2]
    g = cv2.cvtColor(rd.astype(np.uint8), cv2.COLOR_BGR2GRAY).astype(np.float32)
    loc = cv2.dilate(cv2.GaussianBlur(g, (0, 0), 1), np.ones((9, 9), np.uint8))
    rink = cv2.dilate((((loc - g) > 22) & region).astype(np.uint8), np.ones((5, 5), np.uint8))
    base = cv2.inpaint(rd.astype(np.uint8), rink, 5, cv2.INPAINT_TELEA).astype(np.float32)
    sg = sk.mean(2)
    sl = cv2.dilate(cv2.GaussianBlur(sg, (0, 0), 1), np.ones((9, 9), np.uint8))
    fac = np.clip(sg / np.maximum(sl, 1), 0, 1)  # 1 on paper, lower on ink
    if (1 - fac)[region].max() < 0.15:
        sys.exit("print_patch: the skeleton has no print in this area (check --box or --mask)")
    ys, xs = np.where(region)
    y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    m = rng + 2
    Y0, Y1, X0, X1 = max(y0 - m, 0), min(y1 + m, H), max(x0 - m, 0), min(x1 + m, W)
    rcon = (loc - g) / np.maximum(loc, 1)
    best = None
    for dy, dx in [(0, 0)] + [(y, x) for y in range(-rng, rng + 1) for x in range(-rng, rng + 1)]:
        a = 1 - np.roll(np.roll(fac, dy, 0), dx, 1)[Y0:Y1, X0:X1]
        s = -(a * rcon[Y0:Y1, X0:X1] * region[Y0:Y1, X0:X1]).sum()
        if best is None or s < best[0]:  # a tie keeps the zero shift
            best = (s, dx, dy)
    _, dx, dy = best
    if max(abs(dx), abs(dy)) == rng and rng > 0:
        sys.exit(f"print_patch: the best shift ({dx}, {dy}) is at the edge of --search {rng}: measure the product first")
    fac = cv2.warpAffine(fac.astype(np.float32), np.float32([[1, 0, dx], [0, 1, dy]]), (W, H), borderValue=1)
    inkc = np.array([60.0, 57.0, 57.0]) / 235.0  # dark grey ink, scaled by the paper under it
    f = fac[..., None]
    new = base * f + base * inkc * (1 - f)
    a = cv2.GaussianBlur(region.astype(np.float32), (0, 0), 2)[..., None]
    return new * a + rd * (1 - a), (dx, dy), (x0, y0, x1 - x0, y1 - y0)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--skel", required=True)
    ap.add_argument("--render", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--mode", choices=["disc", "ink"], required=True)
    ap.add_argument("--box")
    ap.add_argument("--mask")
    ap.add_argument("--occluder")
    ap.add_argument("--search", type=int)
    a = ap.parse_args(argv)
    rd = read(a.render, "render").astype(np.float32)
    H, W = rd.shape[:2]
    sk = read(a.skel, "skeleton")
    sh, sw = sk.shape[:2]
    if abs(sw / sh - W / H) > 0.01:
        sys.exit(f"the skeleton ({sw}x{sh}) does not have the shape of the render ({W}x{H})")
    sk = (sk if (sw, sh) == (W, H) else cv2.resize(sk, (W, H), interpolation=cv2.INTER_AREA)).astype(np.float32)
    try:
        b = box(a.box) if a.box else None
    except ValueError:
        sys.exit("--box needs X0,Y0,X1,Y1 in pixels with X0<X1 and Y0<Y1")
    if b and (b[2] > W or b[3] > H):
        sys.exit("--box is outside the render")

    def gray_mask(path, what):
        m = read(path, what, cv2.IMREAD_GRAYSCALE)
        if m.shape != (H, W):
            sys.exit(f"{what} must be the size of the render")
        return m > 127

    if a.mode == "disc":
        if not b:
            sys.exit("--mode disc needs --box round the badge")
        occ = gray_mask(a.occluder, "--occluder").astype(np.float32) if a.occluder else None
        out, (dx, dy), (x, y, w, h) = disc(sk, rd, b, occ, a.search if a.search is not None else 25)
    else:
        if bool(b) == bool(a.mask):
            sys.exit("--mode ink needs --box or --mask (one of them)")
        region = gray_mask(a.mask, "--mask") if a.mask else np.zeros((H, W), bool)
        if b:
            region[b[1]:b[3], b[0]:b[2]] = True
        out, (dx, dy), (x, y, w, h) = ink(sk, rd, region, a.search if a.search is not None else 6)
    cv2.imwrite(a.out, np.clip(out, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 95])
    X0, Y0 = max(x - 40, 0), max(y - 40, 0)
    X1, Y1 = min(x + w + 40, W), min(y + h + 40, H)
    cv2.imwrite(a.out + ".crop.jpg", np.hstack([rd[Y0:Y1, X0:X1], out[Y0:Y1, X0:X1]]).astype(np.uint8))
    print(f"ok: the real print is back ({a.mode}, shift {dx},{dy}); check {a.out}.crop.jpg at full size -> {a.out}")


if __name__ == "__main__":
    main()
