// The house recipe: fixed prompt templates for every render. No language model writes them.
// Source: a11-adgen docs/creative-playbook.md §7.1 (the three prompts), §7.2 (one look per stage),
// §7.13 (engine v1, wild), docs/render-checklist.md §1 and §4, and worker/fal.ts (the suffix).
// See docs/plans/2026-12-05-engine-port.md.
import type { Look, Treatment } from "@papa/domain";

interface LookSpec {
  /** "native" looks open as a phone photo; the rest as a studio photograph. */
  native: boolean;
  /** Backdrop, light and camera in one sentence (§7.2). */
  scene: string;
  /** The natural texture the final keeps (§7.1 prompt 2). */
  texture: string;
}

export const LOOKS: Record<Look, LookSpec> = {
  warm_studio: {
    native: false,
    scene:
      "A seamless warm cream sweep, soft window light from the left with soft window shadows, the camera at eye level, the product a little right of centre",
    texture: "fine grain on a studio sweep",
  },
  colour_block: {
    native: false,
    scene:
      "One bold flat colour backdrop that suits the pack, hard direct light with one crisp shadow, the camera slightly above, the product centred low",
    texture: "fine grain on a flat colour backdrop",
  },
  real_surface: {
    native: false,
    scene:
      "A real material from the buyer's day, such as a stone counter or a wooden desk, morning daylight, a three-quarter view from above",
    texture: "the real grain of the surface",
  },
  phone_photo: {
    native: true,
    scene: "An ordinary real place, mixed indoor light, the camera at handheld phone height and slightly tilted",
    texture: "slight phone grain",
  },
  top_down: {
    native: false,
    scene: "One plain surface, even soft light, the camera straight down",
    texture: "fine grain on a plain surface",
  },
};

export const DEFAULT_LOOK: Look = "real_surface"; // a real place, not a seamless set (owner, 12-12-2026)

const lookOf = (look: Look | null | undefined): LookSpec => LOOKS[look ?? DEFAULT_LOOK] ?? LOOKS[DEFAULT_LOOK];

// worker/fal.ts SUFFIX_HEAD and SUFFIX_TAIL. Render checklist D1, D3, D4 and F1: true for every ad.
const SUFFIX_HEAD =
  "Format: a 4:5 portrait static ad. Do not paint a button, a call to action, a URL or a price. " +
  "No readable text except the product's own label: no handwriting, notes, cards or printed paper on props. ";
const SUFFIX_TAIL = "No drip, spill or stain on the product or a prop.";

/** Added once to every HEADLINE render. */
export const RENDER_SUFFIX =
  SUFFIX_HEAD +
  "Every object keeps its real size next to the product and either rests on a surface with a contact shadow or is held in a hand; nothing floats. " +
  SUFFIX_TAIL;

/** Added once to every WILD render: the same text without the real-size rule (scale is free in a wild concept). */
export const RENDER_SUFFIX_WILD =
  SUFFIX_HEAD + "Every object either rests on a surface with a contact shadow or is held in a hand; nothing floats. " + SUFFIX_TAIL;

// Render checklist §4: the style lines that worked.
const NO_CG = "No glamorization, no heavy retouching, no glossy CG finish. Avoid cinematic lighting and dramatic colour grading.";
const styleLine = (look: LookSpec) =>
  look.native
    ? `A real phone photo, honest and unposed: real light, real surfaces, slight phone grain. ${NO_CG}`
    : `A real studio photograph, honest and unposed: real paper texture, natural light falloff, fine grain. ${NO_CG}`;
const opener = (look: LookSpec) =>
  look.native ? "Real phone photo, honest and unposed" : "Premium studio product photograph";

// D10: the product takes the scene's light, never the packshot's studio highlight.
const SCENE_LIGHT =
  "Light the product with the scene's own light: the highlight on the side the light comes from, the shade on the far side, and a contact shadow that agrees with the other shadows.";
// D2: food the model draws reads as AI with crumbs, smears or pulled-apart slices.
const FOOD = "If food shows, it looks like real photographed food: clean cut faces, no crumbs anywhere.";
const NO_WORDS = "No words, letters or numbers anywhere in the picture except the product's own print.";
// The logo and the words are set in code after the render, in the top of the picture.
const ROOM_HEADLINE =
  "Leave the top band of the picture plain for a logo added later, and leave the upper part of the picture, from 15% to 42% of the height, as plain, even backdrop for words added later. The top of the product and of every object sits below 45% of the height.";
