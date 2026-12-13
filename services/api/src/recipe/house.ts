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
}

export const LOOKS: Record<Look, LookSpec> = {
  warm_studio: {
    native: false,
    scene:
      "A seamless warm cream sweep, soft window light from the left with soft window shadows, the camera at eye level, the product a little right of centre",
  },
  colour_block: {
    native: false,
    scene:
      "One bold flat colour backdrop that suits the pack, hard direct light with one crisp shadow, the camera slightly above, the product centred low",
  },
  real_surface: {
    native: false,
    scene:
      "A real material from the buyer's day, such as a stone counter or a wooden desk, morning daylight, a three-quarter view from above",
  },
  phone_photo: {
    native: true,
    scene: "An ordinary real place, mixed indoor light, the camera at handheld phone height and slightly tilted",
  },
  top_down: {
    native: false,
    scene: "One plain surface, even soft light, the camera straight down",
  },
};

export const DEFAULT_LOOK: Look = "warm_studio";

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
// The logo and the words are set in code after the render, in the top of the picture. Never say so to the model:
// Nano Banana 3's content check refused every render whose prompt asked for room for "a logo added later" or "words
// added later" next to the system prompt's "copy every printed word exactly" (HTTP 422, content_policy_violation,
// a11-dev, 13-12-2026). Ask only for plain, empty backdrop.
const ROOM_HEADLINE =
  "Keep the upper part of the picture, from the top edge down to 42% of the height, as plain, even, empty backdrop. The top of the product and of every object sits below 45% of the height.";
const ROOM_WILD = "Keep a plain, empty strip of backdrop along the top edge of the picture.";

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

/**
 * The label's printed lines, in reading order (Papa's test, 12-12-2026: with the lines quoted, 3 of 3 labels were
 * exact at 2K). Each line keeps every printed character and space inside it; only the ends of a line and blank lines
 * go. The schema caps the whole text at 1500 characters.
 */
export function labelLines(labelText: string | null | undefined): string[] {
  if (!labelText) return [];
  return labelText
    .normalize("NFC")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 30);
}

function labelSentence(labelText: string | null | undefined): string {
  const lines = labelLines(labelText);
  if (!lines.length) return "";
  // Customer text: each line is a JSON string, so a printed quote mark stays exact and cannot end the quote.
  return (
    ` The front label reads, line by line in reading order: ${lines.map((l) => JSON.stringify(l)).join(", ")}.` +
    " Copy every line exactly as written, letter by letter; never add, drop, move or respell a word."
  );
}

export interface DraftInput {
  treatment: Treatment;
  look: Look | null | undefined;
  productName: string;
  /** The front label's printed lines, in reading order (engine-port step 2). Untrusted text, quoted as data. */
  labelText?: string | null;
  /** The customer's brief: the scene (HEADLINE) or the concept (WILD). Untrusted text. */
  scene: string;
  /** The approved headline and subline, cut out of the scene. */
  copy: (string | null | undefined)[];
}

/** §7.1 prompt 1 (HEADLINE) and §7.13 (WILD). Image 1 is the verified product photo. */
export function buildDraftPrompt(input: DraftInput): string {
  const look = lookOf(input.look);
  const scene = sentence(stripCopy(input.scene, input.copy));
  // Nano Banana 3 prompting (engine-port §8.2): give image 1 its role, and quote every label line.
  const product =
    `Image 1 is the product photo: ${input.productName.trim()}. Copy only the product from it, at its real proportions, ` +
    "with its label, its print, its cap or closure and its pack material exactly as in the photo. Do not copy image 1's background or its light." +
    labelSentence(input.labelText);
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

/**
 * The fixed house rule for every image, sent to the model as its system instruction (Nano Banana 3 prompting
 * guide, Google, 08-12-2026). The brief's own prompt still repeats the per-look and format rules, so keep the two in step.
 */
export const RENDER_SYSTEM_PROMPT =
  "You make photographs for static 4:5 paid-social product ads. The product in every image is the real product from the reference photo: " +
  "copy its shape, proportions, materials, colours and every printed word exactly, and never invent, move or respell any text on it. " +
  "Add no other text, letters or numbers anywhere in the picture. " +
  "The picture must look like a real camera photograph, never a 3D render or an illustration.";
