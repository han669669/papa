import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { handleMcpMessage } from "../mcp/server.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import type { StripeBilling } from "./checkout.js";
import { DISPUTE_MESSAGE, VIEW_ONLY_MESSAGE, hasOpenDispute, planHasEnded } from "./lock.js";
import { disputeIdOf, disputeOf, type StripeDispute } from "./stripe.js";

/*
 * A dispute: a payment of the workspace that the bank took back. The ways it can go wrong, each with a test below:
 * 1. A workspace with a plan that is on keeps working while its payment is in dispute.
 * 2. It stays read-only after the dispute closes, or while a second dispute is still open.
 * 3. A message is trusted for whose dispute it is or whether it is open: a stranger's, a late one, a repeat.
 * 4. A dispute of another customer, or of one that only claims a workspace, makes that workspace read-only.
 * 5. A message about the plan wipes an open dispute.
 * 6. A question from the bank that takes no money makes a workspace read-only.
 * 7. A client is told about the dispute, or decides on an ad through a review link.
 * 8. Stripe cannot be read: the message must come again, not be lost.
 * 9. The free plan from Papa., or a stage with the lock off, is made read-only.
 */

const SECRET = "whsec_test_secret_for_unit_tests";
const NOW = 1_800_000_000;
const sign = (body: string) => `t=${NOW},v1=${createHmac("sha256", SECRET).update(`${NOW}.${body}`).digest("hex")}`;

const stripe: StripeBilling = {
  createCustomer: async () => "cus_1",
  createCheckoutSession: async (input) => ({ id: "cs_1", url: "https://checkout.stripe.test/cs_1", expiresAt: input.expiresAt }),
  closeCheckoutSession: async () => "expired",
  createPortalSession: async () => "https://billing.stripe.test/p/session",
};

const plan = (status = "active"): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: "sub_1",
  plan: "solo",
  status,
  extraBrands: 0,
  trialEnd: null,
  currentPeriodEnd: new Date(Date.now() + 24 * 3600_000).toISOString(),
  cancelAtPeriodEnd: false,
});

let events = 0;
async function setup(options: { lock?: boolean } = {}) {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const atStripe = new Map<string, StripeDispute>();
  let down = false;
  const app = createApp({
    stage: "dev",
    region: "ap-southeast-2",
    store,
    webAppUrl: "https://app.example.test",
    verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
    webClientId: "web",
    billing: { stripe },
    billingLock: options.lock ?? true,
    stripe: {
      now: () => NOW * 1000,
      webhookSecret: async () => SECRET,
      fetchSubscription: async () => null,
      endTrial: async () => undefined,
      fetchDispute: async (id) => {
        if (down) throw new Error("stripe is down");
        return atStripe.get(id) ?? null;
      },
    },
  });
  const call = (method: string, path: string, who = "owner", body: unknown = {}) =>
    app.request(`https://api.example.test${path.replaceAll(":orgId", org.id)}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${who}` },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
  const setPlan = (status: string) => store.updateOrgBilling(org.id, { id: `evt_plan${(events += 1)}`, type: "test" }, async () => plan(status));
  await setPlan("active");
  const brand = await store.createBrand(org.id, "owner", { name: "Fizz", slug: "fizz" });
  /** What Stripe says of a dispute now. */
  const dispute = (id: string, status: string, over: { customer?: string; org?: string; livemode?: boolean } = {}) =>
    atStripe.set(id, { id, status, livemode: over.livemode ?? false, charge: { customer: { id: over.customer ?? "cus_1", metadata: { papa_org_id: over.org ?? org.id } } } });
  /** Stripe's message about a dispute. What it says of the state is a lie on purpose: only the id counts. */
  const tell = (id: string, type = "charge.dispute.created", signature?: string, eventId = `evt_d${(events += 1)}`) => {
    const body = JSON.stringify({ id: eventId, type, livemode: false, data: { object: { object: "dispute", id, status: "won" } } });
    return app.request("https://api.example.test/v1/stripe/webhook", { method: "POST", body, headers: { "stripe-signature": signature ?? sign(body) } });
  };
  const add = (slug: string) => call("POST", "/v1/orgs/:orgId/products", "owner", { brandId: brand.id, name: slug, slug, summary: "A drink." });
  const state = async () => (await (await call("GET", "/v1/orgs/:orgId/billing")).json()) as { readOnly: boolean; disputed: boolean; locked: boolean };
  return { store, org, app, call, setPlan, brand, dispute, tell, add, state, setDown: (v: boolean) => (down = v) };
}

