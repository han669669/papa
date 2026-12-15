#!/usr/bin/env python3
"""Paper clean: take the grey clouds and the ink halos off a matte pack's paper, and keep its card texture, its ink and
the scene's light.

Why (owner, 30-11-2026, Dr. Ora engine v1 batch): every high final put grey clouds on the white box paper and a grey
halo round each printed letter. He circled them ("visible irregular dark blotches, muddy patches and uneven colour
artefacts ... in between the text"). A first fix smoothed the whole face: the clouds went, but so did the card texture
and the sun patterns on the box, and he rejected it ("the light reflection got messed up, and there isn't the original
paper cardboard like texture on the packshot no more"). The fix he approved removes only the middle band of the paper
(the clouds, about 3 to 40 px at 1536 wide) and the faint halo round the ink; the fine texture (under about 2.5 px), the
ink and the broad light stay as rendered.

Two modes:
  poly   the whole face (--face). The paper's broad tone becomes a smooth cubic light field. Use it on a face lit by a
         plain studio light (a gradient, no patterns).
  blocks only inside each --box, within --face. The paper's broad tone inside the box becomes a smooth membrane from
         the paper just outside it, so the light round the box stays exactly as it is. Use it on a face with light
         patterns (sun through glass, leaf shadows): put a box round each block of printed text.

  python3 scripts/paper_clean.py --render <picture> --out <picture> --face <mask.png> --mode poly [--keep X0,Y0,X1,Y1 ...]
  python3 scripts/paper_clean.py --render <picture> --out <picture> --face <mask.png> --mode blocks --box X0,Y0,X1,Y1 [...]

--face is a grey PNG the size of the picture: white = the pack face (a lock mask, scripts/product_lock.py). Leave out of
it, or name with --keep, every area that is not plain paper with print: a colour award block, a round badge, a coloured
logo, an object in front of the pack. Run it on the raw render, before photo_finish.py and headline.py. Then check
each text area at full size beside the real packshot: no grey cloud between the letters, the card texture still there.

Needs Python 3 with numpy and opencv-python-headless (scripts/requirements.txt).
"""
import argparse
import sys

import numpy as np

try:
    import cv2
except ImportError:  # pragma: no cover - the requirements install it
    sys.exit("paper_clean.py needs opencv-python-headless: python3 -m pip install -r scripts/requirements.txt")

FINE = 2.5  # px: the card texture and the grain stay below this
INK_LO, INK_HI = 10, 32  # a pixel this much darker than the paper starts to be ink / is full ink (the halo is under 10)
SAT_INK = 60  # a strong colour is ink (a coloured logo)


def backdrop_lift(band):
    """Measure grey clouds in a small, clear studio band. Return a light correction in 8-bit levels."""
    h, w = band.shape[:2]
    sigma = w * .035
    if h < max(48, 6 * sigma) or w < 128:
        return None
    rgb = band.astype(np.float32)
    tone = rgb.mean(axis=2)
    if np.median(tone) < 140 or np.percentile(np.ptp(rgb, axis=2), 95) > SAT_INK:
        return None
    # Preserve fine grain and broad lighting. Reject hard edges, ink and textured sets.
    fine = cv2.GaussianBlur(tone, (0, 0), 1.2)
    if np.max(np.abs(tone - fine)) > 16 or any(np.max(np.abs(np.diff(fine, axis=axis))) > 5 for axis in (0, 1)):
        return None
    broad = cv2.GaussianBlur(fine, (0, 0), sigma)
    residual = broad - fine
    # A dark patch must be local, away from the boundaries where the blur reflects.
    pad = round(2 * sigma)
    centre = residual[pad:-pad, pad:-pad]
    if np.mean(centre > 7) < .005 or np.max(residual) > 35:
        return None
    fade = np.clip((h - 1 - np.arange(h, dtype=np.float32)) / pad, 0, 1)
    return np.clip(residual - 2, 0, 10) * fade[:, None]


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


def clean(rd, region, smooth_of, feather, allowed):
    """rd: float BGR. region: where to clean. smooth_of(P) gives the new broad paper tone S from the ink-free paper P.
    allowed: the face mask as given (keeps taken out); the soft blend never goes past it."""
    g = rd.mean(2)
    loc = cv2.dilate(cv2.GaussianBlur(g, (0, 0), 1), np.ones((13, 13), np.uint8))
    sat = rd.max(2) - rd.min(2)
    near = cv2.dilate(region.astype(np.uint8), np.ones((81, 81), np.uint8)) > 0
    ink = (((loc - g) > 6) | (sat > SAT_INK)) & near
    inkd = cv2.dilate(ink.astype(np.uint8), np.ones((5, 5), np.uint8))
    P = cv2.inpaint(np.clip(rd, 0, 255).astype(np.uint8), inkd, 6, cv2.INPAINT_TELEA).astype(np.float32)
    S = smooth_of(P, inkd > 0)
    tex = P - cv2.GaussianBlur(P, (0, 0), FINE)
    dark = S.mean(2) - g
    a = np.clip((dark - INK_LO) / (INK_HI - INK_LO), 0, 1)
    a = np.maximum(a, ((sat > SAT_INK) & (dark > 3)).astype(np.float32))
    a = cv2.GaussianBlur(a.astype(np.float32), (0, 0), 0.6)[..., None]
    ink_px = rd * (S / np.maximum(P, 1))  # the render's own ink, on the new paper
    res = ink_px * a + (S + tex) * (1 - a)
    f = (cv2.GaussianBlur(region.astype(np.float32), (0, 0), feather) * allowed)[..., None]
    return res * f + rd * (1 - f)


