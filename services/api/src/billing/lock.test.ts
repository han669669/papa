import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { handleMcpMessage } from "../mcp/server.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import type { ProductionDeps } from "../services/production.js";
import type { StripeBilling } from "./checkout.js";
import { hasNoPlanYet, NO_PLAN_MESSAGE } from "./lock.js";

/*
 * The lock for a workspace that never had a plan. The ways around it, each with a test below:
 * 1. A route that changes something is not locked, now or when a new one is added.
 * 2. The lock tells a stranger that a workspace exists, or what its plan is.
 * 3. A workspace with a plan, or with the free plan from Papa., is locked.
 * 4. A locked workspace cannot buy a plan or be deleted: no way out.
 * 5. A stage that cannot sell locks a workspace.
 * 6. An AI app changes a workspace that the web app locks.
 * 7. A first payment that never went through counts as a plan.
 */

const ID = "11111111-1111-4111-8111-111111111111";
/** Under a workspace, these stay open: the workspace itself, Checkout, and Stripe's page. */
const OPEN = /^\/v1\/orgs\/:orgId(\/(billing\/checkout|billing\/portal|restore|closed))?$/;

const stripe: StripeBilling = {
  createCustomer: async () => "cus_1",
  createCheckoutSession: async (input) => ({ id: "cs_1", url: "https://checkout.stripe.test/cs_1", expiresAt: input.expiresAt }),
  closeCheckoutSession: async () => "expired",
  createPortalSession: async () => "https://billing.stripe.test/p/session",
};

