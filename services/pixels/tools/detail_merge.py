#!/usr/bin/env python3
"""Detail merge: keep the draft's light and colour, and take only the fine detail from the high final.

Why (owner, 30-11-2026, Dr. Ora engine v1 batch): the high final of the drink concept came out sharper than its draft,
but it lost the draft's sun patterns on the box and turned the sachet grey. The picture he approved is the draft
(scaled to the final's size) for the light, the colour and the mood, with the high final's fine detail (the print, the
glass ribs, the paper texture) laid on it. He praised it: "u did great on this".

The final is never exactly where the draft is: it can move a pixel or two, more in some places. So the script first
warps the final onto the draft with a smooth dense flow (found on the fine detail of both), and stops when the final
moved too far for a clean merge: then render the final again with "keep the exact composition".

  python3 scripts/detail_merge.py --draft <draft> --final <final> --out <picture> [--sigma 3] [--draft-only <mask.png>]

--sigma is the size (px at the final's size) below which detail comes from the final; above it, everything comes from
the draft. --draft-only is a grey PNG the size of the final: white = take the draft only (an area where the final drew
wrong detail, such as garbled small print; put the real print back there after, with print_patch.py). Run it on the raw
pictures, before print_patch.py, paper_clean.py, photo_finish.py and headline.py.

Needs Python 3 with numpy and opencv-python-headless (scripts/requirements.txt).
"""
import argparse
import sys

import numpy as np

try:
    import cv2
except ImportError:  # pragma: no cover - the requirements install it
    sys.exit("detail_merge.py needs opencv-python-headless: python3 -m pip install -r scripts/requirements.txt")

CLAMP = 5.0  # px: a flow vector longer than this is a false match (a light pattern that differs), not a move
MAX_MOVE = 4.0  # px: a 99th-percentile move, or a median move on the texture, above this means the final moved the composition


def read(path, what, flags=cv2.IMREAD_COLOR):
    im = cv2.imread(path, flags)
    if im is None:
        sys.exit(f"cannot read {what} {path}")
    return im


def fine8(g):
    g = g.astype(np.float32)
    return np.clip(128 + 4 * (g - cv2.GaussianBlur(g, (0, 0), 6)), 0, 255).astype(np.uint8)


def flow_to(draft, final):
    """For each draft pixel, where it is in the final: a smooth flow found on the fine detail only. Also gives the median
    move on the textured areas before the clamp: a whole final that moved shows there, a false match on a plain area does not."""
    ga = cv2.cvtColor(draft, cv2.COLOR_BGR2GRAY)
    gb = cv2.cvtColor(final, cv2.COLOR_BGR2GRAY)
    fa, fb = fine8(ga), fine8(gb)
    dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
    f = dis.calc(fa, fb, None)
    mag = np.hypot(f[..., 0], f[..., 1])
    tex = (cv2.GaussianBlur(np.abs(fa.astype(np.float32) - 128), (0, 0), 3) > 6) & \
          (cv2.GaussianBlur(np.abs(fb.astype(np.float32) - 128), (0, 0), 3) > 6)  # detail in both pictures
    coherent = float(np.median(mag[tex])) if tex.sum() > 0.01 * tex.size else 0.0
    f[mag > CLAMP] = 0
    return np.dstack([cv2.GaussianBlur(f[..., i], (0, 0), 15) for i in range(2)]), coherent


def merge(draft, final, sigma, draft_only=None):
    H, W = final.shape[:2]
    dr = cv2.resize(draft, (W, H), interpolation=cv2.INTER_LANCZOS4)
    fl, coherent = flow_to(dr, final)
    move = max(float(np.percentile(np.hypot(fl[..., 0], fl[..., 1]), 99)), coherent)
    gx, gy = np.meshgrid(np.arange(W, dtype=np.float32), np.arange(H, dtype=np.float32))
    fw = cv2.remap(final.astype(np.float32), gx + fl[..., 0], gy + fl[..., 1], cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT)
    d = dr.astype(np.float32)
    w = np.ones((H, W, 1), np.float32)
    if draft_only is not None:
        w = (1 - cv2.GaussianBlur(draft_only.astype(np.float32), (0, 0), 3))[..., None]
    out = d + w * ((fw - cv2.GaussianBlur(fw, (0, 0), sigma)) - (d - cv2.GaussianBlur(d, (0, 0), sigma)))
    return np.clip(out, 0, 255).astype(np.uint8), move


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--draft", required=True)
    ap.add_argument("--final", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--sigma", type=float, default=3.0)
    ap.add_argument("--draft-only", help="grey PNG the size of the final: white = take the draft only")
    a = ap.parse_args(argv)
    if not 0.5 <= a.sigma <= 20:
        sys.exit("--sigma must be from 0.5 to 20 px")
    draft = read(a.draft, "draft")
    final = read(a.final, "final")
    dh, dw = draft.shape[:2]
    fh, fw = final.shape[:2]
    if abs(dw / dh - fw / fh) > 0.01:
        sys.exit(f"the draft ({dw}x{dh}) and the final ({fw}x{fh}) do not have the same shape")
    only = None
    if a.draft_only:
        m = read(a.draft_only, "draft-only mask", cv2.IMREAD_GRAYSCALE)
        if m.shape != (fh, fw):
            sys.exit("--draft-only must be the size of the final")
        only = (m > 127).astype(np.float32)
    out, move = merge(draft, final, a.sigma, only)
    if move > MAX_MOVE:
        sys.exit(f"the final moved the composition (a move of {move:.1f} px, limit {MAX_MOVE:.0f}): "
                 "render it again with \"keep the exact composition\"")
    cv2.imwrite(a.out, out, [cv2.IMWRITE_JPEG_QUALITY, 96])
    print(f"ok: the draft's light with the final's detail under {a.sigma:g} px (final moved up to {move:.1f} px) -> {a.out}")


if __name__ == "__main__":
    main()
