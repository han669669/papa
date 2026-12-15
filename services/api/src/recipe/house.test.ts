import { LookSchema, SetApprovalInputSchema } from "@papa/domain";
import { describe, expect, it } from "vitest";
import { processRenderMessage, type RenderWorkerDeps } from "../render-worker.js";
import { queueRender, type ProductionDeps } from "../services/production.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type CreatedBatch, type RenderJobRecord } from "../store/repository.js";
import { buildDraftPrompt, labelLines, LOOKS, RENDER_SUFFIX, RENDER_SUFFIX_WILD, RENDER_SYSTEM_PROMPT } from "./house.js";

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
  it("quotes each label line in reading order, as data, so the model copies the print", () => {
    expect(RENDER_SYSTEM_PROMPT).toContain("copy its shape, proportions, materials, colours and every printed word exactly");
    expect(RENDER_SYSTEM_PROMPT).toContain("Add no other text, letters or numbers anywhere");
    const p = draft({ scene: "The bar on a desk", labelText: 'Oaty\n  Oat bar "crunchy"  \n\n120  g e' });
    expect(p).toContain(`The front label reads, line by line in reading order: "Oaty", "Oat bar \\"crunchy\\"", "120  g e".`);
    expect(p).toContain("never add, drop, move or respell a word.");
    expect(labelLines("a\n".repeat(40)).length).toBe(30);
    expect(labelLines("x".repeat(200))[0]!.length).toBe(200);
    expect(labelLines(null)).toEqual([]);
  });

  it("has one entry for every look", () => {
    expect(Object.keys(LOOKS).sort()).toEqual([...LookSchema.options].sort());
  });

  it("builds a HEADLINE draft from the recipe: product, scene, look, room for words, suffix", () => {
    const p = draft({ scene: "Lunch, sorted. The bar stands on a desk" });
    expect(p.startsWith("Image 1 is the product photo: Oat bar.")).toBe(true);
    expect(p).toContain("Do not copy image 1's background or its light.");
    expect(p).not.toContain("The front label reads");
    expect(p).toContain("Scene: The bar stands on a desk.");
    expect(p).not.toContain("Lunch, sorted.");
    expect(p).toContain("down to 42% of the height, as plain, even, empty backdrop");
    expect(p).toContain("sits below 45% of the height");
    expect(p).toContain("Show only the objects described. No hands.");
    expect(p).toContain("free of loose crumbs");
    expect(p.endsWith(RENDER_SUFFIX)).toBe(true);
  });

  it.each([
    ["warm_studio", "85mm", "scrim"],
    ["colour_block", "90mm", "hard key"],
    ["real_surface", "50mm", "Raking daylight"],
    ["phone_photo", "26mm equivalent", "deep focus"],
    ["top_down", "60mm", "sensor parallel"],
  ] as const)("keeps the %s camera and lighting in both treatments without leaking approved copy", (look, lens, cue) => {
    for (const treatment of ["headline", "wild"] as const) {
      const p = draft({ treatment, look, labelText: "GO\n120 g", scene: "GO GOLDEN hour. Cafe\u0301 time.", copy: ["GO", "Café time."] });
      expect(p).toContain('reading order: "GO", "120 g"');
      expect(p).toContain("GOLDEN hour.");
      expect(p).not.toMatch(/GO GOLDEN|Café time|premium studio|glossy AI|cinematic|glamorization/i);
      expect(p).toContain("No drip, spill or stain on the product or a prop.");
      expect(p).toContain("Do not paint a button, a call to action, a URL, a price or invented text");
      for (const detail of [lens, cue, "f/", "Focus sharply across the front label", "scene's own light", "contact shadow", "4:5 portrait"]) {
        expect(p).toContain(detail);
      }
      expect(p.includes("keeps its real size")).toBe(treatment === "headline");
      expect(p.includes("Scale is free")).toBe(treatment === "wild");
    }
  });

  it("uses the default look when the batch has none", () => {
    expect(draft({ look: null })).toBe(draft({ look: "warm_studio" }));
  });

  it("builds a WILD draft with no words, free scale and the wild suffix", () => {
    const p = draft({ treatment: "wild", copy: [] });
    expect(p).toContain("No words, letters or numbers anywhere in the picture except the product's own print");
    expect(p).toContain("Concept: The bar stands on a desk beside one open wrapper.");
    expect(p).toContain("Scale is free");
    expect(p).toContain("No human faces or hands.");
    expect(p).not.toContain("down to 42% of the height");
    expect(p).toContain("top fifth of the picture plain, empty backdrop");
    expect(p.endsWith(RENDER_SUFFIX_WILD)).toBe(true);
    expect(p).not.toContain("keeps its real size");
  });
});

