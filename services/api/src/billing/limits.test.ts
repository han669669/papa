import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import { BrandLimitError, brandLimitMessage, brandLimitOf, PLAN_LIMITS } from "./limits.js";

const plan = (name: OrgBillingInput["plan"], status = "active", extraBrands = 0): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: "sub_1",
  plan: name,
  status,
  extraBrands,
  trialEnd: null,
  currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
  cancelAtPeriodEnd: false,
});

let events = 0;
async function setup() {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const app = createApp({
    stage: "dev",
    region: "ap-southeast-2",
    store,
    verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
    webClientId: "web",
  });
  const call = (method: string, path: string, body: unknown = {}) =>
    app.request(`https://api.example.test/v1/orgs/${org.id}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: "Bearer owner" },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
  const setPlan = (billing: OrgBillingInput) => store.updateOrgBilling(org.id, { id: `evt_${(events += 1)}`, type: "test" }, async () => billing);
  const add = (slug: string) => call("POST", "/brands", { name: slug, slug });
  return { store, org, call, setPlan, add };
}

describe("the number of brands a plan allows", () => {
  it("is 1, 3 and 10, plus each extra brand bought", () => {
    expect(PLAN_LIMITS).toEqual({ solo: { brands: 1, briefs: 1 }, team: { brands: 3, briefs: 3 }, agency: { brands: 10, briefs: 8 } });
    expect(brandLimitOf(plan("solo"), null)).toBe(1);
    expect(brandLimitOf(plan("team", "trialing", 2), null)).toBe(5);
    expect(brandLimitOf(plan("agency", "past_due"), null)).toBe(10);
    expect(brandLimitOf(plan("solo", "active", -3), null)).toBe(1);
  });

  it("reads the free plan from Papa. before Stripe's plan", () => {
    expect(brandLimitOf(plan("solo"), { plan: "agency", brandLimit: null })).toBe(10);
    expect(brandLimitOf(plan("agency", "active", 5), { plan: "team", brandLimit: 40 })).toBe(40);
    expect(brandLimitOf(null, { plan: "solo", brandLimit: null })).toBe(1);
  });

  it("sets no number where no plan is in force", () => {
    expect(brandLimitOf(null, null)).toBeNull();
    for (const status of ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused"]) {
      expect(brandLimitOf(plan("agency", status, 9), null)).toBeNull();
    }
  });
});

describe("a brand more than the plan allows", () => {
  it("is refused in the web app with the plan's number, and nothing is written", async () => {
    const t = await setup();
    await t.setPlan(plan("solo"));
    expect((await t.add("one")).status).toBe(201);
    const res = await t.add("two");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "brand_limit", limit: 1, message: brandLimitMessage(1) });
    expect((await t.store.listBrands(t.org.id)).map((b) => b.slug)).toEqual(["one"]);
    expect((await t.store.listAuditEvents(t.org.id)).filter((e) => e.action === "brand.create")).toHaveLength(1);
  });

  it("is let in once an extra brand is bought, and refused again past it", async () => {
    const t = await setup();
    await t.setPlan(plan("solo"));
    await t.add("one");
    await t.setPlan(plan("solo", "active", 1));
    expect((await t.add("two")).status).toBe(201);
    expect((await t.add("three")).status).toBe(409);
  });

  it("lets one of two brands added at the same moment through", async () => {
    const t = await setup();
    await t.setPlan(plan("solo"));
    const both = await Promise.all([t.add("one"), t.add("two")]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("waits for a message from Stripe that is being handled", async () => {
    const t = await setup();
    await t.setPlan(plan("team"));
    await t.add("one");
    let ended!: () => void;
    const wait = new Promise<void>((resolve) => (ended = resolve));
    const message = t.store.updateOrgBilling(t.org.id, { id: "evt_down", type: "test" }, async () => (await wait, plan("solo")));
    const made = t.store.createBrand(t.org.id, "owner", { name: "two", slug: "two" });
    ended();
    await message;
    await expect(made).rejects.toBeInstanceOf(BrandLimitError);
  });

  it("counts for the free plan's own number", async () => {
    const t = await setup();
    await t.setPlan(plan("agency"));
    t.store.setHousePlanByHand(t.org.id, { plan: "agency", brandLimit: 2 });
    await t.add("one");
    await t.add("two");
    expect((await t.add("three")).status).toBe(409);
  });

  it("does not count a deleted brand, and a restore past the number is refused", async () => {
    const t = await setup();
    await t.setPlan(plan("solo"));
    const first = (await (await t.add("one")).json()) as { brand: { id: string } };
    expect((await t.call("DELETE", `/brands/${first.brand.id}`)).status).toBe(200);
    expect((await t.add("two")).status).toBe(201);
    const [bin] = await t.store.listDeletedItems(t.org.id);
    const res = await t.call("POST", `/deleted/${bin!.id}/restore`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "brand_limit", limit: 1, message: brandLimitMessage(1) });
    // The entry is still there: the brand comes back once there is room.
    expect(await t.store.listDeletedItems(t.org.id)).toHaveLength(1);
    await t.setPlan(plan("team"));
    expect((await t.call("POST", `/deleted/${bin!.id}/restore`)).status).toBe(200);
    expect(await t.store.listBrands(t.org.id)).toHaveLength(2);
  });

  it("is not refused where no plan sets a number", async () => {
    const t = await setup();
    for (const slug of ["one", "two", "three"]) expect((await t.add(slug)).status).toBe(201);
  });

  it("tells the people of the workspace how many brands it has and may have", async () => {
    const t = await setup();
    await t.setPlan(plan("team", "active", 1));
    await t.add("one");
    expect(((await (await t.call("GET", "/billing")).json()) as { brands: unknown }).brands).toEqual({ used: 1, limit: 4, paused: 0 });
  });
});
