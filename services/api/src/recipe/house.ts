// The house recipe: fixed prompt templates for every render. No language model writes them.
// Source: a11-adgen docs/creative-playbook.md §7.1 (the three prompts), §7.2 (one look per stage),
// §7.13 (engine v1, wild), docs/render-checklist.md §1 and §4, and worker/fal.ts (the suffix).
// See docs/plans/2026-12-05-engine-port.md.
import type { Look, Treatment } from "@papa/domain";

// rules_get shares these setups with the art director. Pair camera cues with visible effects.
export const LOOKS: Record<Look, string> = {
  warm_studio:
    "Photograph at label height from a step back with an 85mm lens at f/8. A warm matt paper sweep curves away behind the product. " +
    "A tall window through a scrim on the left casts a soft shadow right. White card returns a little light to the shaded edge.",
  colour_block:
    "Look slightly down with a 90mm lens at f/8 from far enough back to keep the front face square. " +
    "One flat matt colour separates the silhouette from the ground. A small hard key high on the right throws one crisp shadow left. " +
    "Use inverse-square fall-off from this compact source, with the far side darker.",
  real_surface:
    "Use a 50mm lens at f/5.6 just above the product for a shallow three-quarter view. " +
    "Raking daylight from a window on the right reveals the natural texture of the surface in the scene. The shadow runs left and the far edge softens.",
  phone_photo:
    "Take a handheld phone photograph with the main camera at 26mm equivalent, f/1.8. " +
    "Step back, keep the label near the optical axis and let the wider view show the everyday surface in deep focus. " +
    "A window on the left casts a short shadow right. Keep slight noise in the shade.",
  top_down:
    "Point a 60mm lens straight down at f/8, sensor parallel to the table. Lay the product front up on a finely textured matt surface. " +
    "A broad diffuser on the left gives even exposure and a soft shadow just to the right. Keep the whole label plane in focus.",
};

export const DEFAULT_LOOK: Look = "warm_studio";

const FORMAT =
  "Format: a 4:5 portrait static ad. No words, letters or numbers anywhere in the picture except the product's own print. " +
  "Do not paint a button, a call to action, a URL, a price or invented text. " +
  "No drip, spill or stain on the product or a prop. Rest each object on a surface with a tight contact shadow at the base.";

export const RENDER_SUFFIX = FORMAT + " Every object keeps its real size next to the product.";
export const RENDER_SUFFIX_WILD = FORMAT + " Scale is free. Preserve the product's own proportions.";

const SCENE_LIGHT =
  "Light the product with the scene's own light. Keep the far side in shade and all shadows consistent. " +
  "Keep lighting equipment out of frame. Match reflections to the source and the materials present. " +
  "Curved glass reflects the source shape, foil breaks highlights at folds, cardboard scatters light and clear liquid transmits its colour. " +
  "Keep reflections clear of the print. Focus sharply across the front label. Let detail soften naturally with distance from that plane. " +
  "Keep whites neutral, colours true to the reference, fine surface texture and detail in the brightest tones.";
const FOOD = "If food is visible, show its true texture and clean cut faces, free of loose crumbs.";

// The provider refused descriptions of subsequent compositing (HTTP 422, 13-12-2026). Describe only the backdrop.
const ROOM_HEADLINE =
  "Keep the upper part of the picture, from the top edge down to 42% of the height, as plain, even, empty backdrop. The top of the product and of every object sits below 45% of the height.";
const ROOM_WILD = "Keep the top fifth of the picture plain, empty backdrop.";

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
  const look = LOOKS[input.look ?? DEFAULT_LOOK] ?? LOOKS[DEFAULT_LOOK];
  const scene = sentence(stripCopy(input.scene, input.copy));
  // Nano Banana 3 prompting (engine-port §8.2): give image 1 its role, and quote every label line.
  const product =
    `Image 1 is the product photo: ${input.productName.trim()}. Copy only the product from it, at its real proportions, ` +
    "with its label, its print, its cap or closure and its pack material exactly as in the photo. Do not copy image 1's background or its light." +
    labelSentence(input.labelText);
  const wild = input.treatment === "wild";
  return [
    product,
    wild ? `Concept: ${scene} No human faces or hands.` : `Scene: ${scene} Show only the objects described. No hands.`,
    look,
    wild ? ROOM_WILD : ROOM_HEADLINE,
    `${SCENE_LIGHT} ${FOOD}`,
    wild ? RENDER_SUFFIX_WILD : RENDER_SUFFIX,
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