describe("render prompts and Nano Banana 3's content check", () => {
  // fal.ai answered HTTP 422 content_policy_violation to every a11-dev render while the prompt asked for room for
  // "a logo added later" or "words added later" beside the system prompt's "copy every printed word exactly" (13-12-2026).
  it("never tells the model that words, a logo or a watermark come later", () => {
    for (const look of LookSchema.options) {
      for (const text of [draft({ look }), draft({ look, treatment: "wild", copy: [] }), RENDER_SYSTEM_PROMPT]) {
        // "logos" in the system prompt's ban was refused too (13-12-2026); neither it nor any hint that a logo or words come afterwards may return.
        expect(text).not.toMatch(/\blater\b|afterwards|added after|watermark|for (a|the) logo|for (the )?words|logo (is|goes|comes|will)/i);
      }
    }
    expect(RENDER_SYSTEM_PROMPT).not.toMatch(/\blogos?\b/i);
  });
});

describe("render worker with the house recipe", () => {
  it("renders the draft from the product photo and makes the final from the draft's own image, with no new render", async () => {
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
    const calls: Array<{ prompt: string; stage: string; image: string; system?: string }> = [];
    const deps: RenderWorkerDeps = {
      store,
      falClient: {
        async renderFourByFive(_key, req) {
          calls.push({ prompt: req.prompt, stage: req.stage, image: req.productImage, system: req.systemPrompt });
          return { imageUrl: "https://cdn.example.test/r.png", width: 1817, height: 2272, stage: req.stage };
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
        // The pixel steps write their output: here, the input unchanged.
        if (payload.output_key) media.set(String(payload.output_key), media.get(String(payload.key))!);
        return { ok: true, placeable: true, passes_product_lock: true };
      },
    };

    await store.updateProduct(org.id, "user-a", product.id, { labelText: "Oaty\nOat bar" });
    const job1 = (await store.queueRenderJob(org.id, "user-a", draftCreative.id)) as RenderJobRecord;
    await processRenderMessage(deps, { orgId: org.id, jobId: job1.id, creativeId: draftCreative.id });
    expect(calls[0]?.prompt).toContain(LOOKS.colour_block);
    expect(calls[0]?.prompt).toContain('The front label reads, line by line in reading order: "Oaty", "Oat bar".');
    // Image 1 of the draft is the product photo, and the house rule goes as the system instruction.
    expect(calls[0]?.image).toBe(`data:image/png;base64,${Buffer.from([1]).toString("base64")}`);
    expect(calls[0]?.system).toBe(RENDER_SYSTEM_PROMPT);
    const rendered = (await store.listCreatives(org.id, batch.id))[0]!;
    await store.setCreativeApproval(org.id, "user-a", draftCreative.id, { approvalState: "approved", reviewedMediaKey: rendered.mediaKey! });
    const promoted = await store.promoteToFinal(org.id, "user-a", draftCreative.id);
    if (!promoted.ok) throw new Error(promoted.reason);
    // A final needs no fal key and no product photo: it is a copy. Only a new render asks for them.
    const bare = Object.assign(Object.create(store) as MemoryPapaStore, {
      getDecryptedByokKey: async () => null,
      getProductLockReference: async () => null,
    });
    const deps0 = { store: bare } as unknown as ProductionDeps;
    expect((await queueRender(deps0, org.id, "user-a", draftCreative.id)).ok).toBe(false);
    const queued = await queueRender(deps0, org.id, "user-a", promoted.finalCreative.id);
    if (!queued.ok) throw new Error(queued.error);
    const job2 = queued.job;
    await processRenderMessage(deps, { orgId: org.id, jobId: job2.id, creativeId: promoted.finalCreative.id });

    // The picked draft is the final: no second render, and the final keeps the draft's exact image.
    expect(calls).toHaveLength(1);
    const final = (await store.listCreatives(org.id, batch.id)).find((c) => c.id === promoted.finalCreative.id)!;
    expect(final.mediaKey).toBeTruthy();
    expect(final.mediaKey).not.toBe(rendered.mediaKey);
    expect(media.get(final.mediaKey!)).toEqual(media.get(rendered.mediaKey!));
    expect(final.qaDefects).toEqual(rendered.qaDefects);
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

  it("never shows a client a draft that failed a check", async () => {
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
    const [good, wrongLabel] = await store.listCreatives(org.id, batch.id);
    const held = (store as unknown as { creativesList: { id: string; mediaKey: string | null; qaStatus: string }[] }).creativesList;
    for (const c of held) c.mediaKey = `media/${c.id}.png`;
    held.find((c) => c.id === good!.id)!.qaStatus = "pass";
    // A wrong label word is a critical defect, so the check fails.
    held.find((c) => c.id === wrongLabel!.id)!.qaStatus = "fail";
    const link = (await store.createShareLink(org.id, "user-a", { batchId: batch.id, label: "Client", canApprove: true, expiresInHours: 72 }))!;
    const view = (await store.getPublicShareView(link.rawToken))!;
    expect(view.creatives.map((c) => c.id)).toEqual([good!.id]);
  });

  it("refuses a client's decision on a draft the team rejected", async () => {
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
      draftCount: 1,
    })) as CreatedBatch;
    const [draft] = await store.listCreatives(org.id, batch.id);
    // The draft has a checked image, so only the rejection can stop the client's decision.
    const held = (store as unknown as { creativesList: { id: string; mediaKey: string | null; qaStatus: string }[] }).creativesList.find((c) => c.id === draft!.id)!;
    held.mediaKey = "media/draft.png";
    held.qaStatus = "pass";
    await store.setCreativeApproval(org.id, "user-a", draft!.id, { approvalState: "rejected", note: "Looks AI-made.", reviewedMediaKey: "media/draft.png" });
    const link = (await store.createShareLink(org.id, "user-a", { batchId: batch.id, label: "Client", canApprove: true, expiresInHours: 72 }))!;
    const answer = await store.setCreativeApprovalByShare(link.rawToken, draft!.id, { approvalState: "approved", reviewedMediaKey: "media/draft.png" });
    expect(answer).toBeNull();
    expect((await store.listCreatives(org.id, batch.id))[0]!.approvalState).toBe("rejected");
  });
});

