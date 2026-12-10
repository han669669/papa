import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore } from "../store/repository.js";
import { checkPlans, isPlanCheckEvent, PLAN_CHECK_EVERY_MS, PLAN_CHECK_REST_MS, samePlan } from "./plan-check.js";
import { billingFromSubscription, type StripeSubscription } from "./stripe.js";

/*
 * The ways the check can go wrong, each with a test below:
 * 1. It writes a plan that is right, or sounds the alarm for it.
 * 2. It misses a plan that differs: a state, a plan, a brand, a date, a change that waits.
 * 3. It checks a plan twice in a day, or one a message from Stripe has just written.
 * 4. It replaces a workspace's new plan with an old one, or misses a workspace whose first message never came.
 * 5. Stripe is down for one workspace, or no longer has the subscription.
 * 6. It gives a second free trial on one card.
 * 7. A check of one workspace by hand sounds the alarm.
 */

const T0 = Date.parse("2027-01-10T00:00:00.000Z");
const SEC = Math.floor(T0 / 1000);

function subscription(orgId: string, over: Partial<StripeSubscription> = {}): StripeSubscription {
  return {
    id: "sub_1",
    status: "active",
    customer: "cus_1",
    livemode: false,
    cancel_at_period_end: false,
    trial_end: null,
    metadata: { papa_org_id: orgId },
    items: { data: [{ quantity: 1, current_period_end: SEC + 30 * 86_400, price: { lookup_key: "papa_solo_monthly_usd" } }] },
    ...over,
  };
}

async function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const stripe = new Map<string, StripeSubscription>();
  const down = new Set<string>();
  const ended: string[] = [];
  const notes: string[] = [];
  let events = 0;
  /** Stripe has it and its message came. */
  const told = async (sub: StripeSubscription) => {
    stripe.set(sub.id, sub);
    const ours = billingFromSubscription(sub)!;
    await store.updateOrgBilling(ours.orgId, { id: `evt_${(events += 1)}`, type: "test" }, async () => ours.billing);
  };
  let cut = false;
  const check = (only?: string, listCut = false) => ((cut = listCut),
    checkPlans({
      store,
      live: false,
      only,
      note: (line) => notes.push(line),
      stripe: {
        fetchSubscription: async (id) => {
          if (down.has(id)) throw new Error("stripe is down");
          return stripe.get(id) ?? null;
        },
        endTrial: async (id) => {
          ended.push(id);
          stripe.set(id, { ...stripe.get(id)!, status: "active", trial_end: SEC });
        },
        listSubscriptionsSince: async () => ({ subscriptions: [...stripe.values()], cut }),
      },
    }));
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  return { store, org, stripe, down, ended, notes, told, check, later };
}