const ROOM_WILD = "Leave the top band of the picture plain for a logo added later.";

/**
 * Approved copy is placed by code. It must never reach the image model, even when a brief repeats it.
 * Whole words only: a "GO" headline must not cut "GOLDEN hour".
 */
export function stripCopy(text: string, copy: (string | null | undefined)[]): string {
  return copy
    .reduce<string>(
      (out, words) =>
        words
          ? out.replace(
              new RegExp(`(?<![\\p{L}\\p{N}])${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "gu"),
              "",
            )
          : out,
      // Stored copy is NFC. Compare in the same form, or a pasted accent hides the match.
      text.normalize("NFC"),
    )
    .replace(/\s+/g, " ")
    .trim();
}

const sentence = (text: string) => (text === "" || /[.!?]$/.test(text) ? text : `${text}.`);

export interface DraftInput {
  treatment: Treatment;
  look: Look | null | undefined;
  productName: string;
  /** The customer's brief: the scene (HEADLINE) or the concept (WILD). Untrusted text. */
  scene: string;
  /** The approved headline and subline, cut out of the scene. */
  copy: (string | null | undefined)[];
}

/** §7.1 prompt 1 (HEADLINE) and §7.13 (WILD). Image 1 is the verified product photo. */
export function buildDraftPrompt(input: DraftInput): string {
  const look = lookOf(input.look);
  const scene = sentence(stripCopy(input.scene, input.copy));
  const product =
    `Image 1 is the exact product: ${input.productName.trim()}. ` +
    "Keep its label, its print, its cap or closure and its pack material exactly as in the photo, at its real proportions.";
  if (input.treatment === "wild") {
    return [
      `${opener(look)} for a static social ad with no words. ${product}`,
      `Concept: ${scene} ${sentence(look.scene)} Scale and the extras are free; the product stays exactly as in image 1. ${SCENE_LIGHT} No human faces. No hands.`,
      `${NO_WORDS} ${ROOM_WILD}`,
      `${styleLine(look)} ${FOOD} Not an illustration, no glossy AI look.`,
      RENDER_SUFFIX_WILD,
    ].join("\n\n");
  }
  return [
    `${opener(look)} for a static social ad. ${product}`,
    `Scene: ${scene} ${sentence(look.scene)} ${SCENE_LIGHT} No other objects. No hands.`,
    `${NO_WORDS} ${ROOM_HEADLINE}`,
    `Calm and minimal, with generous clean space. ${styleLine(look)} ${FOOD} Not an illustration, no glossy AI look.`,
    RENDER_SUFFIX,
  ].join("\n\n");
}

/** §7.1 prompt 2. Image 1 is the chosen draft's scene (before words and logo). The final keeps it and improves only the finish. */
export function buildFinalPrompt(input: { treatment: Treatment; look: Look | null | undefined }): string {
  const look = lookOf(input.look);
  const wild = input.treatment === "wild";
  return [
    "Recreate image 1 as a high-quality final ad. Keep everything in image 1 the same: composition, camera, light, every object, the product, its label and the product's own print exactly. " +
      `Do not add any word, letter or number. Keep the top band${wild ? "" : " and the upper part of the picture"} plain and even, with nothing in it: the words and the logo are set in code after this render.`,
    "Keep the light, the shadows and the backdrop exactly as in image 1. " +
      `Improve only the finish: crisp clean letter edges on the product's print, real material reflections and the natural texture of this look (${look.texture}). ` +
      "No glare, streak or reflection across any letter." +
      // WI7: a wild final is a light touch. A "more perfect" final read as AI.
      (wild ? " Do not make the product, the food or the extras more perfect than in image 1." : ""),
    "A real photograph, calm and minimal, no glossy AI look.",
    wild ? RENDER_SUFFIX_WILD : RENDER_SUFFIX,
  ].join("\n\n");
}

/** Where the chosen draft's scene is kept, so its final can start from it. One object per creative, replaced on each render. */
export const sceneKey = (creativeId: string) => `obj/${creativeId}.png`;
