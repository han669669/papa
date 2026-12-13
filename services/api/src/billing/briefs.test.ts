import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { RULES_VERSION } from "../mcp/house-rules.js";
import { handleMcpMessage } from "../mcp/server.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import type { ProductionDeps } from "../services/production.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import { BRIEFS_AT_A_TIME, PLAN_LIMITS, briefLimitMessage } from "./limits.js";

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
/** One brief short of the guard: with this many being made, the next brief is let through and the one after is not. */
const ALMOST = BRIEFS_AT_A_TIME - 1;

/**
 * A workspace with a fal.ai key, one brand, one product with a verified photo, and four briefs of two drafts each.
 * `busy` more briefs each have one image being made from the start; `free(n)` ends the images of n of them.
 */
async function setup(first: OrgBillingInput | null, busy = 0) {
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
  const others: string[] = [];
  for (let i = 0; i < busy; i += 1) {
    const made = await call("POST", "/batches", { brandId: brand.id, productId: product.id, treatment: "wild", title: `Busy ${i}`, prompt: "A cold can on a beach towel at noon." });
    const { batch } = (await made.json()) as { batch: { id: string } };
    others.push((await store.listCreatives(org.id, batch.id))[0]!.id);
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
  for (const id of others) expect((await render(id)).status).toBe(202);
  const free = async (n: number) => {
    for (const id of others.splice(0, n)) await stop(id);
  };
  const mcp = (name: string, args: Record<string, unknown>) =>
    handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { orgId: org.id, actorSub: "owner", actorRole: "owner", grantId: "grant-1", scopeMode: "owner_equivalent", store, production: { store } as unknown as ProductionDeps });
  const room = async () => ((await (await call("GET", "/billing")).json()) as { briefs: unknown }).briefs;
  return { store, org, call, setPlan, briefs, render, stop, free, mcp, room, queued, jobOf };
}

describe("the fair-use guard on briefs whose images are being made at one moment", () => {
  it("is one number, well above normal work, and no plan has its own", () => {
    expect(BRIEFS_AT_A_TIME).toBe(25);
    // More than twice the brands of the largest plan, each with a brief being made.
    expect(BRIEFS_AT_A_TIME).toBeGreaterThanOrEqual(2 * PLAN_LIMITS.agency.brands);
    for (const limits of Object.values(PLAN_LIMITS)) expect(Object.keys(limits)).toEqual(["brands"]);
  });

  it("says what happened, that nothing was charged and when to try again, with no word of a plan", () => {
    const words = briefLimitMessage(BRIEFS_AT_A_TIME);
    expect(words).toContain("25 briefs");
    expect(words).toMatch(/not started/);
    expect(words).toMatch(/charged nothing/);
    expect(words).toMatch(/Try again in a few minutes/);
    expect(words).not.toMatch(/plan|Owner|Settings/i);
  });

  it.each([
    ["Solo", plan("solo")],
    ["Agency", plan("agency")],
    ["a trial", plan("solo", "trialing")],
    ["no plan", null],
  ] as const)("never meets normal work on %s: every brief of a busy day is let through", async (_name, billing) => {
    const t = await setup(billing, 8);
    for (const brief of t.briefs) for (const draft of brief) expect((await t.render(draft)).status).toBe(202);
    expect(await t.room()).toEqual({ making: 12, limit: BRIEFS_AT_A_TIME });
  });

  it("refuses an image of one brief more, writes nothing, and lets it through when a brief is ready", async () => {
    const t = await setup(plan("solo"), ALMOST);
    expect(await t.room()).toEqual({ making: ALMOST, limit: BRIEFS_AT_A_TIME });
    expect((await t.render(t.briefs[0]![0]!)).status).toBe(202);
    // The same brief takes no new room.
    expect((await t.render(t.briefs[0]![1]!)).status).toBe(202);
    expect(await t.room()).toEqual({ making: BRIEFS_AT_A_TIME, limit: BRIEFS_AT_A_TIME });
    const jobs = await t.queued();
    const over = await t.render(t.briefs[1]![0]!);
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual({ error: "brief_limit", message: briefLimitMessage(BRIEFS_AT_A_TIME) });
    expect(JSON.stringify(await t.mcp("creative_render", { creativeId: t.briefs[1]![0]!, rulesVersion: RULES_VERSION }))).toContain(briefLimitMessage(BRIEFS_AT_A_TIME));
    expect(await t.queued()).toBe(jobs);
    expect((await t.store.listCreatives(t.org.id)).find((c) => c.id === t.briefs[1]![0])!.productionState).not.toBe("queued");
    // One image of the first brief is done with; the other is still being made.
    await t.stop(t.briefs[0]![0]!);
    expect((await t.render(t.briefs[1]![0]!)).status).toBe(409);
    await t.stop(t.briefs[0]![1]!);
    expect((await t.render(t.briefs[1]![0]!)).status).toBe(202);
  });

  it("refuses a round in one brief more and leaves the round unused; the ad's own refusal is told first", async () => {
    const t = await setup(plan("solo"), ALMOST);
    const [first, second] = [t.briefs[0]![0]!, t.briefs[1]![0]!];
    const round = (creativeId: string) => t.call("POST", `/creatives/${creativeId}/refine`, { scene: "The same can on a wooden pier at dusk.", changeRequestIds: [] });
    expect((await t.render(first)).status).toBe(202);
    // No image yet: that is told, not the guard.
    const early = await round(second);
    expect([early.status, ((await early.json()) as { error: string }).error]).toEqual([409, "no_image"]);
    // The second brief gets its image while there is room.
    await t.stop(first);
    expect((await t.render(second)).status).toBe(202);
    await t.store.completeRenderJob(t.org.id, t.jobOf.get(second)!, second, "media/second.png", [], "pass");
    expect((await t.render(first)).status).toBe(202);
    const over = await round(second);
    expect(over.status).toBe(409);
    expect(await over.json()).toEqual({ error: "brief_limit", message: briefLimitMessage(BRIEFS_AT_A_TIME) });
    const kept = (await t.store.listCreatives(t.org.id)).find((c) => c.id === second)!;
    expect([kept.refinementRound, kept.productionState === "queued", kept.mediaKey]).toEqual([0, false, "media/second.png"]);
    await t.stop(first);
    expect((await round(second)).status).toBe(202);
  });

  it("is the same on every plan: a bigger plan gives no more room, a smaller one no less", async () => {
    const t = await setup(plan("solo"), ALMOST);
    expect((await t.render(t.briefs[0]![0]!)).status).toBe(202);
    expect((await t.render(t.briefs[1]![0]!)).status).toBe(409);
    await t.setPlan(plan("agency"));
    expect((await t.render(t.briefs[1]![0]!)).status).toBe(409);
    // Work that is being made goes on after the plan ends; only the count decides.
    await t.setPlan(plan("agency", "canceled"));
    expect(await t.room()).toEqual({ making: BRIEFS_AT_A_TIME, limit: BRIEFS_AT_A_TIME });
    await t.free(1);
    expect(await t.room()).toEqual({ making: ALMOST, limit: BRIEFS_AT_A_TIME });
  });

  it("lets one of two images asked for at the same moment in two briefs through when there is room for one", async () => {
    const t = await setup(plan("solo"), ALMOST);
    const both = await Promise.all([t.render(t.briefs[0]![0]!), t.render(t.briefs[1]![0]!)]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(await t.room()).toEqual({ making: BRIEFS_AT_A_TIME, limit: BRIEFS_AT_A_TIME });
  });
});