def poly_field(face):
    ys, xs = np.where(face)
    y0, y1, x0, x1 = ys.min(), ys.max(), xs.min(), xs.max()
    h, w = face.shape

    def smooth(P, inkm):
        yy, xx = np.mgrid[0:h, 0:w]
        u = (xx - x0) / max(x1 - x0, 1) - .5
        v = (yy - y0) / max(y1 - y0, 1) - .5
        A = np.stack([np.ones_like(u), u, v, u * u, u * v, v * v, u ** 3, v ** 3, u * u * v, u * v * v], -1).astype(np.float32)
        sel = face & ~inkm
        if sel.sum() < 1000:
            sys.exit("paper_clean: too little plain paper on the face to fit the light (check --face and --keep)")
        B = cv2.GaussianBlur(P, (0, 0), FINE)
        S = np.zeros_like(P)
        for c in range(3):
            coef, *_ = np.linalg.lstsq(A[sel], B[..., c][sel], rcond=None)
            S[..., c] = A @ coef
        return S
    return smooth


def membrane(face, b, iters=4000, margin=40):
    x0, y0, x1, y1 = b
    h, w = face.shape
    X0, Y0, X1, Y1 = max(x0 - margin, 0), max(y0 - margin, 0), min(x1 + margin, w), min(y1 + margin, h)

    def smooth(P, inkm):
        B = cv2.GaussianBlur(P, (0, 0), FINE)
        win = B[Y0:Y1, X0:X1]
        unknown = np.zeros((Y1 - Y0, X1 - X0), bool)
        unknown[y0 - Y0:y1 - Y0, x0 - X0:x1 - X0] = True
        unknown |= ~face[Y0:Y1, X0:X1]  # the ring counts only where it is paper of the face
        if (~unknown).sum() < 50:
            sys.exit(f"paper_clean: no paper of the face round --box {x0},{y0},{x1},{y1} (move the box inside the face)")
        s = 0.5
        bs = cv2.resize(win, None, fx=s, fy=s, interpolation=cv2.INTER_AREA)
        un = cv2.resize(unknown.astype(np.uint8), (bs.shape[1], bs.shape[0]), interpolation=cv2.INTER_NEAREST) > 0
        U = bs.copy()
        U[un] = bs[~un].mean(0)
        for _ in range(iters):
            avg = (np.roll(U, 1, 0) + np.roll(U, -1, 0) + np.roll(U, 1, 1) + np.roll(U, -1, 1)) / 4
            U[un] = avg[un]
        S = B.copy()
        S[Y0:Y1, X0:X1] = cv2.resize(U, (X1 - X0, Y1 - Y0), interpolation=cv2.INTER_CUBIC)
        return S
    return smooth


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--render", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--face", required=True, help="grey PNG the size of the picture: white = the pack face")
    ap.add_argument("--mode", choices=["poly", "blocks"], required=True)
    ap.add_argument("--box", action="append", default=[], help="blocks: X0,Y0,X1,Y1 round one text block; repeat")
    ap.add_argument("--keep", action="append", default=[], help="poly: X0,Y0,X1,Y1 to leave as it is; repeat")
    a = ap.parse_args(argv)
    try:
        boxes = [box(b) for b in a.box]
        keeps = [box(b) for b in a.keep]
    except ValueError:
        sys.exit("--box and --keep need X0,Y0,X1,Y1 in pixels with X0<X1 and Y0<Y1")
    rd = read(a.render, "render").astype(np.float32)
    fm = read(a.face, "face mask", cv2.IMREAD_GRAYSCALE)
    if fm.shape != rd.shape[:2]:
        sys.exit(f"--face is {fm.shape[1]}x{fm.shape[0]}, the render is {rd.shape[1]}x{rd.shape[0]}: they must be the same size")
    allowed = fm > 127
    face = cv2.erode(allowed.astype(np.uint8), np.ones((9, 9), np.uint8)) > 0
    if face.sum() < 5000:
        sys.exit("paper_clean: the face mask is empty or too small")
    if a.mode == "poly":
        if boxes:
            sys.exit("--box is for --mode blocks; in poly mode the whole face is cleaned (use --keep to leave areas out)")
        for x0, y0, x1, y1 in keeps:
            face[max(y0 - 15, 0):y1 + 15, max(x0 - 15, 0):x1 + 15] = False
            allowed[y0:y1, x0:x1] = False
        region = face
        out = clean(rd, face, poly_field(face), 3, allowed)
    else:
        if not boxes:
            sys.exit("--mode blocks needs at least one --box round a block of text")
        out = rd.copy()
        region = np.zeros(face.shape, bool)
        for b in boxes:
            r = np.zeros(face.shape, bool)
            r[b[1]:b[3], b[0]:b[2]] = True
            region |= r & face
        for b in boxes:
            r = np.zeros(face.shape, bool)
            r[b[1]:b[3], b[0]:b[2]] = True
            r &= face
            if not r.any():
                sys.exit(f"--box {','.join(map(str, b))} is not on the face")
            part = clean(out, r, membrane(face, b), 6, allowed)
            near = cv2.dilate(r.astype(np.uint8), np.ones((41, 41), np.uint8)) > 0
            out = np.where(near[..., None], part, out)
    cv2.imwrite(a.out, np.clip(out, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 96])
    print(f"ok: cleaned {int(region.sum())} px of paper; check each text area at full size beside the real packshot -> {a.out}")


if __name__ == "__main__":
    main()
