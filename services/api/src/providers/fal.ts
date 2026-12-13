import { OUTPUT_TARGETS, type CreativeStage } from "@papa/domain";

export interface FalRenderRequest {
  prompt: string;
  /** The fixed house rule for every image, sent as the model's system instruction. */
  systemPrompt: string;
  stage: CreativeStage;
  /** The authoritative product photograph as a data URI. The model draws the scene around it. */
  productImage: string;
}

export interface FalRenderResult {
  imageUrl: string;
  width: number;
  height: number;
  stage: CreativeStage;
  /** What fal.ai charged for the image, in US dollars, when its answer says. */
  costUsd?: number;
}

export interface FalClient {
  renderFourByFive(apiKey: string, req: FalRenderRequest): Promise<FalRenderResult>;
}

/**
 * The image model's content check refused the request (HTTP 422, content_policy_violation). fal names only the body,
 * so it may be the prompt's words or the product photo; on a11-dev it was words ("a dropper bottle on a block of ice"
 * and the old room line, 13-12-2026). fal may still bill a refusal if GPU work had started.
 */
export class FalContentRefusedError extends Error {
  constructor() {
    super("fal.ai's content check refused the render (HTTP 422, content_policy_violation)");
    this.name = "FalContentRefusedError";
  }
}

/** fal.ai refused the workspace's own key. That is for the workspace to put right, not a fault of Papa. */
export class FalKeyRefusedError extends Error {
  constructor(status: number) {
    super(`fal.ai refused the key with HTTP ${status}`);
    this.name = "FalKeyRefusedError";
  }
}

/** The fal.ai endpoint of the image model: Nano Banana 3, edit mode, so the product photo is its reference. */
export const FAL_IMAGE_ENDPOINT = "https://fal.run/google/nano-banana-3/edit";

/**
 * BYOK fal.ai Nano Banana 3 adapter (owner, 12-12-2026): 4:5 at 2K with minimal thinking, for both engines.
 * 2K is needed for the label: at 1K the model garbled it in 4 of 4 tests.
 */
export function createFalClient(fetchImpl: typeof fetch = fetch): FalClient {
  return {
    async renderFourByFive(apiKey, req) {
      const target = OUTPUT_TARGETS[req.stage];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 150_000);
      try {
        const res = await fetchImpl(FAL_IMAGE_ENDPOINT, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Key ${apiKey}`,
          },
          body: JSON.stringify({
            prompt: req.prompt,
            system_prompt: req.systemPrompt,
            image_urls: [req.productImage],
            aspect_ratio: target.aspectRatio,
            resolution: "2K",
            thinking_level: "minimal",
            output_format: "png",
            num_images: 1,
          }),
          signal: controller.signal,
        });
        if (res.status === 401 || res.status === 403) throw new FalKeyRefusedError(res.status);
        if (!res.ok) {
          // fal names a refused prompt in the 422 body; any other failure keeps its status only.
          const detail = res.status === 422 ? await res.text().catch(() => "") : "";
          if (detail.includes("content_policy_violation")) throw new FalContentRefusedError();
          throw new Error(`fal.ai render failed with HTTP ${res.status}`);
        }
        const data = (await res.json()) as {
          images?: Array<{ url?: string; width?: unknown; height?: unknown }>;
          usage?: { cost?: unknown };
        };
        const imageUrl = data.images?.[0]?.url;
        if (!imageUrl || !imageUrl.startsWith("https://")) {
          throw new Error("fal.ai response did not contain a valid HTTPS image URL.");
        }
        const cost = data.usage?.cost;
        // fal picks the pixel size from the aspect ratio and resolution; report the size it gives, when it says.
        const size = (v: unknown, fallback: number) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : fallback);
        return {
          imageUrl,
          width: size(data.images?.[0]?.width, target.width),
          height: size(data.images?.[0]?.height, target.height),
          stage: req.stage,
          ...(typeof cost === "number" && Number.isFinite(cost) ? { costUsd: cost } : {}),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
