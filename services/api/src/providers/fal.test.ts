import { describe, expect, it } from "vitest";
import { createFalClient, FAL_IMAGE_ENDPOINT, FalContentRefusedError, FalKeyRefusedError } from "./fal.js";

describe("fal.ai Nano Banana 3 adapter", () => {
  it("asks for a 4:5 image at 2K with minimal thinking, the product photo as image 1, and reads the cost", async () => {
    const sent: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)), auth: String((init.headers as Record<string, string>).authorization) });
      return new Response(JSON.stringify({ images: [{ url: "https://cdn.example.test/a.png" }], usage: { cost: 0.0671 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await createFalClient(fake).renderFourByFive("fal_key", {
      prompt: "A bottle on stone.",
      systemPrompt: "House rule.",
      stage: "draft",
      productImage: "data:image/png;base64,AAAA",
    });
    expect(sent[0]?.url).toBe(FAL_IMAGE_ENDPOINT);
    expect(sent[0]?.auth).toBe("Key fal_key");
    expect(sent[0]?.body).toEqual({
      prompt: "A bottle on stone.",
      system_prompt: "House rule.",
      image_urls: ["data:image/png;base64,AAAA"],
      aspect_ratio: "4:5",
      resolution: "2K",
      thinking_level: "minimal",
      output_format: "png",
      num_images: 1,
    });
    expect(out).toEqual({ imageUrl: "https://cdn.example.test/a.png", width: 1817, height: 2272, stage: "draft", costUsd: 0.0671 });
  });

  it("reports the size fal gives, and the target size when fal gives none", async () => {
    const answer = (images: unknown) =>
      (async () => new Response(JSON.stringify({ images }), { status: 200 })) as unknown as typeof fetch;
    const req = { prompt: "p", systemPrompt: "s", stage: "draft" as const, productImage: "data:image/png;base64,AA" };
    const sized = await createFalClient(answer([{ url: "https://cdn.example.test/a.png", width: 1824, height: 2280 }])).renderFourByFive("k", req);
    expect([sized.width, sized.height]).toEqual([1824, 2280]);
    const unsized = await createFalClient(answer([{ url: "https://cdn.example.test/a.png", width: "big" }])).renderFourByFive("k", req);
    expect([unsized.width, unsized.height]).toEqual([1817, 2272]);
  });

  it("turns a refused key, a refused prompt and a missing image into errors", async () => {
    const refused = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    await expect(
      createFalClient(refused).renderFourByFive("bad", { prompt: "p", systemPrompt: "s", stage: "draft", productImage: "data:image/png;base64,AA" }),
    ).rejects.toBeInstanceOf(FalKeyRefusedError);
    // fal.ai's own 422 answer to a prompt its content check refused (a11-dev, 13-12-2026).
    const moderated = (async () =>
      new Response(JSON.stringify({ detail: [{ loc: ["body"], type: "content_policy_violation", categories: ["model_moderated"] }] }), {
        status: 422,
      })) as unknown as typeof fetch;
    await expect(
      createFalClient(moderated).renderFourByFive("k", { prompt: "p", systemPrompt: "s", stage: "draft", productImage: "data:image/png;base64,AA" }),
    ).rejects.toBeInstanceOf(FalContentRefusedError);
    const invalid = (async () => new Response(JSON.stringify({ detail: [{ type: "value_error" }] }), { status: 422 })) as unknown as typeof fetch;
    await expect(
      createFalClient(invalid).renderFourByFive("k", { prompt: "p", systemPrompt: "s", stage: "draft", productImage: "data:image/png;base64,AA" }),
    ).rejects.toThrow("fal.ai render failed with HTTP 422");
    const empty = (async () => new Response(JSON.stringify({ images: [] }), { status: 200 })) as unknown as typeof fetch;
    await expect(
      createFalClient(empty).renderFourByFive("k", { prompt: "p", systemPrompt: "s", stage: "draft", productImage: "data:image/png;base64,AA" }),
    ).rejects.toThrow("valid HTTPS image URL");
  });
});
