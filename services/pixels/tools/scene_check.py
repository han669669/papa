"""Measure a single, complete product silhouette before adding type or a logo."""
from dataclasses import dataclass

import cv2
import numpy as np
from PIL import Image

import cap_check


@dataclass
class Outline:
    # Coordinates are in the thumbnail, never in the original render.
    box: tuple[int, int, int, int]
    mask: np.ndarray
    ratio: float
    fill: float


def thumbnail(image):
    thumb = image.copy()
    thumb.thumbnail((640, 640), Image.Resampling.LANCZOS)
    return np.asarray(thumb.convert("RGBA"))


def outline(rgba, *, reference=False):
    """Ignore gradual changes of light. Require a dominant closed edge, clear of the frame."""
    h, w = rgba.shape[:2]
    alpha = rgba[:, :, 3]
    if reference and np.mean(alpha < 16) > .02:
        edges = (alpha >= 128).astype(np.uint8)
    else:
        # Per-channel edges retain coloured cartons against a wall of equal luminance.
        smooth = cv2.GaussianBlur(rgba[:, :, :3], (5, 5), 1.1)
        edges = np.maximum.reduce([cv2.Canny(channel, 28, 65) for channel in cv2.split(smooth)])
        edges = cv2.morphologyEx(edges, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))

    contours, hierarchy = cv2.findContours(edges, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
    candidates = []
    partial = []
    for i, contour in enumerate(contours):
        if hierarchy[0, i, 3] != -1:
            continue  # a printed panel inside the silhouette is never another product
        area = cv2.contourArea(contour)
        x, y, bw, bh = cv2.boundingRect(contour)
        if area < .015 * w * h or min(x, y, w - x - bw, h - y - bh) < 2:
            if bw * bh > .03 * w * h:
                partial.append(cv2.convexHull(contour))
            continue
        if not reference and (y + bh < .4 * h or not .15 * w < x + bw / 2 < .85 * w):
            continue
        # A thin cast shadow can extend the outer edge. Prefer its closed inner
        # boundary only when it encloses almost all the same area.
        child = hierarchy[0, i, 2]
        while child != -1:
            inner_area = cv2.contourArea(contours[child])
            if inner_area > .9 * area:
                area, contour = inner_area, contours[child]
                break
            child = hierarchy[0, child, 0]
        candidates.append((area, contour))
    candidates.sort(key=lambda pair: -pair[0])
    if not candidates or (len(candidates) > 1 and candidates[1][0] > .35 * candidates[0][0]):
        return None
    area, contour = candidates[0]
    x, y, bw, bh = cv2.boundingRect(contour)
    if area < .03 * w * h or min(bw, bh) < 20:
        return None
    # A broken outline around a closed label is ambiguous. Never gate on the label alone.
    if any(cv2.pointPolygonTest(hull, (x + bw / 2, y + bh / 2), False) >= 0 for hull in partial):
        return None
    # Measure along the object's axes. An oblique pose can swap width and height.
    _, (a, b), angle = cv2.minAreaRect(contour)
    angle %= 180
    if 25 < angle % 90 < 65 or area < .55 * a * b:
        return None
    width, height = (b, a) if 45 < angle < 135 else (a, b)
    mask = np.zeros((bh, bw), np.uint8)
    cv2.drawContours(mask, [contour], -1, 1, cv2.FILLED, offset=(-x, -y))
    return Outline((x, y, bw, bh), mask, width / height, area / (a * b))


def cap_pose(mask):
    """Measure a narrow, straight-sided closure above a wider, upright body."""
    h, w = mask.shape
    if h < 70 or h < w:
        return None
    left = mask.argmax(axis=1)
    right = w - 1 - mask[:, ::-1].argmax(axis=1)
    widths = right - left + 1
    body = slice(h // 2, 9 * h // 10)
    body_width = np.median(widths[body])
    if body_width < .8 * w or max(np.ptp(left[body]), np.ptp(right[body])) > .06 * body_width:
        return None
    # Use the longest stable run above the shoulders, ignoring a rounded top.
    rows = np.arange(h)
    narrow = (rows < .42 * h) & (widths > .2 * body_width) & (widths < .8 * body_width)
    runs = cap_check.split_rows(widths, (left + right) / 2, narrow)
    if not runs:
        return None
    start, end = max(runs, key=lambda run: run[1] - run[0])
    if end - start < max(8, .07 * h):
        return None
    centre = (left + right) / 2
    cap = slice(start, end + 1)
    slope, _ = np.polyfit(rows[cap], centre[cap], 1)
    offset = (np.median(centre[cap]) - np.median(centre[body])) / body_width
    return offset, slope


def face_taper(mask):
    """Compare opposite sides only for a convex, four-corner silhouette."""
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    contour = max(contours, key=cv2.contourArea)
    corners = cv2.approxPolyDP(contour, .018 * cv2.arcLength(contour, True), True)
    if len(corners) != 4 or not cv2.isContourConvex(corners):
        return None
    points = corners[:, 0].astype(float)
    lengths = np.linalg.norm(points - np.roll(points, 1, axis=0), axis=1)
    return float(np.max(lengths / np.roll(lengths, 2)) - 1)


def geometry_warnings(hero, reference):
    # Perspective can change these measurements. A person decides on a warning.
    cap = cap_pose(hero.mask)
    original = cap_pose(reference.mask)
    if cap is not None and original is not None:
        if abs(cap[0] - original[0]) > .09 or abs(cap[1] - original[1]) > .18:
            return [("CAP_MISALIGNED", "The cap appears tilted or off centre against the body. Check it against the photo.")]
    if reference.fill > .94:
        taper = face_taper(hero.mask)
        original_taper = face_taper(reference.mask)
        if taper is not None and original_taper is not None and taper - original_taper > .35:
            return [("BOX_FACE_DISTORTED", "Opposite edges of the box differ sharply in length. Check the face against the photo.")]
    return []


def _pack_chromaticity(rgba, region):
    """Median true CIE Lab (a*, b*) and chroma C* inside a cohesive eroded pack interior."""
    x, y, bw, bh = region.box
    patch = rgba[y : y + bh, x : x + bw, :3]
    if patch.shape[:2] != region.mask.shape:
        return None
    # Erode inward with zero border padding so tight silhouette edges never leak backdrop pixels.
    kernel_size = min(13, max(5, (min(bw, bh) // 20) | 1))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kernel_size, kernel_size))
    interior = (
        cv2.erode(
            region.mask,
            kernel,
            borderType=cv2.BORDER_CONSTANT,
            borderValue=0,
        )
        > 0
    )
    if int(interior.sum()) < 200:
        return None
    lab = cv2.cvtColor(patch, cv2.COLOR_RGB2LAB).astype(np.float64)
    l_star = lab[:, :, 0] * (100.0 / 255.0)
    a_star = lab[:, :, 1] - 128.0
    b_star = lab[:, :, 2] - 128.0
    # Keep high-L* pixels on white/very-light packs; drop isolated specular highlights on non-white packs.
    bright_share = float(np.mean(l_star[interior] >= 92.0))
    max_l = 100.0 if bright_share >= 0.45 else 95.0
    valid = interior & (l_star >= 12.0) & (l_star <= max_l)
    if int(valid.sum()) < 200:
        return None
    a_valid = a_star[valid]
    b_valid = b_star[valid]
    a_med = float(np.median(a_valid))
    b_med = float(np.median(b_valid))
    # Skip bimodal / strongly two-tone silhouettes conservatively when no single body colour dominates.
    spread = np.hypot(a_valid - a_med, b_valid - b_med)
    if float(np.percentile(spread, 65)) > 18.0:
        return None
    chroma = float(np.hypot(a_med, b_med))
    hue = float(np.degrees(np.arctan2(b_med, a_med)) % 360.0)
    return a_med, b_med, chroma, hue


def colour_warning(creative, hero, reference, original):
    """Conservative, non-blocking warning when the pack's main colour shifts clearly from the photo."""
    if hero is None or original is None:
        return []
    hero_stats = _pack_chromaticity(creative, hero)
    ref_stats = _pack_chromaticity(reference, original)
    if hero_stats is None or ref_stats is None:
        return []
    a_hero, b_hero, c_hero, h_hero = hero_stats
    a_ref, b_ref, c_ref, h_ref = ref_stats
    dab = float(np.hypot(a_hero - a_ref, b_hero - b_ref))
    dc = c_hero - c_ref

    shifted = False
    if c_ref >= 18.0 and c_hero >= 12.0:
        hue_diff = abs(h_hero - h_ref)
        hue_diff = min(hue_diff, 360.0 - hue_diff)
        if hue_diff >= 15.0 and dab >= 22.0:
            shifted = True
    if c_ref >= 30.0 and c_hero <= 10.0 and dab >= 24.0:
        shifted = True
    if c_ref < 18.0 and dab >= 18.0 and dc >= 14.0:
        shifted = True
    if c_ref < 25.0 and dab >= 24.0 and dc >= 24.0:
        shifted = True

    if shifted:
        return [("PACK_COLOUR_SHIFT", "Pack colour looks shifted from your product photo. Check it against the photo.")]
    return []


def backdrop_height(scene, hero):
    """Keep clear of the entire product, including its own marks and lettering."""
    height = scene.shape[0]
    band = int(.28 * height)
    return band if hero is None else min(band, max(0, hero.box[1] - int(.04 * height)))


def backdrop_mark(scene, hero):
    """A compact, sharp mark in the reserved band merits inspection, even if OCR cannot name it."""
    band = scene[:backdrop_height(scene, hero), :, :3]
    h, w = band.shape[:2]
    if h < 12 or w < 40:
        return False
    smooth = cv2.GaussianBlur(band, (3, 3), .9)
    edges = np.maximum.reduce([cv2.Canny(channel, 50, 120) for channel in cv2.split(smooth)])
    joined = cv2.dilate(edges, np.ones((3, 3), np.uint8))
    _, _, stats, _ = cv2.connectedComponentsWithStats(joined)
    for x, y, width, height, area in stats[1:]:
        if min(x, y, w - x - width, h - y - height) < 1:
            continue
        if .01 * w <= width <= .48 * w and .018 * w <= height <= .16 * w and area > .12 * width * height:
            return True
    return False
