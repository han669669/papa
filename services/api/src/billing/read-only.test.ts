import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { handleMcpMessage } from "../mcp/server.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import type { ProductionDeps } from "../services/production.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import type { StripeBilling } from "./checkout.js";
import { NO_PLAN_MESSAGE, VIEW_ONLY_MESSAGE, planHasEnded } from "./lock.js";

/*
 * Read-only: a workspace that paid before and has no plan now. The ways around it, each with a test below:
 * 1. A route that changes something stays open, now or when a new one is added.
 * 2. Seeing, downloading or deleting is refused: the work is held to ransom.
 * 3. The 7 days of grace, a plan that is on, or the free plan from Papa. make a workspace read-only.
 * 4. An AI app changes a workspace that the web app holds read-only.
 * 5. A client decides on an ad through a review link, or is told about money.
 * 6. A stage that cannot sell, or has the lock off, makes a workspace read-only.
 */

const ID = "11111111-1111-4111-8111-111111111111";
/** Under a workspace, these stay open for a change that is not a delete: the workspace itself, Checkout, Stripe's page, a download, a review link switched off, and an AI app's grant switched off. */
const OPEN = /^\/v1\/orgs\/:orgId(\/(billing\/checkout|billing\/portal|restore|closed|exports|shares\/:shareId\/revoke|agent-grants\/:grantId\/revoke))?$/;

const stripe: StripeBilling = {
  createCustomer: async () => "cus_1",
  createCheckoutSession: async (input) => ({ id: "cs_1", url: "https://checkout.stripe.test/cs_1", expiresAt: input.expiresAt }),
  closeCheckoutSession: async () => "expired",
  createPortalSession: async () => "https://billing.stripe.test/p/session",
};

const plan = (status: string): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: "sub_1",
  plan: "solo",
  status: status as OrgBillingInput["status"],
  extraBrands: 0,
  trialEnd: null,
  currentPeriodEnd: new Date(Date.now() + 24 * 3600_000).toISOString(),
  cancelAtPeriodEnd: false,
});

