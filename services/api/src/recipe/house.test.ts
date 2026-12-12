import { LookSchema } from "@papa/domain";
import { describe, expect, it } from "vitest";
import { processRenderMessage, type RenderWorkerDeps } from "../render-worker.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type CreatedBatch, type RenderJobRecord } from "../store/repository.js";
import { buildDraftPrompt, buildFinalPrompt, LOOKS, RENDER_SUFFIX, RENDER_SUFFIX_WILD, sceneKey } from "./house.js";

const draft = (over: Partial<Parameters<typeof buildDraftPrompt>[0]> = {}) =>
  buildDraftPrompt({
    treatment: "headline",
    look: "warm_studio",
    productName: "Oat bar",
    scene: "The bar stands on a desk beside one open wrapper",
    copy: ["Lunch, sorted."],
    ...over,
  });

describe("house recipe prompts", () => {
  it("has one entry for every look", () => {
    expect(Object.keys(LOOKS).sort()).toEqual([...LookSchema.options].sort());
  });

  it("builds a HEADLINE draft from the recipe: product, scene, look, room for words, suffix", () => {
    const p = draft({ scene: "Lunch, sorted. The bar stands on a desk" });
    expect(p.startsWith("Premium studio product photograph for a static social ad. Image 1 is the exact product: Oat bar.")).toBe(true);
    expect(p).toContain("Scene: The bar stands on a desk. A seamless warm cream sweep");
    expect(p).not.toContain("Lunch, sorted.");
    expect(p).toContain("from 15% to 42% of the height");
    expect(p).toContain("sits below 45% of the height");
    expect(p).toContain("No other objects. No hands.");
    expect(p).toContain("clean cut faces, no crumbs anywhere");
    expect(p.endsWith(RENDER_SUFFIX)).toBe(true);
  });

  it("opens a native look as a phone photo", () => {
    const p = draft({ look: "phone_photo" });
    expect(p.startsWith("Real phone photo, honest and unposed")).toBe(true);
    expect(p).toContain("A real phone photo, honest and unposed:");
  });

  it("uses the default look when the batch has none", () => {
    expect(draft({ look: null })).toBe(draft({ look: "warm_studio" }));
  });

  it("builds a WILD draft with no words, free scale and the wild suffix", () => {
    const p = draft({ treatment: "wild", copy: [] });
    expect(p).toContain("for a static social ad with no words");
    expect(p).toContain("Concept: The bar stands on a desk beside one open wrapper.");
    expect(p).toContain("Scale and the extras are free");
    expect(p).toContain("No human faces.");
    expect(p).not.toContain("15% to 42%");
    expect(p.endsWith(RENDER_SUFFIX_WILD)).toBe(true);
    expect(p).not.toContain("keeps its real size");
  });

  it("builds a final that keeps the draft and improves only the finish", () => {
    const h = buildFinalPrompt({ treatment: "headline", look: "real_surface" });
    expect(h.startsWith("Recreate image 1 as a high-quality final ad.")).toBe(true);
    expect(h).toContain("the real grain of the surface");
    expect(h).toContain("No glare, streak or reflection across any letter.");
    expect(h).toContain("and the upper part of the picture");
    expect(h.endsWith(RENDER_SUFFIX)).toBe(true);
    const w = buildFinalPrompt({ treatment: "wild", look: null });
    expect(w).toContain("Do not make the product, the food or the extras more perfect than in image 1.");
    expect(w.endsWith(RENDER_SUFFIX_WILD)).toBe(true);
  });
});

