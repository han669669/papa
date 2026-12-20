import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SSMClient } from "@aws-sdk/client-ssm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withStore } from "../db/test-store.js";
import { publicBilling } from "./checkout.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, PgPapaStore } from "../store/repository.js";
import { checkPlans, isPlanCheckEvent, PLAN_CHECK_EVERY_MS, PLAN_CHECK_REST_MS, samePlan } from "./plan-check.js";
import { createSecretReader } from "./secrets.js";
import {
  billingFromSubscription, createStripeDisputeLister, createStripeSubscriptionLister, createStripeSubscriptionReader,
  createStripeTrialEnder, type StripeDispute, type StripeSubscription,
} from "./stripe.js";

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
        listDisputesSince: async () => ({ disputes: [], cut: false }),
        fetchDispute: async () => null,
      },
    }));
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  return { store, org, stripe, down, ended, notes, told, check, later };
}

describe("hourly reconciliation in Postgres", () => {
  it("refreshes the exact cancellation date without changing the paid month, then clears it on reactivation", async () => {
    await withStore(async (store) => {
      const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
      const old = billingFromSubscription(subscription(org.id, { cancel_at_period_end: true }))!.billing;
      await store.updateOrgBilling(org.id, null, async () => old);
      const sub = subscription(org.id, { cancel_at: SEC + 100 });
      const check = () => checkPlans({
        store, live: false, only: org.id, note: () => {},
        stripe: {
          fetchSubscription: async () => sub, endTrial: async () => {},
          listSubscriptionsSince: async () => { throw new Error("unexpected scan"); },
          listDisputesSince: async () => { throw new Error("unexpected scan"); },
          fetchDispute: async () => null,
        },
      });
      expect(await check()).toMatchObject({ corrected: 1, failed: 0 });
      expect(publicBilling(await store.getOrgBilling(org.id))).toMatchObject({
        cancelAtPeriodEnd: true, cancelAt: new Date(T0 + 100_000).toISOString(), currentPeriodEnd: old.currentPeriodEnd,
      });
      expect(await check()).toMatchObject({ corrected: 0 });
      sub.cancel_at = null;
      expect(await check()).toMatchObject({ corrected: 1 });
      expect(await store.getOrgBilling(org.id)).toMatchObject({ cancelAt: null, cancelAtPeriodEnd: false });
      expect(await store.listPlanMailsDue()).toEqual([]);
    });
  });

  it("recovers missed disputes independently of plan age, verifies ownership, and clears only confirmed closures", async () => {
    await withStore(async (store, pg) => {
      const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
      const sub = subscription(org.id);
      await store.updateOrgBilling(org.id, null, async () => billingFromSubscription(sub)!.billing);
      const notes: string[] = [];
      const make = (id: string, customer = "cus_1"): StripeDispute => ({
        id, livemode: false, status: "needs_response", created: Math.floor(Date.now() / 1000),
        charge: { customer: { id: customer, metadata: { papa_org_id: org.id } } },
      });
      const first = make("du_first");
      const second = make("du_second");
      const wrong = make("du_wrong", "cus_another");
      const cases = new Map([first, second, wrong].map((d) => [d.id, d]));
      let listed = [first, wrong];
      let down = false;
      const check = () => checkPlans({
        store, live: false, note: (line) => notes.push(line),
        stripe: {
          fetchSubscription: async () => sub, endTrial: async () => {},
          listSubscriptionsSince: async () => ({ subscriptions: [], cut: false }),
          listDisputesSince: async () => ({
            disputes: listed.map(({ id }) => ({ orgId: org.id, id, livemode: false })), cut: false,
          }),
          fetchDispute: async (id) => {
            if (down) throw new Error("private@example.test du_first cus_1");
            return cases.get(id) ?? null;
          },
        },
      });
      expect(await check()).toMatchObject({ checked: 0, corrected: 1, failed: 0 });
      const before = await store.getOrgBilling(org.id);
      expect(before?.openDisputes).toEqual([first.id]);
      expect(await check()).toMatchObject({ corrected: 0, failed: 0 });
      expect(await store.getOrgBilling(org.id)).toEqual(before);
      expect(await store.listPlanMailsDue()).toHaveLength(1);
      expect((await pg.query("SELECT * FROM org_billing")).rows).toEqual([]);

      // The last hold must survive a failure to verify its replacement.
      first.status = "won";
      listed = [second];
      cases.delete(second.id);
      expect(await check()).toMatchObject({ corrected: 0, failed: 1 });
      expect((await store.getOrgBilling(org.id))?.openDisputes).toEqual([first.id]);
      cases.set(second.id, second);
      first.status = "under_review";
      first.created = Math.floor(Date.now() / 1000) - 3 * 86_400;
      expect(await check()).toMatchObject({ corrected: 1, failed: 0 });
      expect(notes).toContain(`plan_check_stale_dispute ${org.id} open`);
      expect(await store.listPlanMailsDue()).toHaveLength(2);
      // An old case may be absent from discovery or have no matching customer after deletion.
      listed = [];
      first.status = "lost";
      first.charge = { customer: { deleted: true } };
      expect(await check()).toMatchObject({ corrected: 1, failed: 0 });
      expect((await store.getOrgBilling(org.id))?.openDisputes).toEqual([second.id]);
      down = true;
      expect(await check()).toMatchObject({ corrected: 0, failed: 1 });
      expect(notes).toContain(`plan_check_stale_dispute ${org.id} unverified`);
      down = false;
      second.status = "won";
      second.livemode = true;
      expect(await check()).toMatchObject({ corrected: 0, failed: 1 });
      expect((await store.getOrgBilling(org.id))?.openDisputes).toEqual([second.id]);
      second.livemode = false;
      expect(await check()).toMatchObject({ corrected: 1, failed: 0 });
      expect((await store.getOrgBilling(org.id))?.openDisputes).toEqual([]);
      expect(await check()).toMatchObject({ corrected: 0, failed: 0 });
      expect(notes.join(" ")).not.toMatch(/du_|cus_|private|@/);
    });
  });

  it.each([3500, 5000])("finishes both Stripe lists after a %i ms store read and a cold key lookup", async (storeMs) => {
    const t = await setup();
    const due = vi.spyOn(t.store, "listPlansToCheck");
    vi.spyOn(t.store, "listOpenDisputes").mockImplementation(async () => {
      t.later(storeMs);
      return [];
    });
    const list = vi.fn(createStripeDisputeLister(async () => {
      // The two parallel lookups finish at the same time.
      vi.setSystemTime(T0 + storeMs + 5000);
      return "test";
    }));
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ has_more: false, data: [] }));
    const subscriptions = vi.fn(async () => ({ subscriptions: [], cut: false }));
    try {
      const count = await checkPlans({
        store: t.store, live: false, note: (line) => t.notes.push(line),
        stripe: {
          listDisputesSince: list, fetchDispute: async () => null,
          fetchSubscription: async () => null, endTrial: async () => {},
          listSubscriptionsSince: subscriptions,
        },
      });
      expect(count.failed).toBe(0);
      expect(t.notes).not.toContain("plan_check_dispute_list_cut");
      expect(list).toHaveBeenCalledTimes(2);
      expect(due).toHaveBeenCalledBefore(list);
      for (const [, deadline] of list.mock.calls) expect(deadline - Date.now()).toBeGreaterThanOrEqual(1000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(subscriptions).toHaveBeenCalledOnce();
    } finally {
      fetch.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([16_000, 20_000])("finishes all Stripe lists during a %i ms Aurora wake and reconciles afterwards", async (wakeMs) => {
    const t = await setup();
    const sub = subscription(t.org.id);
    await t.told(sub);
    await t.store.setOrgDispute(t.org.id, null, async () => ({ id: "du_open", open: true }));
    const missed = await t.store.createOrg("owner-2", "two@example.test", { name: "Pop", slug: "pop" });
    const newSub = subscription(missed.id, { id: "sub_2", customer: "cus_2" });
    // setup() replaces only Date. Use one clock for both the store delay and Stripe deadlines.
    vi.useRealTimers();
    vi.useFakeTimers({ now: T0 + PLAN_CHECK_REST_MS + 1000, toFake: ["Date", "setTimeout", "clearTimeout"] });
    const awake = new Promise<void>((resolve) => setTimeout(resolve, wakeMs));
    const plans = vi.spyOn(t.store, "listPlansToCheck").mockImplementation(async () => {
      await awake;
      return [{ orgId: t.org.id, subscriptionId: sub.id }];
    });
    const stored = vi.spyOn(t.store, "listOpenDisputes").mockImplementation(async () => {
      await awake;
      return [{ orgId: t.org.id, ids: ["du_open"] }];
    });
    const key = async () => "test";
    const disputes = vi.fn(createStripeDisputeLister(key));
    const subscriptions = vi.fn(createStripeSubscriptionLister(key));
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      Response.json({ has_more: false, data: String(url).includes("/subscriptions?") ? [newSub] : [] }));
    try {
      const run = checkPlans({
        store: t.store, live: false, note: (line) => t.notes.push(line),
        stripe: {
          listDisputesSince: disputes,
          listSubscriptionsSince: subscriptions,
          fetchDispute: async (id) => ({ id, livemode: false, status: "won" }),
          fetchSubscription: async (id) => id === sub.id ? sub : newSub,
          endTrial: async () => {},
        },
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(plans).toHaveBeenCalledOnce();
      expect(stored).toHaveBeenCalledOnce();
      expect(disputes.mock.settledResults).toMatchObject([
        { type: "fulfilled", value: { cut: false } },
        { type: "fulfilled", value: { cut: false } },
      ]);
      expect(subscriptions.mock.settledResults).toMatchObject([{ type: "fulfilled", value: { cut: false } }]);
      await vi.advanceTimersByTimeAsync(wakeMs - 1000);
      expect(await run).toEqual({ checked: 1, corrected: 2, failed: 0, missing: 0, left: 0 });
      expect((await t.store.getOrgBilling(t.org.id))?.openDisputes).toEqual([]);
      expect((await t.store.getOrgBilling(missed.id))?.stripeSubscriptionId).toBe(newSub.id);
    } finally {
      fetch.mockRestore();
      vi.useRealTimers();
    }
  });

  it("covers all 180 days in UTC partitions even if the recent list hits its page cap", async () => {
    const t = await setup();
    const day = 86_400_000;
    let previous = T0;
    for (let hour = 0; hour < 24; hour++) {
      const list = vi.fn(async (_since: number, _deadline: number, before?: number) => ({ disputes: [], cut: before === undefined }));
      const count = await checkPlans({
        store: t.store, live: false, note: (line) => t.notes.push(line),
        stripe: {
          listDisputesSince: list, fetchDispute: async () => null,
          fetchSubscription: async () => null, endTrial: async () => {},
          listSubscriptionsSince: async () => ({ subscriptions: [], cut: false }),
        },
      });
      expect(count.failed).toBe(1);
      expect(list.mock.calls[0]![0]).toBe(Date.now() - 3 * day);
      const [since, , before] = list.mock.calls[1]!;
      expect(before).toBe(previous);
      expect(since).toBeLessThan(previous);
      previous = since;
      t.later(3_600_000);
    }
    expect(previous).toBe(T0 - 180 * day);
  });

  it("rotates one workspace's stored cases when the direct read limit is reached", async () => {
    const t = await setup();
    await t.told(subscription(t.org.id));
    const ids = Array.from({ length: 201 }, (_, i) => `du_${i}`);
    for (const id of ids) await t.store.setOrgDispute(t.org.id, null, async () => ({ id, open: true }));
    const seen = new Set<string>();
    const check = () => checkPlans({
      store: t.store, live: false, note: (line) => t.notes.push(line),
      stripe: {
        listDisputesSince: async () => ({ disputes: [], cut: false }),
        fetchDispute: async (id) => {
          seen.add(id);
          return { id, livemode: false, status: "under_review", charge: { customer: { id: "cus_1", metadata: { papa_org_id: t.org.id } } } };
        },
        fetchSubscription: async () => null, endTrial: async () => {},
        listSubscriptionsSince: async () => ({ subscriptions: [], cut: false }),
      },
    });
    expect(await check()).toMatchObject({ failed: 1, corrected: 0 });
    expect(t.notes).toContain("plan_check_dispute_scan_cut");
    expect(seen.size).toBe(200);
    t.later(3_600_000);
    await check();
    expect(seen).toEqual(new Set(ids));
  });

  it("reports malformed Stripe cursors as incomplete for both resources", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ has_more: true, data: [] }));
    try {
      const deadline = Date.now() + 5000;
      expect(await createStripeSubscriptionLister(async () => "test")(T0, deadline)).toEqual({ subscriptions: [], cut: true });
      expect(await createStripeDisputeLister(async () => "test")(T0, deadline)).toEqual({ disputes: [], cut: true });
    } finally {
      fetch.mockRestore();
    }
  });

  it("pages Stripe's expanded disputes and retains only matched open references", async () => {
    const orgId = "00000000-0000-4000-8000-000000000012";
    const open = { id: "du_A", livemode: false, status: "needs_response", charge: { customer: { id: "cus_1", metadata: { papa_org_id: orgId } } } };
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ has_more: true, data: [open, { ...open, id: "du_B", status: "won" }] }))
      .mockResolvedValueOnce(Response.json({ has_more: false, data: [{ ...open, status: "warning_needs_response" }, { ...open, charge: null }] }));
    try {
      const key = vi.fn(async () => "test");
      const list = createStripeDisputeLister(key);
      expect(await list(T0, Date.now() + 5000, T0 + 60_000)).toEqual({ disputes: [{ orgId, id: open.id, livemode: false }], cut: false });
      const query = new URL(String(fetch.mock.calls[1]![0])).searchParams;
      expect(query.get("starting_after")).toBe("du_B");
      expect(query.get("expand[]")).toBe("data.charge.customer");
      expect(query.get("created[gte]")).toBe(String(SEC));
      expect(query.get("created[lt]")).toBe(String(SEC + 60));
      expect(await list(T0, Date.now())).toEqual({ disputes: [], cut: true });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(key).toHaveBeenCalledOnce();
    } finally {
      fetch.mockRestore();
    }
  });

  it("cuts a list if the key lookup leaves too little time for the first page", async () => {
    const t = await setup();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ has_more: false, data: [] }));
    try {
      const list = createStripeDisputeLister(async () => {
        t.later(2600);
        return "test";
      });
      expect(await list(T0, T0 + 3000)).toEqual({ disputes: [], cut: true });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bounds the cold AWS key lookup and uses only the remaining time for Stripe", async () => {
    const t = await setup();
    const key = createSecretReader({ region: "ap-southeast-2", secretName: "test" });
    const send = vi.spyOn(SSMClient.prototype, "send").mockImplementation(async () => {
      t.later(3500);
      return { Parameter: { Value: "test" } };
    });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(subscription(t.org.id)));
    try {
      await createStripeSubscriptionReader(key, T0 + 5000)("sub_1");
      expect(timeout.mock.calls).toEqual([[5000], [1500]]);
      expect(send).toHaveBeenCalledWith(expect.anything(), { abortSignal: timeout.mock.results[0]!.value });
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      fetch.mockRestore();
      timeout.mockRestore();
      send.mockRestore();
      vi.useRealTimers();
    }
  });

  it("bounds consecutive subscription reads and a repeat trial by the same deadline", async () => {
    const t = await setup();
    const key = async () => "test";
    const read = createStripeSubscriptionReader(key, T0 + 12_000);
    const end = createStripeTrialEnder(key, T0 + 12_000);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(subscription(t.org.id)));
    try {
      await read("sub_1");
      t.later(9000);
      await read("sub_1");
      t.later(2000);
      await end("sub_1");
      t.later(1000);
      await expect(read("sub_1")).rejects.toThrow("deadline");
      expect(timeout.mock.calls).toEqual([[10_000], [3000], [1000]]);
      expect(fetch).toHaveBeenCalledTimes(3);
    } finally {
      fetch.mockRestore();
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });
});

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
    ["a flexible plan end", { cancel_at: SEC + 60 }, "cancelAtPeriodEnd,cancelAt"],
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
    const seen = vi.spyOn(t.store, "updateOrgBilling");
    const res = await t.check();
    expect(seen).toHaveBeenCalledTimes(200);
    expect(res.left).toBe(5);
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

  it("still checks due plans when the stored disputes and the subscription list both fail", async () => {
    const t = await setup();
    const sub = subscription(t.org.id);
    await t.told(sub);
    t.later(PLAN_CHECK_REST_MS + 1000);
    vi.spyOn(t.store, "listOpenDisputes").mockRejectedValue(new Error("store unavailable"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const count = await checkPlans({
        store: t.store, live: false, note: (line) => t.notes.push(line),
        stripe: {
          fetchSubscription: async () => sub,
          endTrial: async () => {},
          listDisputesSince: async () => ({ disputes: [], cut: false }),
          fetchDispute: async () => null,
          listSubscriptionsSince: async () => { throw new Error("Stripe unavailable"); },
        },
      });
      expect(count).toMatchObject({ checked: 1, failed: 2, left: 0 });
      expect(t.notes).toContain("plan_check_dispute_store_failed");
      expect(error).toHaveBeenCalledWith("plan_check_list_failed Error");
    } finally {
      error.mockRestore();
    }
  });

  it("runs without a webhook secret and leaves ten seconds for writes after a late subscription read", async () => {
    const t = await setup();
    for (const name of ["DB_CLUSTER_ARN", "DB_SECRET_ARN", "BYOK_KMS_KEY_ARN", "STRIPE_SECRET_KEY_NAME"]) {
      vi.stubEnv(name, "test");
    }
    vi.stubEnv("STRIPE_WEBHOOK_SECRET_NAME", undefined);
    try {
      const { handler } = await import("../lambda.js");
      vi.spyOn(PgPapaStore.prototype, "listPlansToCheck").mockResolvedValue([{ orgId: t.org.id, subscriptionId: "sub_1" }]);
      vi.spyOn(PgPapaStore.prototype, "listOpenDisputes").mockResolvedValue([]);
      const marked = vi.spyOn(PgPapaStore.prototype, "markPlanChecked").mockResolvedValue(undefined);
      vi.spyOn(SSMClient.prototype, "send").mockImplementation(async () => ({ Parameter: { Value: "test" } }));
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        if (String(url).includes("/subscriptions/sub_1")) return new Response(null, { status: 404 });
        // Once all three list requests have started, only 16s remain in the invocation.
        if (fetch.mock.calls.length === 3) t.later(20_000);
        return Response.json({ has_more: false, data: [] });
      });
      await handler(
        { planCheck: true } as unknown as Parameters<typeof handler>[0],
        { getRemainingTimeInMillis: () => 36_000 } as Parameters<typeof handler>[1],
      );
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(timeout).toHaveBeenLastCalledWith(6000);
      expect(marked).toHaveBeenCalledWith(t.org.id);
      expect(log).toHaveBeenCalledWith("plan_check checked 1 changed 0 gone 1 failed 0 left 0");
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  it("stops by the clock and leaves the rest", async () => {
    const t = await setup();
    const other = await t.store.createOrg("owner-2", "two@example.test", { name: "Pop", slug: "pop" });
    await t.told(subscription(t.org.id));
    await t.told(subscription(other.id, { id: "sub_2", customer: "cus_2" }));
    t.later(PLAN_CHECK_REST_MS + 1000);
    const count = await checkPlans({
      store: t.store,
      live: false,
      budgetMs: 35,
      stripe: {
        fetchSubscription: async (id) => {
          // The first workspace consumes the budget, regardless of how often the clock is read.
          t.later(35);
          return t.stripe.get(id) ?? null;
        },
        endTrial: async () => {},
        listDisputesSince: async () => ({ disputes: [], cut: false }),
        fetchDispute: async () => null,
        listSubscriptionsSince: async () => ({ subscriptions: [], cut: false }),
      },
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