let events = 0;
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
    exportStorage: {
      writeArtifact: async () => {},
      presignDownload: async () => "https://example.test/file",
      deleteMediaKeys: async () => {},
    },
  });
  const call = (method: string, path: string, who: string | null = "owner", body: unknown = {}) =>
    app.request(`https://api.example.test${path.replaceAll(":orgId", org.id)}`, {
      method,
      headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who}` } : {}) },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
  const setPlan = (status: string) => store.updateOrgBilling(org.id, { id: `evt_${(events += 1)}`, type: "test" }, async () => plan(status));
  // The work of a workspace that paid: a brand, a product, a brief and a review link that can decide.
  await setPlan("active");
  const brand = await store.createBrand(org.id, "owner", { name: "Fizz", slug: "fizz" });
  const { product } = (await (await call("POST", "/v1/orgs/:orgId/products", "owner", { brandId: brand.id, name: "Cola", slug: "cola", summary: "A drink." })).json()) as { product: { id: string } };
  const made = await call("POST", "/v1/orgs/:orgId/batches", "owner", { brandId: brand.id, productId: product.id, treatment: "wild", title: "Brief One", prompt: "A cold can on a beach towel at noon." });
  const { batch, drafts } = (await made.json()) as { batch: { id: string }; drafts: Array<{ id: string }> };
  const shared = await call("POST", "/v1/orgs/:orgId/shares", "owner", { batchId: batch.id, label: "Client", canApprove: true });
  const { token } = (await shared.json()) as { token: string };
  expect([made.status, shared.status]).toEqual([201, 201]);
  const changes = [...new Map(app.routes.filter((r) => r.path.startsWith("/v1/orgs/:orgId") && !["GET", "OPTIONS", "ALL"].includes(r.method)).map((r) => [`${r.method} ${r.path}`, r])).values()];
  const fill = (path: string) => path.replace(/:(?!orgId)[A-Za-z]+/g, ID);
  return { store, org, app, call, setPlan, brand, product, batch, drafts, token, changes, fill };
}

describe("read-only for a workspace whose plan ended", () => {
  it("3. is for a plan that was on and is not now, and never for the free plan from Papa.", () => {
    for (const status of ["canceled", "unpaid", "paused"]) expect([status, planHasEnded({ status }, null)]).toEqual([status, true]);
    for (const status of ["trialing", "active", "past_due", "incomplete", "incomplete_expired"]) expect([status, planHasEnded({ status }, null)]).toEqual([status, false]);
    expect(planHasEnded(null, null)).toBe(false);
    expect(planHasEnded({ status: "canceled" }, { plan: "solo", brandLimit: null })).toBe(false);
  });

  it("1. refuses every route that changes something, but a delete, a download, Checkout and Stripe's page", async () => {
    const t = await setup();
    await t.setPlan("canceled");
    expect(t.changes.length).toBeGreaterThan(40);
    for (const route of t.changes) {
      const res = await t.call(route.method, t.fill(route.path));
      const open = route.method === "DELETE" || OPEN.test(route.path);
      const refused = res.status === 402 && ((await res.clone().json()) as { error: string }).error === "plan_ended";
      expect([`${route.method} ${route.path}`, refused]).toEqual([`${route.method} ${route.path}`, !open]);
    }
    const res = await t.call("POST", "/v1/orgs/:orgId/brands", "owner", { name: "Pop", slug: "pop" });
    expect(await res.json()).toEqual({ error: "plan_ended", message: NO_PLAN_MESSAGE });
  });

  it("2. lets its people see and delete, and says it is read-only", async () => {
    const t = await setup();
    await t.setPlan("unpaid");
    const read = (await (await t.call("GET", "/v1/orgs/:orgId/billing")).json()) as { readOnly: boolean; locked: boolean };
    expect([read.readOnly, read.locked]).toEqual([true, false]);
    const exported = await t.call("POST", "/v1/orgs/:orgId/exports", "owner", { scope: "org_snapshot" });
    expect(exported.status).toBe(201);
    expect(await exported.json()).toMatchObject({ downloadUrl: "https://example.test/file" });
    for (const path of ["/brands", "/products", "/batches", "/creatives", "/exports", "/shares"]) expect([path, (await t.call("GET", `/v1/orgs/:orgId${path}`)).status]).toEqual([path, 200]);
    expect((await t.call("DELETE", `/v1/orgs/:orgId/creatives/${t.drafts[0]!.id}`)).status).toBe(200);
    expect((await t.call("DELETE", `/v1/orgs/:orgId/brands/${t.brand.id}`)).status).toBe(200);
    // What was deleted is not brought back: that would make it active work again.
    const bin = (await (await t.call("GET", "/v1/orgs/:orgId/deleted")).json()) as { deleted: Array<{ id: string }> };
    expect((await t.call("POST", `/v1/orgs/:orgId/deleted/${bin.deleted[0]!.id}/restore`)).status).toBe(402);
  });

  it("3. leaves the 7 days of grace, and a workspace that pays again, open", async () => {
    const t = await setup();
    const add = (slug: string) => t.call("POST", "/v1/orgs/:orgId/products", "owner", { brandId: t.brand.id, name: slug, slug, summary: "A drink." });
    await t.setPlan("past_due");
    expect((await add("grace")).status).toBe(201);
    await t.setPlan("canceled");
    expect((await add("ended")).status).toBe(402);
    await t.setPlan("active");
    expect((await add("again")).status).toBe(201);
    expect(((await (await t.call("GET", "/v1/orgs/:orgId/billing")).json()) as { readOnly: boolean }).readOnly).toBe(false);
  });

  it("4. lets an AI app read, download and take away, and refuses each other change", async () => {
    const t = await setup();
    const tool = async (name: string, args: Record<string, unknown>) => {
      const ctx = { orgId: t.org.id, actorSub: "owner", actorRole: "owner" as const, grantId: "grant-1", scopeMode: "owner_equivalent", planGap: "ended" as const, store: t.store, production: { store: t.store } as unknown as ProductionDeps };
      return JSON.stringify((await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx)).body);
    };
    const listed = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { orgId: t.org.id, actorSub: "owner", grantId: "grant-1", scopeMode: "owner_equivalent", planGap: "ended", store: t.store });
    const names = (listed.body as { result: { tools: Array<{ name: string }> } }).result.tools.map((x) => x.name);
    expect(names.length).toBeGreaterThan(30);
    const kept = /(_list|_status|_ping|_get|_url)$|^workspace_search$|^export_create$|^visual_reference_delete$|^share_link_revoke$/;
    for (const name of names) {
      const refusedIt = (await tool(name, { name: "Pop", slug: "pop", creativeId: ID })).includes(NO_PLAN_MESSAGE);
      expect([name, refusedIt]).toEqual([name, !kept.test(name)]);
    }
  });

  it("5. shows a client the ads through a review link, takes no decision, and says nothing about money", async () => {
    const t = await setup();
    const view = async () => (await (await t.app.request(`https://api.example.test/r/${t.token}`)).json()) as { canApprove: boolean; creatives: unknown[] };
    const decide = () =>
      t.app.request(`https://api.example.test/r/${t.token}/creatives/${t.drafts[0]!.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved", imageVersion: "0".repeat(32) }),
      });
    expect((await view()).canApprove).toBe(true);
    // The 7 days of grace: the link works in full.
    await t.setPlan("past_due");
    expect((await view()).canApprove).toBe(true);
    await t.setPlan("canceled");
    const seen = await view();
    expect([seen.canApprove, seen.creatives.length > 0]).toEqual([false, true]);
    const refused = await decide();
    const words = JSON.stringify(await refused.json());
    expect([refused.status, words]).toEqual([403, JSON.stringify({ error: "view_only", message: "This link is for viewing only." })]);
    expect(words).not.toMatch(/plan|pay|bill/i);
  });

  it("5. takes no decision when the plan ends between the look and the write", async () => {
    const t = await setup();
    await t.setPlan("canceled");
    // The Store itself, as the route calls it once its own look said the plan was on.
    const input = { approvalState: "approved" as const, reviewedMediaKey: "k" };
    expect(await t.store.setCreativeApprovalByShare(t.token, t.drafts[0]!.id, input, { refuseEndedPlan: true })).toBe("view_only");
    await t.setPlan("past_due");
    expect(await t.store.setCreativeApprovalByShare(t.token, t.drafts[0]!.id, input, { refuseEndedPlan: true })).not.toBe("view_only");
  });

  it("5. tells a signed-in client only that the workspace is for viewing", async () => {
    const t = await setup();
    await t.store.addMembershipForTest({ orgId: t.org.id, userSub: "client", email: "client@example.test", role: "client_reviewer", status: "active" });
    await t.setPlan("canceled");
    const res = await t.call("POST", `/v1/orgs/:orgId/creatives/${t.drafts[0]!.id}/approval`, "client", { approvalState: "approved" });
    expect([res.status, await res.json()]).toEqual([403, { error: "view_only", message: VIEW_ONLY_MESSAGE }]);
    const billing = await t.call("GET", "/v1/orgs/:orgId/billing", "client");
    expect([billing.status, await billing.json()]).toEqual([403, { error: "forbidden" }]);
    // The same from an AI app that acts for the client.
    const ctx = { orgId: t.org.id, actorSub: "client", actorRole: "client_reviewer" as const, grantId: "grant-1", scopeMode: "owner_equivalent", planGap: "ended" as const, store: t.store };
    const told = JSON.stringify((await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "brand_create", arguments: {} } }, ctx)).body);
    expect([told.includes(VIEW_ONLY_MESSAGE), /plan|pay|bill/i.test(told)]).toEqual([true, false]);
  });

  it("6. is off on a stage that cannot sell, and with the lock off", async () => {
    for (const options of [{ sells: false }, { lock: false }]) {
      const t = await setup(options);
      await t.setPlan("canceled");
      expect((await t.call("POST", "/v1/orgs/:orgId/products", "owner", { brandId: t.brand.id, name: "Pop", slug: "pop", summary: "A drink." })).status).toBe(201);
      expect(((await (await t.call("GET", "/v1/orgs/:orgId/billing")).json()) as { readOnly: boolean }).readOnly).toBe(false);
    }
  });
});
