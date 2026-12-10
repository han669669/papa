import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { handleMcpMessage } from "../mcp/server.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import { BRAND_HOLD_MESSAGE, brandLimitMessage, brandRefOf } from "./limits.js";

const plan = (name: OrgBillingInput["plan"], extraBrands = 0): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: "sub_1",
  plan: name,
  status: "active",
  extraBrands,
  trialEnd: null,
  currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
  cancelAtPeriodEnd: false,
});

let events = 0;
/** A Team workspace with three brands, each with a product. */
async function setup() {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  await store.addMembershipForTest({ orgId: org.id, userSub: "admin", email: "admin@example.test", role: "admin", status: "active" });
  const app = createApp({
    stage: "dev",
    region: "ap-southeast-2",
    store,
    verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
    webClientId: "web",
  });
  const call = (method: string, path: string, body: unknown = {}, who = "owner") =>
    app.request(`https://api.example.test/v1/orgs/${org.id}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${who}` },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
  const plain = (method: string, path: string, body: unknown) =>
    app.request(`https://api.example.test/v1/orgs/${org.id}${path}`, { method, headers: { "content-type": "text/plain", authorization: "Bearer owner" }, body: JSON.stringify(body) });
  const setPlan = (billing: OrgBillingInput) => store.updateOrgBilling(org.id, { id: `evt_${(events += 1)}`, type: "test" }, async () => billing);
  await setPlan(plan("team"));
  const brands: string[] = [];
  const products: string[] = [];
  for (const slug of ["one", "two", "three"]) {
    const { brand } = (await (await call("POST", "/brands", { name: slug, slug })).json()) as { brand: { id: string } };
    brands.push(brand.id);
    const made = await call("POST", "/products", { brandId: brand.id, name: slug, slug, summary: "A drink." });
    expect(made.status).toBe(201);
    products.push(((await made.json()) as { product: { id: string } }).product.id);
  }
  const room = async () => ((await (await call("GET", "/billing")).json()) as { brands: unknown }).brands;
  const mcp = (name: string, args: Record<string, unknown>) =>
    handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { orgId: org.id, actorSub: "owner", actorRole: "owner", grantId: "grant-1", scopeMode: "owner_equivalent", store });
  return { store, org, call, plain, setPlan, brands, products, room, mcp };
}

describe("the brand a change names", () => {
  it("is read from well-formed ids only", () => {
    const id = "3f2c1c9e-1111-4222-8333-444455556666";
    expect(brandRefOf({ brandId: id, productId: "x", other: id })).toEqual({ brandId: id });
    expect(brandRefOf({ refId: id })).toEqual({ refId: id });
    expect(brandRefOf({ brandId: 7 })).toBeNull();
    expect(brandRefOf(null)).toBeNull();
    expect(brandRefOf("brandId")).toBeNull();
  });
});