describe("a dispute makes the workspace read-only until it closes", () => {
  it("reads the dispute of a message, and whose it is, by shape", () => {
    expect(disputeIdOf({ id: "evt_1", type: "charge.dispute.created", data: { object: { object: "dispute", id: "du_1" } } })).toBe("du_1");
    expect(disputeIdOf({ id: "evt_1", type: "charge.dispute.created", data: { object: { object: "dispute", id: "du_1/../x" } } })).toBeNull();
    expect(disputeIdOf({ id: "evt_1", type: "charge.refunded", data: { object: { object: "charge", id: "du_1" } } })).toBeNull();
    const org = "11111111-1111-4111-8111-111111111111";
    const of = (charge: StripeDispute["charge"], status = "needs_response") => disputeOf({ id: "du_1", status, livemode: false, charge });
    expect(of({ customer: { id: "cus_1", metadata: { papa_org_id: org } } })).toEqual({ orgId: org, customerId: "cus_1", id: "du_1", open: true });
    const strange: StripeDispute["charge"][] = ["ch_1", null, { customer: "cus_1" }, { customer: null }, { customer: { id: "cus_1", deleted: true, metadata: { papa_org_id: org } } }, { customer: { id: "cus_1", metadata: {} } }, { customer: { id: "cus_1", metadata: { papa_org_id: "not-a-workspace" } } }];
    for (const charge of strange) {
      expect(of(charge)).toBeNull();
    }
    // 6. Only a dispute that took the money and is not decided is open.
    for (const status of ["needs_response", "under_review", "appeal_needs_response", "appeal_under_review"]) expect([status, of({ customer: { id: "cus_1", metadata: { papa_org_id: org } } }, status)?.open]).toEqual([status, true]);
    for (const status of ["warning_needs_response", "warning_under_review", "warning_closed", "won", "lost", "prevented", "something_new"]) {
      expect([status, of({ customer: { id: "cus_1", metadata: { papa_org_id: org } } }, status)?.open]).toEqual([status, false]);
    }
    expect(hasOpenDispute({ openDisputes: ["du_1"] }, null)).toBe(true);
    expect(hasOpenDispute({ openDisputes: [] }, null)).toBe(false);
    expect(hasOpenDispute({}, null)).toBe(false);
    expect(planHasEnded({ status: "active", openDisputes: ["du_1"] }, null)).toBe(true);
  });

  it("1. 2. is read-only at once with a plan that is on, and open again when the dispute closes", async () => {
    const t = await setup();
    expect((await t.add("before")).status).toBe(201);
    t.dispute("du_1", "needs_response");
    expect((await t.tell("du_1")).status).toBe(200);
    expect(await t.state()).toMatchObject({ readOnly: true, disputed: true, locked: false });
    const refused = await t.add("during");
    expect([refused.status, await refused.json()]).toEqual([402, { error: "payment_disputed", message: DISPUTE_MESSAGE }]);
    // Seeing and deleting stay.
    expect((await t.call("GET", "/v1/orgs/:orgId/brands")).status).toBe(200);
    t.dispute("du_1", "under_review");
    await t.tell("du_1", "charge.dispute.updated");
    expect((await t.add("still")).status).toBe(402);
    t.dispute("du_1", "lost");
    await t.tell("du_1", "charge.dispute.closed");
    expect(await t.state()).toMatchObject({ readOnly: false, disputed: false });
    expect((await t.add("after")).status).toBe(201);
  });

  it("2. stays read-only while a second dispute is open", async () => {
    const t = await setup();
    t.dispute("du_1", "needs_response");
    t.dispute("du_2", "needs_response");
    await t.tell("du_1");
    await t.tell("du_2");
    t.dispute("du_1", "won");
    await t.tell("du_1", "charge.dispute.closed");
    expect((await t.state()).disputed).toBe(true);
    t.dispute("du_2", "won");
    await t.tell("du_2", "charge.dispute.closed");
    expect((await t.state()).disputed).toBe(false);
  });

  it("3. trusts Stripe, not the message: a stranger, a late message and a repeat change nothing", async () => {
    const t = await setup();
    t.dispute("du_1", "needs_response");
    expect((await t.tell("du_1", "charge.dispute.created", "t=1,v1=00")).status).toBe(400);
    expect((await t.state()).disputed).toBe(false);
    // A dispute Stripe does not know.
    await t.tell("du_9");
    expect((await t.state()).disputed).toBe(false);
    // The message that it opened comes after it closed: Stripe says closed, so the workspace stays open.
    t.dispute("du_1", "won");
    await t.tell("du_1", "charge.dispute.created");
    expect((await t.state()).disputed).toBe(false);
    // The same message twice is handled once.
    t.dispute("du_1", "needs_response");
    await t.tell("du_1", "charge.dispute.created", undefined, "evt_same");
    t.dispute("du_1", "won");
    await t.tell("du_1", "charge.dispute.closed", undefined, "evt_same");
    expect((await t.state()).disputed).toBe(true);
    // A message of the live account on this stage is not kept.
    t.dispute("du_3", "needs_response", { livemode: true });
    t.dispute("du_1", "won");
    await t.tell("du_1", "charge.dispute.closed");
    await t.tell("du_3");
    expect((await t.state()).disputed).toBe(false);
  });

  it("4. takes a dispute only of the customer this workspace pays with", async () => {
    const t = await setup();
    // Another customer whose own note names this workspace.
    t.dispute("du_1", "needs_response", { customer: "cus_other" });
    await t.tell("du_1");
    expect((await t.state()).disputed).toBe(false);
    // A workspace that does not exist, and one with no plan at Stripe.
    t.dispute("du_2", "needs_response", { org: "22222222-2222-4222-8222-222222222222" });
    expect((await t.tell("du_2")).status).toBe(200);
    const other = await t.store.createOrg("other", "other@example.test", { name: "Pop", slug: "pop" });
    // Its message came before the one that brings the plan: Stripe is told to send it again while it is open.
    t.dispute("du_3", "needs_response", { org: other.id });
    expect((await t.tell("du_3", "charge.dispute.created", undefined, "evt_early")).status).toBe(500);
    expect(await t.store.getOrgBilling(other.id)).toBeNull();
    await t.store.updateOrgBilling(other.id, { id: "evt_late_plan", type: "test" }, async () => plan("active"));
    expect((await t.tell("du_3", "charge.dispute.created", undefined, "evt_early")).status).toBe(200);
    expect((await t.store.getOrgBilling(other.id))?.openDisputes).toEqual(["du_3"]);
    expect((await t.state()).disputed).toBe(false);
  });

  it("5. keeps an open dispute over a message about the plan", async () => {
    const t = await setup();
    t.dispute("du_1", "needs_response");
    await t.tell("du_1");
    await t.setPlan("active");
    await t.setPlan("past_due");
    expect((await t.state()).disputed).toBe(true);
    // A plan that ended too: the dispute is said first, and its end leaves the workspace read-only for the plan.
    await t.setPlan("canceled");
    expect(await t.state()).toMatchObject({ readOnly: true, disputed: true });
    // No new plan while it is open.
    const again = await t.call("POST", "/v1/orgs/:orgId/billing/checkout", "owner", { plan: "solo" });
    expect([again.status, ((await again.json()) as { error: string }).error]).toEqual([402, "payment_disputed"]);
    // An appeal is still open. Then it closes, though the workspace pays with another customer by now.
    t.dispute("du_1", "appeal_under_review");
    await t.tell("du_1", "charge.dispute.updated");
    expect((await t.state()).disputed).toBe(true);
    await t.store.updateOrgBilling(t.org.id, { id: "evt_new_customer", type: "test" }, async () => ({ ...plan("canceled"), stripeCustomerId: "cus_2" }));
    t.dispute("du_1", "lost");
    await t.tell("du_1", "charge.dispute.closed");
    expect(await t.state()).toMatchObject({ readOnly: true, disputed: false });
    const refused = await t.add("ended");
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([402, "plan_ended"]);
  });

  it("7. tells a client nothing of it, and a review link shows the ads and takes no decision", async () => {
    const t = await setup();
    const { product } = (await (await t.add("cola")).json()) as { product: { id: string } };
    const made = await t.call("POST", "/v1/orgs/:orgId/batches", "owner", { brandId: t.brand.id, productId: product.id, treatment: "wild", title: "Brief One", prompt: "A cold can on a beach towel at noon." });
    const { batch, drafts } = (await made.json()) as { batch: { id: string }; drafts: Array<{ id: string }> };
    const { token } = (await (await t.call("POST", "/v1/orgs/:orgId/shares", "owner", { batchId: batch.id, label: "Client", canApprove: true })).json()) as { token: string };
    await t.store.addMembershipForTest({ orgId: t.org.id, userSub: "client", email: "client@example.test", role: "client_reviewer", status: "active" });
    t.dispute("du_1", "needs_response");
    await t.tell("du_1");
    const res = await t.call("POST", `/v1/orgs/:orgId/creatives/${drafts[0]!.id}/approval`, "client", { approvalState: "approved" });
    expect([res.status, await res.json()]).toEqual([403, { error: "view_only", message: VIEW_ONLY_MESSAGE }]);
    const seen = (await (await t.app.request(`https://api.example.test/r/${token}`)).json()) as { canApprove: boolean; creatives: unknown[] };
    expect([seen.canApprove, seen.creatives.length > 0]).toEqual([false, true]);
    expect(await t.store.setCreativeApprovalByShare(token, drafts[0]!.id, { approvalState: "approved", reviewedMediaKey: "k" }, { refuseEndedPlan: true })).toBe("view_only");
    // An AI app: the Owner's is told of the dispute, the client's only that it is for viewing.
    const tool = async (role: "owner" | "client_reviewer") => {
      const ctx = { orgId: t.org.id, actorSub: role, actorRole: role, grantId: "grant-1", scopeMode: "owner_equivalent", planGap: "disputed" as const, store: t.store };
      return JSON.stringify((await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "brand_create", arguments: {} } }, ctx)).body);
    };
    expect((await tool("owner")).includes(DISPUTE_MESSAGE)).toBe(true);
    const told = await tool("client_reviewer");
    expect([told.includes(VIEW_ONLY_MESSAGE), /dispute|pay|plan|bill/i.test(told)]).toEqual([true, false]);
  });

  it("8. answers 500 when Stripe cannot be read, and takes the same message when it comes again", async () => {
    const t = await setup();
    t.dispute("du_1", "needs_response");
    t.setDown(true);
    expect((await t.tell("du_1", "charge.dispute.created", undefined, "evt_again")).status).toBe(500);
    expect((await t.state()).disputed).toBe(false);
    t.setDown(false);
    expect((await t.tell("du_1", "charge.dispute.created", undefined, "evt_again")).status).toBe(200);
    expect((await t.state()).disputed).toBe(true);
  });

  it("9. leaves the free plan from Papa., and a stage with the lock off, open", async () => {
    const off = await setup({ lock: false });
    off.dispute("du_1", "needs_response");
    await off.tell("du_1");
    expect(await off.state()).toMatchObject({ readOnly: false, disputed: false });
    expect((await off.add("open")).status).toBe(201);
    expect(planHasEnded({ status: "active", openDisputes: ["du_1"] }, { plan: "solo", brandLimit: null })).toBe(false);
    // The free plan, through the API: the dispute is kept, and the workspace stays open.
    const free = await setup();
    free.dispute("du_1", "needs_response");
    await free.tell("du_1");
    expect((await free.add("held")).status).toBe(402);
    free.store.setHousePlanByHand(free.org.id, { plan: "agency", brandLimit: null });
    expect(await free.state()).toMatchObject({ readOnly: false, disputed: false });
    expect((await free.add("free")).status).toBe(201);
    expect((await free.store.getOrgBilling(free.org.id))?.openDisputes).toEqual(["du_1"]);
  });
});