describe("reject a draft", () => {
  async function oneDraft() {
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
      draftCount: 1,
    })) as CreatedBatch;
    const [draft] = await store.listCreatives(org.id, batch.id);
    const held = (store as unknown as { creativesList: { id: string; mediaKey: string | null; qaStatus: string }[] }).creativesList.find((c) => c.id === draft!.id)!;
    held.mediaKey = "media/draft.png";
    held.qaStatus = "pass";
    return { store, org, batch, id: draft!.id };
  }

  it("keeps the reasons once each, logs who rejected with the chips and not the note, and a move back clears them", async () => {
    const { store, org, id } = await oneDraft();
    const no = await store.setCreativeApproval(org.id, "user-a", id, {
      approvalState: "rejected",
      note: "The cap is wrong.",
      reviewedMediaKey: "media/draft.png",
      rejectKinds: ["label", "ai_look", "label"],
    });
    expect(no).toMatchObject({ approvalState: "rejected", approvalNote: "The cap is wrong.", rejectKinds: ["label", "ai_look"] });
    const [event] = await store.listAuditEvents(org.id, 1);
    expect(event).toMatchObject({ action: "creative.rejected", targetId: id, outcome: "rejected", metadata: { actorSub: "user-a", kinds: ["label", "ai_look"] } });
    expect(JSON.stringify(event!.metadata)).not.toContain("cap");
    // Reasons added afterwards are their own entry: one rejection is logged once.
    await store.setCreativeApproval(org.id, "user-a", id, { approvalState: "rejected", reviewedMediaKey: "media/draft.png", rejectKinds: ["weak_idea"] });
    const events = await store.listAuditEvents(org.id, 2);
    expect(events.map((e) => e.action)).toEqual(["creative.reject_reasons", "creative.rejected"]);
    const back = await store.setCreativeApproval(org.id, "user-a", id, { approvalState: "pending", reviewedMediaKey: "media/draft.png" });
    expect(back).toMatchObject({ approvalState: "pending", approvalNote: null, rejectKinds: [] });
  });

  it("refuses a rejection or a move back on an image the person did not see", async () => {
    const { store, org, id } = await oneDraft();
    expect(await store.setCreativeApproval(org.id, "user-a", id, { approvalState: "rejected" })).toBe("stale");
    expect(await store.setCreativeApproval(org.id, "user-a", id, { approvalState: "rejected", reviewedMediaKey: "media/old.png" })).toBe("stale");
    expect(await store.setCreativeApproval(org.id, "user-a", id, { approvalState: "pending" })).toBe("stale");
  });

  it("never rejects a draft that has a final, or the final itself", async () => {
    const { store, org, id } = await oneDraft();
    await store.setCreativeApproval(org.id, "user-a", id, { approvalState: "approved", reviewedMediaKey: "media/draft.png" });
    const made = await store.promoteToFinal(org.id, "user-a", id);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    expect(await store.setCreativeApproval(org.id, "user-a", id, { approvalState: "rejected", reviewedMediaKey: "media/draft.png" })).toBe("has_final");
    expect(await store.setCreativeApproval(org.id, "user-a", made.finalCreative.id, { approvalState: "rejected" })).toBe("is_final");
  });

  it("takes reason chips only with a rejection", () => {
    expect(SetApprovalInputSchema.safeParse({ approvalState: "approved", rejectKinds: ["label"] }).success).toBe(false);
    expect(SetApprovalInputSchema.safeParse({ approvalState: "rejected", rejectKinds: ["label", "other"] }).success).toBe(true);
    expect(SetApprovalInputSchema.safeParse({ approvalState: "rejected", rejectKinds: ["bad"] }).success).toBe(false);
  });
});
