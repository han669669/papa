import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { RULES_VERSION } from "../mcp/house-rules.js";
import { handleMcpMessage } from "../mcp/server.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import type { ProductionDeps } from "../services/production.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import { PLAN_LIMITS, briefLimitMessage, briefLimitOf } from "./limits.js";

const plan = (name: OrgBillingInput["plan"], status: OrgBillingInput["status"] = "active"): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: "sub_1",
  plan: name,
  status,
  extraBrands: 0,
  trialEnd: null,
  currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
  cancelAtPeriodEnd: false,
});

let events = 0;
/** A workspace with a fal.ai key, one brand, one product with a verified photo, and four briefs of two drafts each. */
async function setup(first: OrgBillingInput | null) {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const app = createApp({
    stage: "dev",
    region: "ap-southeast-2",
    store,
    verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
    webClientId: "web",
  });
  const call = (method: string, path: string, body?: unknown) =>
    app.request(`https://api.example.test/v1/orgs/${org.id}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: "Bearer owner" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const setPlan = (billing: OrgBillingInput) => store.updateOrgBilling(org.id, { id: `evt_${(events += 1)}`, type: "test" }, async () => billing);
  if (first) await setPlan(first);
  const brand = await store.createBrand(org.id, "owner", { name: "Fizz", slug: "fizz" });
  const { product } = (await (await call("POST", "/products", { brandId: brand.id, name: "Cola", slug: "cola", summary: "A drink." })).json()) as { product: { id: string } };
  await call("PUT", "/byok/fal", { apiKey: "fal_live_secret_12345678" });
  const photo = (await store.createVisualReference(org.id, "owner", { brandId: brand.id, productId: product.id, kind: "product_lock", label: "Pack", contentType: "image/png" }))!;
  await store.verifyVisualReference(org.id, "owner", photo.id, { width: 1024, height: 1280, aspectRatio: "4:5", status: "verified" });
  const briefs: string[][] = [];
  for (const title of ["One", "Two", "Three", "Four"]) {
    const made = await call("POST", "/batches", { brandId: brand.id, productId: product.id, treatment: "wild", title: `Brief ${title}`, prompt: "A cold can on a beach towel at noon." });
    expect(made.status).toBe(201);
    const { batch } = (await made.json()) as { batch: { id: string } };
    briefs.push((await store.listCreatives(org.id, batch.id)).map((c) => c.id));
  }
  const jobOf = new Map<string, string>();
  const render = async (creativeId: string) => {
    const res = await call("POST", `/creatives/${creativeId}/render`);
    if (res.status === 202) jobOf.set(creativeId, ((await res.clone().json()) as { job: { id: string } }).job.id);
    return res;
  };
  const queued = async () => (await store.listAuditEvents(org.id)).filter((e) => e.action === "creative.render_queued").length;
  /** The image of this ad failed: its brief is no longer being made, unless another of its ads is. */
  const stop = async (creativeId: string) => {
    await store.failRenderJob(org.id, jobOf.get(creativeId)!, creativeId, "test");
  };
  const mcp = (name: string, args: Record<string, unknown>) =>
    handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { orgId: org.id, actorSub: "owner", actorRole: "owner", grantId: "grant-1", scopeMode: "owner_equivalent", store, production: { store } as unknown as ProductionDeps });
  const room = async () => ((await (await call("GET", "/billing")).json()) as { briefs: unknown }).briefs;
  return { store, org, call, setPlan, briefs, render, stop, mcp, room, queued, jobOf };
}

describe("the briefs a plan makes at a time", () => {
  it("are 1, 3 and 8, and the free plan from Papa. has the number of its tier", () => {
    expect(PLAN_LIMITS.solo.briefs).toBe(1);
    expect(briefLimitOf(plan("solo"), null)).toBe(1);
    expect(briefLimitOf(plan("team", "trialing"), null)).toBe(3);
    expect(briefLimitOf(plan("agency", "past_due"), null)).toBe(8);
    expect(briefLimitOf(plan("solo"), { plan: "agency", brandLimit: 2 })).toBe(8);
    expect(briefLimitOf(plan("agency", "canceled"), null)).toBeNull();
    expect(briefLimitOf(null, null)).toBeNull();
  });

  it("refuse an image of one brief more, write nothing, and let it through when a brief is ready", async () => {
    const t = await setup(plan("solo"));
    expect(await t.room()).toEqual({ making: 0, limit: 1 });
    expect((await t.render(t.briefs[0]![0]!)).status).toBe(202);
    // The same brief takes no new room.
    expect((await t.render(t.briefs[0]![1]!)).status).toBe(202);
    expect(await t.room()).toEqual({ making: 1, limit: 1 });
    const jobs = await t.queued();
    const over = await t.render(t.briefs[1]![0]!);
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual({ error: "brief_limit", message: briefLimitMessage(1) });
    expect(JSON.stringify(await t.mcp("creative_render", { creativeId: t.briefs[1]![0]!, rulesVersion: RULES_VERSION }))).toContain(briefLimitMessage(1));
    expect(await t.queued()).toBe(jobs);
    expect((await t.store.listCreatives(t.org.id)).find((c) => c.id === t.briefs[1]![0])!.productionState).not.toBe("queued");
    // One image of the first brief is done with; the other is still being made.
    await t.stop(t.briefs[0]![0]!);
    expect((await t.render(t.briefs[1]![0]!)).status).toBe(409);
    await t.stop(t.briefs[0]![1]!);
    expect((await t.render(t.briefs[1]![0]!)).status).toBe(202);
  });

  it("refuse a round in one brief more and leave the round unused; the ad's own refusal is told first", async () => {
    const t = await setup(plan("solo"));
    const [first, second] = [t.briefs[0]![0]!, t.briefs[1]![0]!];
    const round = (creativeId: string) => t.call("POST", `/creatives/${creativeId}/refine`, { scene: "The same can on a wooden pier at dusk.", changeRequestIds: [] });
    expect((await t.render(first)).status).toBe(202);
    // No image yet: that is told, not the plan's number.
    const early = await round(second);
    expect([early.status, ((await early.json()) as { error: string }).error]).toEqual([409, "no_image"]);
    // The second brief gets its image while nothing else is being made.
    await t.stop(first);
    expect((await t.render(second)).status).toBe(202);
    await t.store.completeRenderJob(t.org.id, t.jobOf.get(second)!, second, "media/second.png", [], "pass");
    expect((await t.render(first)).status).toBe(202);
    const over = await round(second);
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual({ error: "brief_limit", message: briefLimitMessage(1) });
    const kept = (await t.store.listCreatives(t.org.id)).find((c) => c.id === second)!;
    expect([kept.refinementRound, kept.productionState === "queued", kept.mediaKey]).toEqual([0, false, "media/second.png"]);
    await t.stop(first);
    expect((await round(second)).status).toBe(202);
  });

  it("count for the plan in force: more with a bigger plan", async () => {
    const t = await setup(plan("team"));
    for (const brief of t.briefs.slice(0, 3)) expect((await t.render(brief[0]!)).status).toBe(202);
    expect(await t.room()).toEqual({ making: 3, limit: 3 });
    expect((await t.render(t.briefs[3]![0]!)).status).toBe(409);
    await t.setPlan(plan("agency"));
    expect((await t.render(t.briefs[3]![0]!)).status).toBe(202);
  });

  it("let one of two images asked for at the same moment in two briefs through", async () => {
    const t = await setup(plan("solo"));
    const both = await Promise.all([t.render(t.briefs[0]![0]!), t.render(t.briefs[1]![0]!)]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(await t.room()).toEqual({ making: 1, limit: 1 });
  });

  it("are not counted where no plan sets a number", async () => {
    const t = await setup(null);
    for (const brief of t.briefs) expect((await t.render(brief[0]!)).status).toBe(202);
    expect(await t.room()).toEqual({ making: 4, limit: null });
  });
});
