"""Optional scene corrections. The product and its print are outside the adjustment area."""
import cv2
import numpy as np
from PIL import Image

import exposure
import paper_clean
import scene_check


def adjust(image, look):
    """Measure on a thumbnail, apply only to the original scene, before copy and logo."""
    small = scene_check.thumbnail(image)
    hero = scene_check.outline(small)
    if hero is None:
        return image
    h, w = small.shape[:2]
    rgb = small[:, :, :3]
    median, bright = np.percentile(rgb @ exposure.LUMA, [50, 95])
    muddy = median < 85 and bright < 155
    lift = None
    if look in ("warm_studio", "colour_block"):
        lift = paper_clean.backdrop_lift(rgb[:scene_check.backdrop_height(small, hero)])
    # food_grade needs a known food region and a verified close-up. A product
    # reference alone supplies neither. Low saturation can be intentional.
    if lift is None and not muddy:
        return image

    out = np.array(image)
    if lift is not None:
        rows = int(len(lift) * image.height / h)
        correction = cv2.resize(lift, (image.width, rows))[:, :, None]
        band = out[:rows]
        band += np.minimum(np.rint(correction).astype(np.uint8), 255 - band.max(axis=2, keepdims=True))
    if muddy:
        # A soft transition outside the bounding box keeps every product pixel exact.
        x, y, width, height = hero.box
        outside = np.ones((h, w), np.uint8)
        outside[y:y + height, x:x + width] = 0
        distance = cv2.distanceTransform(outside, cv2.DIST_L2, 3)
        weight = np.clip((distance - .03 * w) / (.08 * w), 0, 1)
        weight = cv2.resize(weight, image.size)
        # Process strips to bound working memory. Fade before any channel clips.
        for start in range(0, image.height, 128):
            strip = out[start:start + 128]
            source = strip.astype(np.float32) / 255
            highlights = np.clip((.9 - source.max(axis=2)) / .2, 0, 1)
            blend = weight[start:start + 128] * highlights
            gain = exposure.expose(source, 1.08) - source
            strip[:] = np.rint((source + gain * blend[:, :, None]) * 255).astype(np.uint8)
    return Image.fromarray(out)
