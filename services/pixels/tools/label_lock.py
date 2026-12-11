#!/usr/bin/env python3
"""Label lock: find the product's real label in a rendered scene, put the packshot's real print back, and say if the
label could be found at all.

Why (owner, 11-12-2026, Phase 4, The Ordinary): the image model redrew the label ("+" became "•", "Intégrité" became
"Intégnté"), and the draft reached review. "Our product's supposed to eliminate the need for clients and customers
having to check product label and sizing accuracy by eye every single time." a11-adgen fixes this with
scripts/label_transfer.py, which an agent runs with a body colour and a point on the label. Papa runs with no person
in the loop, and a white label on a white bottle on a white basin has no colour to find it by. So this tool finds the
label by its print instead: the packshot's print features are matched in the render (SIFT), and a homography maps the
packshot onto the render. A redrawn print still matches well enough to be found (99 to 121 matched points on each
Phase 4 draft), so the label is found even where its words are wrong.

The new pixels follow label_transfer.py: each label pixel is the render's own clean label light plus the packshot's
ink difference, scaled by the render's light. The print is the brand's real print, and the light on it is the scene's.

A packshot with little print (under MIN_PACK_FEATURES features) has no label to lock: the tool reports that and changes
nothing. A packshot with print that cannot be found in the render (under MIN_INLIERS matched points, or a mapping that
is not a plausible view of a flat label) is reported as not found: the caller marks the label unverified.

  python3 tools/label_lock.py --in <render> --packshot <packshot> --out <picture>
"""
import argparse
import os
import sys

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from label_transfer import ink_mask, lum, masked_blur  # noqa: E402

MIN_PACK_FEATURES = 60  # fewer print features on the packshot: no label worth locking (a plain jar, a food photo)
MIN_INLIERS = 30  # the Phase 4 drafts had 99 to 121; a wrong product or a turned label has far fewer
RATIO = 0.75  # Lowe's ratio test


def flatten(path):
    """The picture as RGB float32, a transparent background made white (a packshot cutout)."""
    with Image.open(path) as img:
        img = img.convert("RGBA")
        rgba = np.asarray(img, dtype=np.float32)
    a = rgba[..., 3:4] / 255.0
    return rgba[..., :3] * a + 255.0 * (1.0 - a), rgba[..., 3] > 8


def print_area(pack, product):
    """Where the packshot has print: its dark ink, as a mask (the search area for print features)."""
    ink = ink_mask(pack, product, max(pack.shape[1] / 60, 3))
    if ink.sum() < 50:
        return None
    k = max(9, int(pack.shape[1] / 40) | 1)
    return cv2.dilate(ink.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))).astype(bool) & product


