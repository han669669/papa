"""Make the site's sample ads with the same steps as the live render worker.

Each sample starts from a pack shot (the customer's product photo), goes through the
fal.ai edit endpoint with the worker's scene rules, then through the pixel service's
own photo finish and compose functions. Run: FAL_KEY=... python scripts/samples/make_samples.py <workdir>
"""

from __future__ import annotations

import base64
import concurrent.futures
import json
import os
import sys
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "services", "pixels"))

import handler  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

FAL = "https://fal.run/openai/gpt-image-2.5/sunburst"
# Kept in step with SCENE_RULES in services/api/src/render-worker.ts.
SCENE_RULES = (
    " The attached photograph shows the real product. Keep its shape, label, colours and proportions exactly as shown."
    " Do not add, change or invent any text, letters, numbers, logos or watermarks anywhere in the image."
)
CALM_TOP = " Keep the top third of the frame calm and uncluttered."

SAMPLES = [
    {
        "id": "coldbrew", "brand": "NORTH DOCK", "logo_ink": "light",
        "pack": "a 330 ml amber glass bottle of cold brew coffee with a black screw cap and a matte black label that reads NORTH DOCK in small white capitals with COLD BREW below it",
        "scene": "The bottle stands on wet black slate with clear ice cubes and a few coffee beans, moody low-key studio light, warm rim light, product in the lower half, empty dark space above.",
        "headline": "Steeped 18 hours.", "subline": "Never bitter.",
    },
    {
        "id": "matcha", "brand": "UJI WORKS", "logo_ink": "dark",
        "pack": "a small round deep green metal tea tin with a cream paper label that reads UJI WORKS in small dark green capitals with CEREMONIAL MATCHA below it",
        "scene": "The tin sits on a pale oak table beside a hand-thrown ceramic bowl of whisked matcha and a bamboo whisk, soft morning window light with leaf shadows, sage green wall behind, calm editorial still life.",
    },
    {
        "id": "oatlatte", "brand": "KOPI LAB", "logo_ink": "dark",
        "pack": "a one litre pale blue drinks carton with a white screw cap, printed with KOPI LAB in small navy capitals and OAT LATTE below it",
        "scene": "The carton stands on a brushed steel cafe counter next to a tall glass of iced oat latte with swirling coffee, cool daylight, pale blue-grey wall, product on the right in the lower half, clean empty wall above.",
        "headline": "Six cartons. Ready to pour.", "subline": "Oat latte, delivered monthly.",
    },
    {
        "id": "serum", "brand": "LUMEN", "logo_ink": "dark",
        "pack": "a 30 ml frosted glass dropper bottle with a white dropper cap and a minimal white label that reads LUMEN in small black capitals with VITAMIN C SERUM below it",
        "scene": "The bottle stands on a block of pale travertine stone with a slice of orange and water droplets, warm soft daylight, peach plaster wall behind, long soft shadow, premium skincare still life.",
    },
    {
        "id": "granola", "brand": "FIELD DAY", "logo_ink": "light",
        "pack": "a matte kraft paper stand-up pouch of granola with a forest green label band that reads FIELD DAY in small cream capitals with MAPLE PECAN GRANOLA below it",
        "scene": "The pouch stands on a dark walnut breakfast table beside a ceramic bowl of yoghurt and granola with pecans, deep forest green wall behind, warm side light, product in the lower half, plain dark wall above.",
        "headline": "Baked slow. Gone fast.", "subline": "Small-batch maple pecan granola.",
    },
    {
        "id": "hydration", "brand": "TIDE", "logo_ink": "light",
        "pack": "a slim 330 ml matte aqua blue drinks can printed with TIDE in small white capitals and ELECTROLYTE WATER below it",
        "scene": "The can stands in shallow rippling water on dark blue stone with splashes frozen in the air and bright caustic light patterns, deep blue background, crisp sports drink photograph.",
    },
]


def call(path: str, body: dict, key: str) -> bytes:
    req = urllib.request.Request(
        f"{FAL}/{path}",
        data=json.dumps(body).encode(),
        headers={"Authorization": f"Key {key}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=300) as res:
        url = json.load(res)["images"][0]["url"]
    with urllib.request.urlopen(url, timeout=120) as img:
        return img.read()


def make_logo(brand: str, ink: str, path: str) -> None:
    colour = handler.INK_LIGHT if ink == "light" else handler.INK_DARK
    font = handler._font(120, 700)
    probe = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
    spaced = " ".join(brand)
    box = probe.textbbox((0, 0), spaced, font=font)
    logo = Image.new("RGBA", (box[2] - box[0] + 8, box[3] - box[1] + 8), (0, 0, 0, 0))
    ImageDraw.Draw(logo).text((4 - box[0], 4 - box[1]), spaced, font=font, fill=(*colour, 255))
    logo.save(path)


def make(sample: dict, work: str, key: str) -> str:
    sid = sample["id"]
    pack = os.path.join(work, f"{sid}-pack.png")
    if not os.path.exists(pack):
        data = call(
            "text-to-image",
            {
                "prompt": f"Plain e-commerce pack shot, front view, of {sample['pack']}. Centred on a seamless light grey background, even soft light, no props, no other text.",
                "image_size": {"width": 1024, "height": 1280}, "quality": "medium", "num_images": 1,
            },
            key,
        )
        open(pack, "wb").write(data)
    raw = os.path.join(work, f"{sid}-raw.png")
    if not os.path.exists(raw):
        with open(pack, "rb") as fh:
            uri = "data:image/png;base64," + base64.b64encode(fh.read()).decode()
        data = call(
            "edit",
            {
                "prompt": sample["scene"] + SCENE_RULES + (CALM_TOP if sample.get("headline") else ""),
                "image_urls": [uri],
                "image_size": {"width": 1536, "height": 1920}, "quality": "high", "num_images": 1,
            },
            key,
        )
        open(raw, "wb").write(data)
    finished = os.path.join(work, f"{sid}-finished.png")
    handler.apply_photo_finish(raw, finished)
    logo = os.path.join(work, f"{sid}-logo.png")
    make_logo(sample["brand"], sample["logo_ink"], logo)
    final = os.path.join(work, f"{sid}-final.png")
    res = handler.compose_ad(finished, final, sample.get("headline"), sample.get("subline"), logo)
    assert res.get("copy_exact", True), sid
    # The site shows the finished ad. The workspace demo shows the scene and sets the brief's own text over it.
    for app, source in (("marketing", final), ("web", finished)):
        with Image.open(source) as img:
            for width in (480, 800):
                small = img.convert("RGB").resize((width, width * 5 // 4), Image.LANCZOS)
                small.save(os.path.join(ROOT, "apps", app, "public", "samples", f"{sid}-{width}.webp"), quality=84, method=6)
    return f"{sid}: {res.get('apca_lc', '-')}"


if __name__ == "__main__":
    workdir = sys.argv[1]
    fal_key = os.environ["FAL_KEY"]
    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        for line in pool.map(lambda s: make(s, workdir, fal_key), SAMPLES):
            print(line)