describe("render worker with the house recipe", () => {
  it("keeps the draft scene and starts the final from it", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("user-a", "a@example.test", { name: "Tenant A", slug: "tenant-a" });
    const brand = await store.createBrand(org.id, "user-a", { name: "Oaty", slug: "oaty" });
    const product = (await store.createProduct(org.id, "user-a", { brandId: brand.id, name: "Oat bar", slug: "oat-bar", summary: "" }))!;
    const ref = (await store.createVisualReference(org.id, "user-a", {
      brandId: brand.id,
      productId: product.id,
      kind: "product_lock",
      label: "Bar",
      contentType: "image/png",
    }))!;
    await store.verifyVisualReference(org.id, "user-a", ref.id, { width: 1024, height: 1280, aspectRatio: "4:5", status: "verified" });
    await store.storeByokKey(org.id, "user-a", { provider: "fal", apiKey: "fal_key_1234567890" });
    const { batch, draft: draftCreative } = (await store.createBatch(org.id, "user-a", {
      brandId: brand.id,
      productId: product.id,
      treatment: "wild",
      title: "Giant bar",
      prompt: "A giant oat bar on a yellow seamless",
      look: "colour_block",
      verifiedFactIds: [],
    })) as CreatedBatch;

    const media = new Map<string, Uint8Array>([[ref.mediaKey, new Uint8Array([1])]]);
    const calls: Array<{ prompt: string; stage: string; image: string }> = [];
    const deps: RenderWorkerDeps = {
      store,
      falClient: {
        async renderFourByFive(_key, req) {
          calls.push({ prompt: req.prompt, stage: req.stage, image: req.productImage });
          return { imageUrl: "https://cdn.example.test/r.png", width: 1024, height: 1280, stage: req.stage };
        },
      },
      async fetchImageBytes() {
        return { bytes: new Uint8Array([calls.length + 1]), contentType: "image/png" };
      },
      async uploadMedia(key, body) {
        media.set(key, body);
      },
      async readMedia(key) {
        const bytes = media.get(key);
        if (!bytes) throw new Error("missing");
        return { bytes, contentType: "image/png" };
      },
      async invokePixels(payload) {
        // The label lock writes its picture: here, the scene unchanged.
        if (payload.action === "label_lock_s3") media.set(String(payload.output_key), media.get(String(payload.key))!);
        return { ok: true, placeable: true, passes_product_lock: true };
      },
    };

    const job1 = (await store.queueRenderJob(org.id, "user-a", draftCreative.id)) as RenderJobRecord;
    await processRenderMessage(deps, { orgId: org.id, jobId: job1.id, creativeId: draftCreative.id });
    expect(calls[0]?.prompt).toContain("One bold flat colour backdrop");
    // Image 1 of the draft is the product photo; the scene with the real label is kept as the scene.
    expect(calls[0]?.image).toBe(`data:image/png;base64,${Buffer.from([1]).toString("base64")}`);
    expect(media.get(sceneKey(draftCreative.id))).toEqual(new Uint8Array([2]));

    const rendered = (await store.listCreatives(org.id, batch.id))[0]!;
    await store.setCreativeApproval(org.id, "user-a", draftCreative.id, { approvalState: "approved", reviewedMediaKey: rendered.mediaKey! });
    const promoted = await store.promoteToFinal(org.id, "user-a", draftCreative.id);
    if (!promoted.ok) throw new Error(promoted.reason);
    const job2 = (await store.queueRenderJob(org.id, "user-a", promoted.finalCreative.id)) as RenderJobRecord;
    await processRenderMessage(deps, { orgId: org.id, jobId: job2.id, creativeId: promoted.finalCreative.id });

    // Image 1 of the final is the approved draft's scene, with the final prompt.
    expect(calls[1]?.stage).toBe("final");
    expect(calls[1]?.image).toBe(`data:image/png;base64,${Buffer.from([2]).toString("base64")}`);
    expect(calls[1]?.prompt).toBe(buildFinalPrompt({ treatment: "wild", look: "colour_block" }));
    // A final does not replace the draft's scene.
    expect(media.get(sceneKey(draftCreative.id))).toEqual(new Uint8Array([2]));
  });
});

describe("client review link", () => {
  it("never shows a client a draft the team rejected", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("user-a", "a@example.test", { name: "Tenant A", slug: "tenant-a" });
    const brand = await store.createBrand(org.id, "user-a", { name: "Oaty", slug: "oaty" });
    const product = (await store.createProduct(org.id, "user-a", { brandId: brand.id, name: "Oat bar", slug: "oat-bar", summary: "" }))!;
    const { batch } = (await store.createBatch(org.id, "user-a", {
      brandId: brand.id,
      productId: product.id,
      treatment: "wild",
      title: "Giant bar",
      prompt: "A giant oat bar",
      look: "colour_block",
      verifiedFactIds: [],
      draftCount: 2,
    })) as CreatedBatch;
    const [kept, turnedDown] = await store.listCreatives(org.id, batch.id);
    const rejected = await store.setCreativeApproval(org.id, "user-a", turnedDown!.id, { approvalState: "rejected", note: "Looks AI-made." });
    expect(rejected).toBeTruthy();
    const link = (await store.createShareLink(org.id, "user-a", { batchId: batch.id, label: "Client", canApprove: true, expiresInHours: 72 }))!;
    const view = (await store.getPublicShareView(link.rawToken))!;
    expect(view.creatives.map((c) => c.id)).toEqual([kept!.id]);
  });
});