async function setup(options: { lock?: boolean; sells?: boolean } = {}) {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const app = createApp({
    stage: "dev",
    region: "ap-southeast-2",
    store,
    webAppUrl: "https://app.example.test",
    verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
    webClientId: "web",
    billing: options.sells === false ? undefined : { stripe },
    billingLock: options.lock ?? true,
  });
  const call = (method: string, path: string, who: string | null = "owner", body: unknown = {}) =>
    app.request(`https://api.example.test${path.replaceAll(":orgId", org.id)}`, {
      method,
      headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who}` } : {}) },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
  /** Every route under a workspace that changes something, read from the app itself. */
  const changes = [...new Map(app.routes.filter((r) => r.path.startsWith("/v1/orgs/:orgId") && !["GET", "OPTIONS", "ALL"].includes(r.method)).map((r) => [`${r.method} ${r.path}`, r])).values()];
  const fill = (path: string) => path.replace(/:(?!orgId)[A-Za-z]+/g, ID);
  return { store, org, app, call, changes, fill };
}

const plan = (status: string): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: "sub_1",
  plan: "solo",
  status,
  extraBrands: 0,
  trialEnd: null,
  currentPeriodEnd: new Date(Date.now() + 86_400_000).toISOString(),
  cancelAtPeriodEnd: false,
});
const save = (t: Awaited<ReturnType<typeof setup>>, status: string) => t.store.updateOrgBilling(t.org.id, { id: `evt_${status}`, type: "test" }, async () => plan(status));
const brand = { name: "Fizz Cola", slug: "fizz-cola" };

describe("the lock for a workspace that never had a plan", () => {
  it("refuses every route that changes the workspace, read from the app's own list of routes", async () => {
    const t = await setup();
    const locked = t.changes.filter((r) => !OPEN.test(r.path));
    // The list is real: it holds the routes for a brand, a key, an AI app and an invite.
    for (const path of ["brands", "byok/:provider", "agent-grants", "invites", "batches", "products", "shares", "exports"]) {
      expect(locked.map((r) => r.path)).toContain(`/v1/orgs/:orgId/${path}`);
    }
    expect(locked.length).toBeGreaterThan(30);
    for (const route of locked) {
      const res = await t.call(route.method, t.fill(route.path));
      expect([route.method, route.path, res.status]).toEqual([route.method, route.path, 402]);
      expect(await res.json()).toEqual({ error: "plan_required", message: NO_PLAN_MESSAGE });
    }
    expect(await t.store.listBrands(t.org.id)).toEqual([]);
  });

  it("locks a path no route has, so a route added later is locked from its first day", async () => {
    const t = await setup();
    expect((await t.call("POST", "/v1/orgs/:orgId/a-route-of-next-year")).status).toBe(402);
    expect((await t.call("PUT", "/v1/orgs/:orgId/brands/x/y/z")).status).toBe(402);
    // The open names are open only at their own place.
    expect((await t.call("POST", "/v1/orgs/:orgId/restore/brands")).status).toBe(402);
    expect((await t.call("POST", "/v1/orgs/:orgId/brands/billing")).status).toBe(402);
    // Of billing, only Checkout and Stripe's page are open: a billing route added later is locked too.
    expect((await t.call("POST", "/v1/orgs/:orgId/billing/a-route-of-next-year")).status).toBe(402);
    expect((await t.call("POST", "/v1/orgs/:orgId/billing")).status).toBe(402);
    expect((await t.call("POST", "/v1/orgs/:orgId/billing/checkout/more")).status).toBe(402);
  });

  it("says nothing to a person who is signed out or not in the workspace", async () => {
    const t = await setup();
    expect((await t.call("POST", "/v1/orgs/:orgId/brands", null, brand)).status).toBe(401);
    expect((await t.call("POST", "/v1/orgs/:orgId/brands", "stranger", brand)).status).toBe(403);
    expect((await t.call("GET", "/v1/orgs/:orgId/billing", "stranger")).status).toBe(403);
    expect((await t.call("POST", `/v1/orgs/${ID}/brands`, "owner", brand)).status).toBe(403);
  });

  it("lets a locked workspace read, start Checkout and be deleted", async () => {
    const t = await setup();
    expect(await (await t.call("GET", "/v1/orgs/:orgId/billing")).json()).toEqual({ billing: null, house: null, locked: true, readOnly: false, disputed: false, trial: true, brands: { used: 0, limit: null, paused: 0 }, briefs: { making: 0, limit: null } });
    expect((await t.call("GET", "/v1/orgs/:orgId/brands")).status).toBe(200);
    const buy = await t.call("POST", "/v1/orgs/:orgId/billing/checkout", "owner", { plan: "solo" });
    expect(await buy.json()).toEqual({ url: "https://checkout.stripe.test/cs_1" });
    expect((await t.call("DELETE", "/v1/orgs/:orgId", "owner", { confirmSlug: "fizz" })).status).toBe(200);
  });

  it("opens with a plan from Stripe, and with the free plan from Papa.", async () => {
    const paid = await setup();
    await save(paid, "trialing");
    expect((await paid.call("POST", "/v1/orgs/:orgId/brands", "owner", brand)).status).toBe(201);
    expect(((await (await paid.call("GET", "/v1/orgs/:orgId/billing")).json()) as { locked: boolean }).locked).toBe(false);

    const free = await setup();
    free.store.setHousePlanByHand(free.org.id, { plan: "team", brandLimit: null });
    expect((await free.call("POST", "/v1/orgs/:orgId/brands", "owner", brand)).status).toBe(201);
    // Taken away, with nothing from Stripe: locked again.
    free.store.setHousePlanByHand(free.org.id, null);
    expect((await free.call("POST", "/v1/orgs/:orgId/brands", "owner", { name: "Two", slug: "two" })).status).toBe(402);
  });

  it("stays locked when the first payment never went through", async () => {
    for (const status of ["incomplete", "incomplete_expired"]) {
      const t = await setup();
      await save(t, status);
      expect((await t.call("POST", "/v1/orgs/:orgId/brands", "owner", brand)).status).toBe(402);
    }
    expect(hasNoPlanYet(null, null)).toBe(true);
    expect(hasNoPlanYet({ status: "incomplete" }, null)).toBe(true);
    expect(hasNoPlanYet({ status: "incomplete" }, { plan: "solo", brandLimit: null })).toBe(false);
    expect(hasNoPlanYet({ status: "active" }, null)).toBe(false);
    expect(hasNoPlanYet({ status: "past_due" }, null)).toBe(false);
  });

  it("promises the 30 days free only where Checkout gives them", async () => {
    const trialOf = async (t: Awaited<ReturnType<typeof setup>>) => ((await (await t.call("GET", "/v1/orgs/:orgId/billing")).json()) as { locked: boolean; trial: boolean });
    // A first payment for a bigger plan that never went through: locked, and Solo now has no trial.
    const failed = await setup();
    await save(failed, "incomplete_expired");
    expect(await trialOf(failed)).toMatchObject({ locked: true, trial: false });
    // The free plan from Papa., taken away: the same.
    const was = await setup();
    was.store.setHousePlanByHand(was.org.id, { plan: "solo", brandLimit: null });
    was.store.setHousePlanByHand(was.org.id, null);
    expect(await trialOf(was)).toMatchObject({ locked: true, trial: false });
  });

  it("tells a client reviewer only that the workspace is locked, never its plan", async () => {
    const t = await setup();
    await t.store.addMembershipForTest({ orgId: t.org.id, userSub: "reviewer", email: "reviewer@example.test", role: "client_reviewer", status: "active" });
    const res = await t.call("GET", "/v1/orgs/:orgId/billing", "reviewer");
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "plan_required", message: NO_PLAN_MESSAGE });
    await save(t, "active");
    const open = await t.call("GET", "/v1/orgs/:orgId/billing", "reviewer");
    expect(open.status).toBe(403);
    expect(await open.json()).toEqual({ error: "forbidden" });
  });

  it("is off when the switch is off, and on a stage that cannot sell", async () => {
    for (const options of [{ lock: false }, { lock: true, sells: false }]) {
      const t = await setup(options);
      expect((await t.call("POST", "/v1/orgs/:orgId/brands", "owner", brand)).status).toBe(201);
      expect(((await (await t.call("GET", "/v1/orgs/:orgId/billing")).json()) as { locked: boolean }).locked).toBe(false);
    }
  });

  it("lets an AI app read and refuses each change with the words for a workspace with no plan", async () => {
    const t = await setup();
    const tool = async (name: string, args: Record<string, unknown>, noPlan: boolean) => {
      const ctx = { orgId: t.org.id, actorSub: "owner", actorRole: "owner" as const, grantId: "grant-1", scopeMode: "owner_equivalent", planGap: noPlan ? ("none" as const) : null, store: t.store, production: { store: t.store } as unknown as ProductionDeps };
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx);
      return JSON.stringify(res.body);
    };
    expect(await tool("brands_list", {}, true)).toContain("brands");
    // Every tool the server lists: one that is not a read by its name is refused. A new tool is in this list too.
    const listed = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { orgId: t.org.id, actorSub: "owner", grantId: "grant-1", scopeMode: "owner_equivalent", planGap: "none", store: t.store });
    const names = (listed.body as { result: { tools: Array<{ name: string }> } }).result.tools.map((x) => x.name);
    expect(names.length).toBeGreaterThan(30);
    const reads = /(_list|_status|_ping|_get|_url)$|^workspace_search$/;
    for (const name of names) {
      const refusedIt = (await tool(name, { ...brand, creativeId: ID }, true)).includes(NO_PLAN_MESSAGE);
      expect([name, refusedIt]).toEqual([name, !reads.test(name)]);
    }
    expect(await t.store.listBrands(t.org.id)).toEqual([]);
    expect(await tool("brand_create", brand, false)).not.toContain(NO_PLAN_MESSAGE);
    expect(await t.store.listBrands(t.org.id)).toHaveLength(1);
  });
});
