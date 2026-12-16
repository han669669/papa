import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { removeExpiredOrgs } from "../org-removal.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type OrgBillingInput, type OrgBillingRecord, type OrgPlanStep } from "../store/repository.js";
import type { StripeBilling } from "./checkout.js";
import { ENDED_BY_DELETE, endPlanOnRemoval, type StripePlanEnd } from "./closed.js";
import type { StripeSubscription } from "./stripe.js";

/*
 * The plan of a deleted workspace. The ways it can go wrong, each with a test below:
 * 1. A deleted workspace is charged again: the plan goes on, or an open Checkout is paid after the delete.
 * 2. A workspace is deleted or removed though Stripe was not told, so a plan outlives it.
 * 3. A restore keeps a plan the Owner had cancelled, or loses a plan whose month is not over.
 * 4. A person who may not delete, or who names the wrong workspace, ends a plan.
 * 5. A subscription that is not this workspace's own is ended.
 */

let events = 0;
async function setup(options: { status?: string; sells?: boolean } = {}) {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const invite = await store.createInvite(org.id, "owner", { email: "member@example.test", role: "admin" });
  if (typeof invite === "string") throw new Error("No invite.");
  await store.acceptInvite(invite.rawToken, "member", "member@example.test");
  /** The subscription as Stripe has it. */
  const sub: StripeSubscription = {
    id: "sub_1",
    status: options.status ?? "active",
    customer: "cus_1",
    livemode: false,
    cancel_at_period_end: false,
    trial_end: null,
    metadata: { papa_org_id: org.id },
    items: { data: [{ id: "si_1", current_period_end: Math.floor(Date.now() / 1000) + 24 * 3600, price: { lookup_key: "papa_solo_monthly_usd" } }] },
    schedule: null,
  };
  const stripeState = { down: false, checkout: "expired" as "expired" | "complete", closed: [] as string[], released: 0 };
  const billingOf = (): OrgBillingInput => ({
    stripeCustomerId: "cus_1",
    stripeSubscriptionId: sub.id,
    plan: "solo",
    status: sub.status,
    extraBrands: 0,
    trialEnd: null,
    currentPeriodEnd: new Date(sub.items.data[0]!.current_period_end * 1000).toISOString(),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
  });
  /** Stripe's message about the plan, as the route for messages keeps it. */
  const sync = () => store.updateOrgBilling(org.id, { id: `evt_${(events += 1)}`, type: "test" }, async () => billingOf());
  const fail = () => {
    if (stripeState.down) throw new Error("Stripe is down.");
  };
  const end: StripePlanEnd = {
    readSubscription: async (id) => (fail(), id === sub.id ? structuredClone(sub) : null),
    setEnd: async (_subscription, on) => {
      fail();
      if (on && sub.schedule) {
        sub.schedule = null;
        stripeState.released += 1;
      }
      sub.cancel_at_period_end = on;
      if (on) sub.metadata[ENDED_BY_DELETE] = "1";
      else delete sub.metadata[ENDED_BY_DELETE];
    },
    cancelNow: async () => {
      fail();
      sub.status = "canceled";
    },
  };
  const stripe: StripeBilling = {
    createCustomer: async () => "cus_1",
    createCheckoutSession: async (input) => ({ id: "cs_1", url: "https://checkout.stripe.test/cs_1", expiresAt: input.expiresAt }),
    closeCheckoutSession: async (id) => (fail(), stripeState.closed.push(id), stripeState.checkout),
    createPortalSession: async () => "https://billing.stripe.test/p/session",
  };
  const app = createApp({
    stage: "dev",
    region: "ap-southeast-2",
    store,
    webAppUrl: "https://app.example.test",
    verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
    webClientId: "web",
    billing: options.sells === false ? undefined : { stripe, end },
    billingLock: true,
  });
  const call = (method: string, path: string, who = "owner", body: unknown = {}) =>
    app.request(`https://api.example.test${path.replaceAll(":orgId", org.id)}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${who}` },
      body: method === "GET" ? undefined : JSON.stringify(body),
    });
  if (options.status !== "none") await sync();
  const remove = (slug = "fizz", who = "owner") => call("DELETE", "/v1/orgs/:orgId", who, { confirmSlug: slug });
  const isClosed = async () => (await store.listClosedOrgs("owner")).some((o) => o.id === org.id);
  return { store, org, sub, stripeState, sync, call, remove, isClosed, end };
}

