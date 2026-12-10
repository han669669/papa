import { OUTPUT_TARGETS, type CreativeStage } from "@papa/domain";

export interface FalRenderRequest {
  prompt: string;
  stage: CreativeStage;
  /** The authoritative product photograph as a data URI. The model edits around it. */
  productImage: string;
}

export interface FalRenderResult {
  imageUrl: string;
  width: number;
  height: number;
  stage: CreativeStage;
}

export interface FalClient {
  renderFourByFive(apiKey: string, req: FalRenderRequest): Promise<FalRenderResult>;
}

/** fal.ai refused the workspace's own key. That is for the workspace to put right, not a fault of Papa. */
export class FalKeyRefusedError extends Error {
  constructor(status: number) {
    super(`fal.ai refused the key with HTTP ${status}`);
    this.name = "FalKeyRefusedError";
  }
}

/**
 * BYOK fal.ai GPT Image 2.5 Sunburst adapter.
 * Enforces Papa.'s 4:5 output targets: drafts 1024x1280 (low), finals 1536x1920 (high).
 */
export function createFalClient(fetchImpl: typeof fetch = fetch): FalClient {
  return {
    async renderFourByFive(apiKey, req) {
      const target = OUTPUT_TARGETS[req.stage];
      const quality = req.stage === "final" ? "high" : "low";
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120_000);
      try {
        const res = await fetchImpl("https://fal.run/openai/gpt-image-2.5/sunburst/edit", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Key ${apiKey}`,
          },
          body: JSON.stringify({
            prompt: req.prompt,
            image_urls: [req.productImage],
            image_size: { width: target.width, height: target.height },
            quality,
            num_images: 1,
          }),
          signal: controller.signal,
        });
        if (res.status === 401 || res.status === 403) throw new FalKeyRefusedError(res.status);
        if (!res.ok) {
          throw new Error(`fal.ai render failed with HTTP ${res.status}`);
        }
        const data = (await res.json()) as { images?: Array<{ url?: string }> };
        const imageUrl = data.images?.[0]?.url;
        if (!imageUrl || !imageUrl.startsWith("https://")) {
          throw new Error("fal.ai response did not contain a valid HTTPS image URL.");
        }
        return {
          imageUrl,
          width: target.width,
          height: target.height,
          stage: req.stage,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