describe("the check of each plan against Stripe", () => {
  afterEach(() => vi.useRealTimers());

  it("leaves a plan that is right as it is, and checks it once in a day", async () => {
    const t = await setup();
    await t.told(subscription(t.org.id));
    // Stripe's message has just written it.
    expect(await t.check()).toMatchObject({ checked: 0, corrected: 0 });
    t.later(PLAN_CHECK_REST_MS + 1000);
    const before = await t.store.getOrgBilling(t.org.id);
    expect(await t.check()).toEqual({ checked: 1, corrected: 0, missing: 0, failed: 0, left: 0 });
    expect(await t.store.getOrgBilling(t.org.id)).toEqual(before);
    expect(t.notes).toEqual([]);
    t.later(PLAN_CHECK_EVERY_MS - 1000);
    expect((await t.check()).checked).toBe(0);
    t.later(2000);
    expect((await t.check()).checked).toBe(1);
  });

  it.each([
    ["the state", { status: "past_due" }, "status"],
    ["the end of the plan", { cancel_at_period_end: true }, "cancelAtPeriodEnd"],
    ["the plan", { items: { data: [{ quantity: 1, current_period_end: SEC + 30 * 86_400, price: { lookup_key: "papa_team_monthly_usd" } }] } }, "plan"],
    ["the paid month", { items: { data: [{ quantity: 1, current_period_end: SEC + 60 * 86_400, price: { lookup_key: "papa_solo_monthly_usd" } }] } }, "currentPeriodEnd"],
    [
      "an extra brand",
      {
        items: {
          data: [
            { quantity: 1, current_period_end: SEC + 30 * 86_400, price: { lookup_key: "papa_solo_monthly_usd" } },
            { quantity: 2, current_period_end: SEC + 30 * 86_400, price: { lookup_key: "papa_extra_brand_monthly_usd" } },
          ],
        },
      },
      "extraBrands",
    ],
    [
      "a change that waits",
      { schedule: { id: "sub_sched_1", status: "active", phases: [{ start_date: SEC + 30 * 86_400, items: [{ quantity: 1, price: { lookup_key: "papa_team_monthly_usd" } }] }] } },
      "pending",
    ],
  ] as Array<[string, Partial<StripeSubscription>, string]>)("corrects %s when its message never came, and says so once", async (_what, change, fields) => {
    const t = await setup();
    await t.told(subscription(t.org.id));
    t.stripe.set("sub_1", subscription(t.org.id, change));
    t.later(PLAN_CHECK_REST_MS + 1000);
    expect(await t.check()).toMatchObject({ checked: 1, corrected: 1, failed: 0 });
    // The line names the workspace and the fields that differed, never a value.
    expect(t.notes).toEqual([`plan_check_corrected ${t.org.id} ${fields}`]);
    const kept = await t.store.getOrgBilling(t.org.id);
    expect(samePlan(kept, billingFromSubscription(t.stripe.get("sub_1")!)!.billing)).toBe(true);
    t.later(PLAN_CHECK_EVERY_MS + 1000);
    expect(await t.check()).toMatchObject({ checked: 1, corrected: 0 });
  });

  it("owes the Owner the email of the change it found", async () => {
    const t = await setup();
    await t.told(subscription(t.org.id));
    t.stripe.set("sub_1", subscription(t.org.id, { status: "past_due" }));
    t.later(PLAN_CHECK_REST_MS + 1000);
    await t.check();
    expect(await t.store.listPlanMailsDue()).toHaveLength(1);
  });

  it("looks at 200 workspaces a run at most, of both parts together", async () => {
    const t = await setup();
    for (let i = 0; i < 205; i += 1) t.stripe.set(`sub_${i}`, subscription(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, { id: `sub_${i}` }));
    const seen = vi.spyOn(t.store, "getOrgBilling");
    await t.check();
    expect(seen).toHaveBeenCalledTimes(200);
  });

  it("checks a cancelled plan once, and not again", async () => {
    const t = await setup();
    await t.told(subscription(t.org.id));
    t.stripe.set("sub_1", subscription(t.org.id, { status: "canceled" }));
    t.later(PLAN_CHECK_REST_MS + 1000);
    expect(await t.check()).toMatchObject({ checked: 1, corrected: 1 });
    t.later(PLAN_CHECK_EVERY_MS + 1000);
    expect((await t.check()).checked).toBe(0);
    // Ended for good (`incomplete_expired`) when its message came: the check looks once, finds it right, and not again.
    await t.told(subscription(t.org.id, { status: "incomplete_expired" }));
    t.later(PLAN_CHECK_REST_MS + 1000);
    expect(await t.check()).toMatchObject({ checked: 1, corrected: 0 });
    t.later(PLAN_CHECK_EVERY_MS + 1000);
    expect((await t.check()).checked).toBe(0);
  });

  it("finds the plan of a workspace whose first message never came, and of one whose old plan had ended", async () => {
    const t = await setup();
    t.stripe.set("sub_1", subscription(t.org.id));
    expect(await t.check()).toMatchObject({ checked: 0, corrected: 1 });
    expect((await t.store.getOrgBilling(t.org.id))?.stripeSubscriptionId).toBe("sub_1");
    // The plan ends, with its message. A new one starts at Stripe and its message never comes.
    await t.told(subscription(t.org.id, { status: "canceled" }));
    t.stripe.set("sub_2", subscription(t.org.id, { id: "sub_2" }));
    expect(await t.check()).toMatchObject({ corrected: 1 });
    expect(await t.store.getOrgBilling(t.org.id)).toMatchObject({ stripeSubscriptionId: "sub_2", status: "active" });
  });

  it("never replaces a plan that is on with another subscription, new or old", async () => {
    const t = await setup();
    await t.told(subscription(t.org.id, { id: "sub_2" }));
    t.stripe.set("sub_1", subscription(t.org.id, { status: "canceled" }));
    t.stripe.set("sub_3", subscription(t.org.id, { id: "sub_3" }));
    t.later(PLAN_CHECK_REST_MS + 1000);
    expect(await t.check()).toMatchObject({ checked: 1, corrected: 0 });
    expect((await t.store.getOrgBilling(t.org.id))?.stripeSubscriptionId).toBe("sub_2");
    expect(t.notes).toEqual([]);
  });

  it("leaves out a subscription of the other mode, of no workspace, and of a workspace that does not exist", async () => {
    const t = await setup();
    t.stripe.set("sub_1", subscription(t.org.id, { livemode: true }));
    t.stripe.set("sub_2", subscription(t.org.id, { id: "sub_2", metadata: {} }));
    t.stripe.set("sub_3", subscription("00000000-0000-4000-8000-000000000000", { id: "sub_3" }));
    expect(await t.check()).toMatchObject({ corrected: 0, failed: 0 });
    expect(await t.store.getOrgBilling(t.org.id)).toBeNull();
  });

  it("goes on when Stripe is down for one workspace, and asks again the next hour", async () => {
    const t = await setup();
    const other = await t.store.createOrg("owner-2", "two@example.test", { name: "Pop", slug: "pop" });
    await t.told(subscription(t.org.id));
    await t.told(subscription(other.id, { id: "sub_2", customer: "cus_2" }));
    t.stripe.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", status: "past_due" }));
    t.down.add("sub_1");
    t.later(PLAN_CHECK_REST_MS + 1000);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await t.check()).toMatchObject({ checked: 1, corrected: 1, failed: 1 });
    t.down.clear();
    t.later(3_600_000);
    expect(await t.check()).toMatchObject({ checked: 1, corrected: 0, failed: 0 });
    // A list of Stripe that stopped before its end counts as a fault of the run.
    expect(await t.check(undefined, true)).toMatchObject({ checked: 0, failed: 1 });
    quiet.mockRestore();
  });

  it("says so when Stripe no longer has the subscription, and keeps the plan as it is", async () => {
    const t = await setup();
    await t.told(subscription(t.org.id));
    t.stripe.clear();
    t.later(PLAN_CHECK_REST_MS + 1000);
    expect(await t.check()).toMatchObject({ checked: 1, corrected: 0, missing: 1 });
    expect(t.notes).toEqual([`plan_check_missing ${t.org.id}`]);
    expect((await t.store.getOrgBilling(t.org.id))?.status).toBe("active");
  });

  it("ends a second free trial on one card, as a message would", async () => {
    const t = await setup();
    const other = await t.store.createOrg("owner-2", "two@example.test", { name: "Pop", slug: "pop" });
    const card = { default_payment_method: { card: { fingerprint: "fp_1" } } };
    await t.store.claimTrialCard({ subscriptionId: "sub_0", cardHash: (await import("./stripe.js")).trialCardHash(subscription(other.id, card))!, orgId: other.id });
    t.stripe.set("sub_1", subscription(t.org.id, { ...card, status: "trialing", trial_end: SEC + 30 * 86_400 }));
    expect(await t.check()).toMatchObject({ corrected: 1 });
    expect(t.ended).toEqual(["sub_1"]);
    expect((await t.store.getOrgBilling(t.org.id))?.status).toBe("active");
  });

  it("checks one workspace by hand at once, with another word in the log", async () => {
    const t = await setup();
    await t.told(subscription(t.org.id));
    t.stripe.set("sub_1", subscription(t.org.id, { status: "past_due" }));
    expect(await t.check(t.org.id)).toMatchObject({ checked: 1, corrected: 1 });
    expect(t.notes).toEqual([`plan_check_only ${t.org.id} status`]);
    expect(await t.check("00000000-0000-4000-8000-000000000000")).toMatchObject({ checked: 0, corrected: 0 });
  });

  it("stops by the clock and leaves the rest", async () => {
    const t = await setup();
    const other = await t.store.createOrg("owner-2", "two@example.test", { name: "Pop", slug: "pop" });
    await t.told(subscription(t.org.id));
    await t.told(subscription(other.id, { id: "sub_2", customer: "cus_2" }));
    t.later(PLAN_CHECK_REST_MS + 1000);
    let clock = 0;
    const count = await checkPlans({
      store: t.store,
      live: false,
      budgetMs: 35,
      now: () => Date.now() + (clock += 10),
      stripe: { fetchSubscription: async (id) => t.stripe.get(id) ?? null, endTrial: async () => {}, listSubscriptionsSince: async () => { throw new Error("not reached"); } },
    });
    expect(count).toMatchObject({ checked: 1, left: 1 });
  });

  it("knows its own event, and the migration gives the check a rule that only reads", () => {
    expect(isPlanCheckEvent({ planCheck: true })).toBe(true);
    expect(isPlanCheckEvent({ planCheck: true, only: "x" })).toBe(true);
    expect(isPlanCheckEvent({ planCheck: true, requestContext: {} })).toBe(false);
    expect(isPlanCheckEvent({ planMail: true })).toBe(false);
    const file = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../db/migrations/0031_plan_check.sql"), "utf8");
    expect(file).toMatch(/CREATE POLICY org_billing_plan_check_read ON org_billing\s+FOR SELECT/);
    expect(file).toContain("current_setting('app.plan_check', true) = 'on'");
    expect(file).not.toMatch(/GRANT|FOR (ALL|INSERT|UPDATE|DELETE)/);
  });
});