def label_area(points, pack, product):
    """The label: the box of the print features that matched, grown to take in every print mark it touches (so a word
    is never cut at its last letters), with a small margin, inside the product. The cap's ribs and the packshot's own
    shadow have few matching features and do not touch the label box, so they stay out (Phase 4: a hull of all dark
    pixels took the whole bottle and its shadow; a hull of the matches alone cut "Imperfections")."""
    x0, y0 = points.min(0)
    x1, y1 = points.max(0)
    ink = ink_mask(pack, product, max(pack.shape[1] / 60, 3)).astype(np.uint8)
    n, lab, stats, _ = cv2.connectedComponentsWithStats(cv2.dilate(ink, np.ones((3, 3), np.uint8)))
    pad = 0.03 * (x1 - x0)
    for _ in range(4):  # grow until no new mark touches the box
        grown = False
        for i in range(1, n):
            cx, cy, cw, ch, _area = stats[i]
            if cw > 0.6 * (x1 - x0) * 2 or ch > 0.6 * (y1 - y0) * 2:
                continue  # a shadow or an outline, not a print mark
            if cx <= x1 + pad and cx + cw >= x0 - pad and cy <= y1 + pad and cy + ch >= y0 - pad:
                nx0, ny0, nx1, ny1 = min(x0, cx), min(y0, cy), max(x1, cx + cw), max(y1, cy + ch)
                if (nx0, ny0, nx1, ny1) != (x0, y0, x1, y1):
                    x0, y0, x1, y1, grown = nx0, ny0, nx1, ny1, True
        if not grown:
            break
    box = np.zeros(pack.shape[:2], np.uint8)
    box[int(y0):int(y1) + 1, int(x0):int(x1) + 1] = 1
    # The label paper: the plain light area round the print, up to its own edge (a fixed margin either cut the
    # silver band or spilled onto the glass as a pale box). Brighter than the body round it, and joined to the print.
    lo = lum(pack)
    paper = (lo > np.percentile(lo[box.astype(bool)], 90) - 18) & product
    paper = cv2.morphologyEx(paper.astype(np.uint8), cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    paper = cv2.morphologyEx(paper | box, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
    _, comp = cv2.connectedComponents(paper)
    cy, cx = int((y0 + y1) / 2), int((x0 + x1) / 2)
    label = comp == comp[cy, cx]
    # Never more than a little past the print box: a white bottle on a white packshot is the same light as its label.
    m = 0.12 * (x1 - x0)
    limit = np.zeros(pack.shape[:2], bool)
    limit[int(max(y0 - m, 0)):int(y1 + m) + 1, int(max(x0 - m, 0)):int(x1 + m) + 1] = True
    label = cv2.erode((label & limit).astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
    return label & product


def plausible(H, area_mask, shape):
    """The mapped label is a convex quadrilateral inside the picture, of a sensible size, not folded or mirrored."""
    ys, xs = np.nonzero(area_mask)
    box = np.float32([[xs.min(), ys.min()], [xs.max(), ys.min()], [xs.max(), ys.max()], [xs.min(), ys.max()]])
    q = cv2.perspectiveTransform(box.reshape(-1, 1, 2), H).reshape(-1, 2)
    if not cv2.isContourConvex(q.astype(np.float32).reshape(-1, 1, 2)):
        return False, q
    h, w = shape[:2]
    area = cv2.contourArea(q.astype(np.float32))
    if area < 0.002 * w * h or area > 0.6 * w * h:
        return False, q
    sides = [np.linalg.norm(q[i] - q[(i + 1) % 4]) for i in range(4)]
    # Opposite sides of a front-on label stay alike; a strong mismatch is a false match.
    if min(sides[0], sides[2]) / max(sides[0], sides[2]) < 0.6 or min(sides[1], sides[3]) / max(sides[1], sides[3]) < 0.6:
        return False, q
    # The packshot is front-on, so the mapped box keeps its orientation: no mirror.
    u, v = q[1] - q[0], q[3] - q[0]
    if u[0] * v[1] - u[1] * v[0] <= 0:
        return False, q
    return True, q


def lock_label(render, pack, product):
    """Returns (picture or None, report). The picture is None when nothing was changed."""
    area = print_area(pack, product)
    sift = cv2.SIFT_create()
    pg = cv2.cvtColor(np.clip(pack, 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
    k1, d1 = sift.detectAndCompute(pg, area.astype(np.uint8) if area is not None else None)
    if area is None or d1 is None or len(k1) < MIN_PACK_FEATURES:
        return None, {"label": "none", "features": 0 if d1 is None else len(k1)}
    rg = cv2.cvtColor(np.clip(render, 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY)
    k2, d2 = sift.detectAndCompute(rg, None)
    if d2 is None or len(k2) < 2:
        return None, {"label": "not_found", "features": len(k1), "inliers": 0}
    pairs = cv2.BFMatcher().knnMatch(d1, d2, k=2)
    good = [m for m, n in (p for p in pairs if len(p) == 2) if m.distance < RATIO * n.distance]
    if len(good) < MIN_INLIERS:
        return None, {"label": "not_found", "features": len(k1), "inliers": len(good)}
    src = np.float32([k1[m.queryIdx].pt for m in good])
    dst = np.float32([k2[m.trainIdx].pt for m in good])
    H, inl = cv2.findHomography(src, dst, cv2.RANSAC, 4.0)
    inliers = int(inl.sum()) if inl is not None else 0
    if H is None or inliers < MIN_INLIERS:
        return None, {"label": "not_found", "features": len(k1), "inliers": inliers}
    area = label_area(src[inl.ravel().astype(bool)], pack, product)
    ok, quad = plausible(H, area, render.shape)
    if not ok:
        return None, {"label": "not_found", "features": len(k1), "inliers": inliers, "reason": "implausible view"}

    h, w = render.shape[:2]
    placed = cv2.warpPerspective(pack, H, (w, h), flags=cv2.INTER_AREA, borderMode=cv2.BORDER_REPLICATE)
    label = cv2.warpPerspective(area.astype(np.float32), H, (w, h), flags=cv2.INTER_LINEAR) > 0.5
    lw = max(np.linalg.norm(quad[1] - quad[0]), 20.0)  # the label's width in the render
    # The label_transfer.py method, with both pictures in the render's frame.
    halo = ink_mask(render, label, max(lw / 20, 4)) | (lum(render) < 0.92 * masked_blur(lum(render), label, max(lw / 20, 4)))
    k = max(5, int(round(lw / 40)) | 1)
    rclean = label & ~cv2.dilate((halo & label).astype(np.uint8), np.ones((k, k), np.uint8)).astype(bool)
    lc = lum(placed)
    pclean = (lc > 0.8 * masked_blur(lc, label, max(lw / 30, 3))) & label
    if rclean.sum() < 50 or pclean.sum() < 50:
        return None, {"label": "not_found", "features": len(k1), "inliers": inliers, "reason": "no plain label area"}
    sigma = max(lw / 14, 4)
    cr = np.dstack([masked_blur(render[..., i], rclean, sigma) for i in range(3)])
    cp = np.dstack([masked_blur(placed[..., i], pclean, sigma) for i in range(3)])
    gain = (lum(cr) / np.maximum(lum(cp), 1))[..., None]
    sig = max(lw / 30, 3)
    printed = ink_mask(placed, label, sig)
    kk = max(3, int(round(lw / 10)) | 1)
    pmark = cv2.dilate(printed.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kk, kk)))
    pmark = cv2.GaussianBlur(pmark.astype(np.float32), (0, 0), max(lw / 120, 1))[..., None]
    new = np.clip(cr + (placed - cp) * gain * pmark, 0, 255)
    wgt = cv2.GaussianBlur(cv2.erode(label.astype(np.float32), np.ones((3, 3), np.uint8)), (0, 0), 1.5)[..., None]
    # The render's own grain stays on the new label: the fine detail of the render's clean light is added back.
    grain = render - np.dstack([cv2.GaussianBlur(render[..., i], (0, 0), 1.2) for i in range(3)])
    out = render * (1 - wgt) + np.clip(new + grain * (1 - pmark), 0, 255) * wgt
    # How far the model's print was from the real print: the ink of the two, compared in the label.
    a = ink_mask(render, label, sig).astype(np.float32)
    b = printed.astype(np.float32)
    before = float((a * b).sum() / np.sqrt((a * a).sum() * (b * b).sum() + 1e-6))
    return out, {"label": "locked", "features": len(k1), "inliers": inliers, "print_match_before": round(before, 3),
                 "quad": [[round(float(x), 1), round(float(y), 1)] for x, y in quad]}


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--in", dest="src", required=True)
    p.add_argument("--packshot", required=True)
    p.add_argument("--out", required=True)
    a = p.parse_args(argv)
    render, _ = flatten(a.src)
    pack, product = flatten(a.packshot)
    out, report = lock_label(render, pack, product)
    print(report)
    if out is None:
        if report["label"] == "not_found":
            sys.exit(f"the packshot's label was not found in the render: {report}")
        Image.fromarray(np.clip(render + 0.5, 0, 255).astype(np.uint8)).save(a.out)
        return
    Image.fromarray(np.clip(out + 0.5, 0, 255).astype(np.uint8)).save(a.out)


if __name__ == "__main__":
    main()