describe("the plan of a deleted workspace", () => {
  it("is set to end with the paid month, and is not ended at once", async () => {
    const t = await setup();
    expect((await t.remove()).status).toBe(200);
    expect(await t.isClosed()).toBe(true);
    expect(t.sub).toMatchObject({ status: "active", cancel_at_period_end: true });
    expect(t.sub.metadata[ENDED_BY_DELETE]).toBe("1");
  });

  it("ends with the free trial too, so the trial charges nothing", async () => {
    const t = await setup({ status: "trialing" });
    expect((await t.remove()).status).toBe(200);
    expect(t.sub).toMatchObject({ status: "trialing", cancel_at_period_end: true });
  });

  it("leaves an Owner's cancel_at end unmarked so a restore does not undo it", async () => {
    const t = await setup({ status: "trialing" });
    t.sub.cancel_at = 1_799_846_356;
    expect((await t.remove()).status).toBe(200);
    expect(t.sub.metadata[ENDED_BY_DELETE]).toBeUndefined();
    expect(t.sub.cancel_at_period_end).toBe(false);
    expect(t.sub.cancel_at).toBe(1_799_846_356);
  });

  it("lets go of a change that waits, which Stripe would refuse the end for", async () => {
    const t = await setup();
    t.sub.schedule = "sub_sched_1";
    expect((await t.remove()).status).toBe(200);
    expect(t.stripeState.released).toBe(1);
    expect(t.sub.cancel_at_period_end).toBe(true);
  });

  it("does not delete the workspace when Stripe cannot be told", async () => {
    const t = await setup();
    t.stripeState.down = true;
    const res = await t.remove();
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("try_again");
    expect(await t.isClosed()).toBe(false);
    expect(t.sub.cancel_at_period_end).toBe(false);
  });

  it("ends an open Checkout, so nobody pays for a workspace that is closed", async () => {
    const t = await setup({ status: "none" });
    expect((await t.call("POST", "/v1/orgs/:orgId/billing/checkout", "owner", { plan: "solo" })).status).toBe(200);
    expect((await t.remove()).status).toBe(200);
    expect(t.stripeState.closed).toEqual(["cs_1"]);
    expect(await t.isClosed()).toBe(true);
  });

  it("waits when a Checkout was paid a moment ago and its plan is on its way", async () => {
    const t = await setup({ status: "none" });
    await t.call("POST", "/v1/orgs/:orgId/billing/checkout", "owner", { plan: "solo" });
    t.stripeState.checkout = "complete";
    const res = await t.remove();
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("checkout_in_progress");
    expect(await t.isClosed()).toBe(false);
  });

  it("twice at the same moment keeps the end: the one that loses does not take it back", async () => {
    const t = await setup();
    const [a, b] = await Promise.all([t.remove(), t.remove()]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect(await t.isClosed()).toBe(true);
    expect(t.sub.cancel_at_period_end).toBe(true);
  });

  it("lets no Checkout start between the end of the plan and the close", async () => {
    const t = await setup({ status: "none" });
    const [gone, checkout] = await Promise.all([t.remove(), t.call("POST", "/v1/orgs/:orgId/billing/checkout", "owner", { plan: "solo" })]);
    expect(gone.status).toBe(200);
    // Either the Checkout came first and the delete ended it, or it came after and found no open workspace.
    if (checkout.status === 200) expect(t.stripeState.closed).toEqual(["cs_1"]);
    else expect(t.stripeState.closed).toEqual([]);
  });

  it("is untouched by a person who is not the Owner, and by a wrong name", async () => {
    const t = await setup();
    expect((await t.remove("fizz", "member")).status).toBe(403);
    expect((await t.remove("fizz", "stranger")).status).toBe(403);
    expect((await t.remove("wrong")).status).toBe(400);
    expect(await t.isClosed()).toBe(false);
    expect(t.sub.cancel_at_period_end).toBe(false);
    expect(t.sub.metadata[ENDED_BY_DELETE]).toBeUndefined();
  });

  it("leaves a subscription that is not this workspace's own", async () => {
    const t = await setup();
    t.sub.metadata.papa_org_id = "22222222-2222-4222-8222-222222222222";
    expect((await t.remove()).status).toBe(200);
    expect(t.sub.cancel_at_period_end).toBe(false);
    await endPlanOnRemoval({ end: t.end }, t.org.id, await t.store.getOrgBilling(t.org.id));
    expect(t.sub.status).toBe("active");
  });

  it("is deleted as before on a stage that does not sell", async () => {
    const t = await setup({ sells: false });
    expect((await t.remove()).status).toBe(200);
    expect(t.sub.cancel_at_period_end).toBe(false);
  });
});

describe("a restore", () => {
  it("before the paid month ends lets the plan carry on", async () => {
    const t = await setup();
    await t.remove();
    await t.sync();
    const res = await t.call("POST", "/v1/orgs/:orgId/restore");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { plan?: string }).plan).toBe("carries_on");
    expect(t.sub.cancel_at_period_end).toBe(false);
    expect(t.sub.metadata[ENDED_BY_DELETE]).toBeUndefined();
    await t.sync();
    const billing = (await (await t.call("GET", "/v1/orgs/:orgId/billing")).json()) as { readOnly: boolean };
    expect(billing.readOnly).toBe(false);
  });

  it("leaves an end the Owner chose before the delete", async () => {
    const t = await setup();
    t.sub.cancel_at_period_end = true;
    await t.sync();
    await t.remove();
    expect(t.sub.metadata[ENDED_BY_DELETE]).toBeUndefined();
    const res = await t.call("POST", "/v1/orgs/:orgId/restore");
    expect(((await res.json()) as { plan?: string }).plan).toBe("carries_on");
    expect(t.sub.cancel_at_period_end).toBe(true);
  });

  it("after the paid month ended brings the workspace back read-only", async () => {
    const t = await setup();
    await t.remove();
    // Stripe ended the plan at the end of the month and said so.
    t.sub.status = "canceled";
    await t.sync();
    const res = await t.call("POST", "/v1/orgs/:orgId/restore");
    expect(((await res.json()) as { plan?: string }).plan).toBe("ended");
    const billing = (await (await t.call("GET", "/v1/orgs/:orgId/billing")).json()) as { readOnly: boolean };
    expect(billing.readOnly).toBe(true);
    expect((await t.call("POST", "/v1/orgs/:orgId/brands", "owner", { name: "New", slug: "new" })).status).toBe(402);
  });

  it("comes back read-only when Stripe ended the plan and its message has not come yet", async () => {
    const t = await setup();
    await t.remove();
    t.sub.status = "canceled";
    const res = await t.call("POST", "/v1/orgs/:orgId/restore");
    expect(((await res.json()) as { plan?: string }).plan).toBe("ended");
    expect((await t.store.getOrgBilling(t.org.id))?.status).toBe("canceled");
    expect((await t.call("POST", "/v1/orgs/:orgId/brands", "owner", { name: "New", slug: "new" })).status).toBe(402);
  });

  it("at the same moment as a removal for good never leaves an open workspace with its plan ended", async () => {
    for (const order of [0, 1]) {
      const t = await setup();
      await t.remove();
      const acts = [() => t.call("POST", "/v1/orgs/:orgId/restore"), () => t.call("DELETE", "/v1/orgs/:orgId/closed", "owner", { confirmSlug: "fizz" })];
      const [first, second] = await Promise.all((order ? acts.reverse() : acts).map((act) => act()));
      const restored = (order ? second : first)!.status === 200;
      const removed = (order ? first : second)!.status === 200;
      expect(restored).not.toBe(removed);
      expect(t.sub.status).toBe(restored ? "active" : "canceled");
    }
  });

  it("still opens the workspace when Stripe cannot be reached, and says the plan still ends", async () => {
    const t = await setup();
    await t.remove();
    t.stripeState.down = true;
    const res = await t.call("POST", "/v1/orgs/:orgId/restore");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { plan?: string }).plan).toBe("ends");
    expect(await t.isClosed()).toBe(false);
    expect(t.sub.cancel_at_period_end).toBe(true);
  });

  it("says nothing of a plan for a workspace that never had one", async () => {
    const t = await setup({ status: "none" });
    await t.remove();
    expect(((await (await t.call("POST", "/v1/orgs/:orgId/restore")).json()) as { plan?: string }).plan).toBeUndefined();
  });
});