describe("a workspace with more brands than its plan has room for", () => {
  it("makes nothing new until the Owner picks, and deletes and reads stay open", async () => {
    const t = await setup();
    await t.setPlan(plan("solo"));
    expect(await t.room()).toEqual({ used: 3, limit: 1, paused: 0 });
    const over = { error: "brands_over_limit", message: BRAND_HOLD_MESSAGE.over };
    for (const res of [
      await t.call("POST", "/products", { brandId: t.brands[0], name: "new", slug: "new", summary: "A drink." }),
      await t.call("PATCH", `/brands/${t.brands[1]}`, { fontFamily: "Inter" }),
      await t.call("POST", `/brands/${t.brands[2]}/facts`, { claim: "Made with oats." }),
      await t.call("POST", "/batches", { brandId: t.brands[0], productId: t.products[0] }),
    ]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual(over);
    }
    expect(await t.store.listProducts(t.org.id)).toHaveLength(3);
    const refused = await t.mcp("product_create", { brandId: t.brands[0], name: "new", slug: "new-2", summary: "A drink." });
    expect(JSON.stringify(refused)).toContain(BRAND_HOLD_MESSAGE.over);
    expect(await t.store.listProducts(t.org.id)).toHaveLength(3);
    // Reading and deleting stay open, and a delete can bring the workspace back under its number.
    expect((await t.call("GET", "/brands")).status).toBe(200);
    expect((await t.call("DELETE", `/products/${t.products[2]}`)).status).toBe(200);
    expect((await t.call("DELETE", `/brands/${t.brands[2]}`)).status).toBe(200);
    expect((await t.call("DELETE", `/brands/${t.brands[1]}`)).status).toBe(200);
    expect(await t.room()).toEqual({ used: 1, limit: 1, paused: 0 });
    expect((await t.call("PATCH", `/brands/${t.brands[0]}`, { fontFamily: "Inter" })).status).toBe(200);
  });

  it("lets only the Owner pick, no more than the plan's number, and only the workspace's own brands", async () => {
    const t = await setup();
    await t.setPlan(plan("solo"));
    expect((await t.call("PUT", "/billing/brands", { open: [t.brands[0]] }, "admin")).status).toBe(403);
    const many = await t.call("PUT", "/billing/brands", { open: [t.brands[0], t.brands[1]] });
    expect(many.status).toBe(409);
    expect(await many.json()).toEqual({ error: "brand_limit", limit: 1, message: brandLimitMessage(1) });
    expect((await t.call("PUT", "/billing/brands", { open: ["3f2c1c9e-1111-4222-8333-444455556666"] })).status).toBe(404);
    expect((await t.call("PUT", "/billing/brands", { open: "all" })).status).toBe(400);
    expect((await t.call("PUT", "/billing/brands", { open: ["x"] })).status).toBe(400);
    // Nothing was written by a refusal.
    expect(await t.room()).toEqual({ used: 3, limit: 1, paused: 0 });
    expect((await t.store.listAuditEvents(t.org.id)).filter((e) => e.action === "brand.pause")).toHaveLength(0);
  });

  it("pauses the brands the Owner did not keep: kept whole, on record, and nothing new is made in them", async () => {
    const t = await setup();
    await t.setPlan(plan("solo"));
    const res = await t.call("PUT", "/billing/brands", { open: [t.brands[1], t.brands[1]] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ brands: { used: 1, limit: 1, paused: 2 } });
    const list = await t.store.listBrands(t.org.id);
    expect(list).toHaveLength(3);
    expect(list.filter((b) => b.pausedAt).map((b) => b.id).sort()).toEqual([t.brands[0], t.brands[2]].sort());
    expect((await t.store.listAuditEvents(t.org.id)).filter((e) => e.action === "brand.pause")).toHaveLength(2);
    // The kept brand works as before.
    expect((await t.call("POST", "/products", { brandId: t.brands[1], name: "new", slug: "new", summary: "A drink." })).status).toBe(201);
    // A paused brand is refused, by its id or by anything in it, in the web app and for an AI app.
    const paused = { error: "brand_paused", message: BRAND_HOLD_MESSAGE.paused };
    for (const r of [
      await t.call("POST", "/products", { brandId: t.brands[0], name: "new", slug: "new-3", summary: "A drink." }),
      await t.call("PATCH", `/brands/${t.brands[0]}`, { fontFamily: "Inter" }),
      await t.call("POST", "/batches", { productId: t.products[2] }),
    ]) {
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual(paused);
    }
    // An open brand named beside something of a paused one opens nothing, and the content type is not a way round.
    const beside = await t.call("POST", "/batches", { brandId: t.brands[1], productId: t.products[0] });
    expect(await beside.json()).toEqual(paused);
    expect(JSON.stringify(await t.mcp("product_create", { brandId: t.brands[1], productId: t.products[2], name: "n", slug: "n-9", summary: "A drink." }))).toContain(BRAND_HOLD_MESSAGE.paused);
    const plain = await t.plain("POST", "/products", { brandId: t.brands[0], name: "new", slug: "new-4", summary: "A drink." });
    expect(plain.status).toBe(409);
    expect(await plain.json()).toEqual(paused);
    expect(await t.store.listProducts(t.org.id)).toHaveLength(4);
    expect(JSON.stringify(await t.mcp("brand_fact_add", { brandId: t.brands[0], claim: "Made with oats." }))).toContain(BRAND_HOLD_MESSAGE.paused);
    // It can still be seen and deleted, and no new brand fits beside the kept one.
    expect(JSON.stringify(await t.mcp("products_list", { brandId: t.brands[0] }))).not.toContain(BRAND_HOLD_MESSAGE.paused);
    expect((await t.call("POST", "/brands", { name: "four", slug: "four" })).status).toBe(409);
    expect((await t.call("DELETE", `/brands/${t.brands[0]}`)).status).toBe(200);
    expect(await t.room()).toEqual({ used: 1, limit: 1, paused: 1 });
  });

  it("opens a paused brand again when the plan has room, and a deleted paused brand comes back paused", async () => {
    const t = await setup();
    await t.setPlan(plan("solo"));
    await t.call("PUT", "/billing/brands", { open: [t.brands[0]] });
    // Deleted while paused, then restored with the plan full: it takes no room.
    await t.call("DELETE", `/brands/${t.brands[2]}`);
    const [bin] = await t.store.listDeletedItems(t.org.id);
    expect((await t.call("POST", `/deleted/${bin!.id}/restore`)).status).toBe(200);
    expect(await t.room()).toEqual({ used: 1, limit: 1, paused: 2 });
    // A bigger plan does not open them by itself: the Owner picks.
    await t.setPlan(plan("solo", 1));
    expect(await t.room()).toEqual({ used: 1, limit: 2, paused: 2 });
    const res = await t.call("PUT", "/billing/brands", { open: [t.brands[0], t.brands[2]] });
    expect(await res.json()).toEqual({ brands: { used: 2, limit: 2, paused: 1 } });
    expect((await t.store.listAuditEvents(t.org.id)).filter((e) => e.action === "brand.resume")).toHaveLength(1);
    expect((await t.call("PATCH", `/brands/${t.brands[2]}`, { fontFamily: "Inter" })).status).toBe(200);
  });

  it("holds nothing where no plan sets a number", async () => {
    const t = await setup();
    await t.setPlan({ ...plan("solo"), status: "canceled" });
    expect((await t.call("PATCH", `/brands/${t.brands[2]}`, { fontFamily: "Inter" })).status).toBe(200);
    expect((await t.call("PUT", "/billing/brands", { open: [t.brands[0]] })).status).toBe(409);
  });
});