describe("a removal for good", () => {
  it("leaves a closed workspace restorable when the active plan service is unavailable", async () => {
    const t = await setup({ sells: false });
    expect((await t.remove()).status).toBe(200);
    const result = await t.call("DELETE", "/v1/orgs/:orgId/closed", "owner", { confirmSlug: "fizz" });
    expect(result.status).toBe(502);
    expect(await t.isClosed()).toBe(true);
    expect(await t.store.listOrgsPastKeep()).toEqual([]);
    expect((await t.call("POST", "/v1/orgs/:orgId/restore")).status).toBe(200);
  });

  it("by the Owner ends the plan at once", async () => {
    const t = await setup();
    await t.remove();
    const res = await t.call("DELETE", "/v1/orgs/:orgId/closed", "owner", { confirmSlug: "fizz" });
    expect(res.status).toBe(200);
    expect(t.sub.status).toBe("canceled");
  });

  it("does not happen when Stripe cannot be told, and not for a wrong name", async () => {
    const t = await setup();
    await t.remove();
    expect((await t.call("DELETE", "/v1/orgs/:orgId/closed", "owner", { confirmSlug: "wrong" })).status).toBe(400);
    expect(t.sub.status).toBe("active");
    t.stripeState.down = true;
    expect((await t.call("DELETE", "/v1/orgs/:orgId/closed", "owner", { confirmSlug: "fizz" })).status).toBe(502);
    expect(await t.isClosed()).toBe(true);
    expect(t.sub.status).toBe("active");
  });

  it("is refused to a person who is not its Owner, and the plan stays", async () => {
    const t = await setup();
    await t.remove();
    expect((await t.call("DELETE", "/v1/orgs/:orgId/closed", "member", { confirmSlug: "fizz" })).status).toBe(403);
    expect(t.sub.status).toBe("active");
  });

  it.each(["canceled", "incomplete_expired", "active"])("checks a %s subscription when Stripe is off", async (status) => {
    const t = await setup({ status });
    const check = async (id: string, plan?: OrgPlanStep<void>) => {
      await plan?.({ billing: await t.store.getOrgBilling(id), setup: null });
      return true;
    };
    const result = removeExpiredOrgs({ store: {
      listOrgsPastKeep: async () => [t.org.id],
      collectOrgMediaKeys: async () => [],
      endExpiredOrgPlan: check,
      removeExpiredOrg: check,
    } });
    if (status === "active") await expect(result).rejects.toThrow("Plan service unavailable");
    else expect(await result).toBe(1);
  });

  it("after the 30 days ends the plan first, and keeps the workspace when Stripe cannot be told", async () => {
    const t = await setup();
    const order: string[] = [];
    const deps = {
      store: {
        listOrgsPastKeep: async () => [t.org.id],
        collectOrgMediaKeys: async () => [],
        endExpiredOrgPlan: async (orgId: string, plan: OrgPlanStep<void>) => {
          await plan({ billing: await t.store.getOrgBilling(orgId), setup: null });
          return true;
        },
        // As the store does it: the plan step runs under the lock, just before the records go.
        removeExpiredOrg: async (orgId: string, plan?: OrgPlanStep<void>) => {
          await plan?.({ billing: await t.store.getOrgBilling(orgId), setup: null });
          order.push("records");
          return true;
        },
      },
      endPlan: async (orgId: string, billing: OrgBillingRecord | null) => {
        await endPlanOnRemoval({ end: t.end }, orgId, billing);
        order.push("plan");
      },
    };
    t.stripeState.down = true;
    await expect(removeExpiredOrgs(deps)).rejects.toThrow();
    expect(order).toEqual([]);
    t.stripeState.down = false;
    expect(await removeExpiredOrgs(deps)).toBe(1);
    expect(order).toEqual(["plan", "plan", "records"]);
    expect(t.sub.status).toBe("canceled");
  });
});
