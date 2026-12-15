import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { withStore } from "../db/test-store.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type PgPapaStore } from "../store/repository.js";
import { createStripePlanChange, directionOf, type StripePlanChange, type Target } from "./change.js";
import type { StripeBilling } from "./checkout.js";
import { billingFromSubscription, subscriptionIdOf, type StripeSubscription } from "./stripe.js";

/*
 * The ways a change of plan can go wrong, each with a test below:
 * 1. A person who is not the Owner, or an Owner on a device that is not proved, changes the plan.
 * 2. The Owner is charged another amount than the one shown.
 * 3. Two presses charge twice.
 * 4. The card is refused and the plan changes all the same.
 * 5. Less is taken away at once, or more waits for the end of the month.
 * 6. The subscription Papa. keeps belongs to another workspace at Stripe.
 * 7. A Stripe id leaks in an answer.
 * 8. The switch is off.
 * 9. A second change on top of one that waits; an undo with nothing to undo.
 * 10. An amount that was shown long ago is used.
 * 11. Stripe fails: Papa. says the change was made, or keeps a state Stripe does not have.
 * 12. Stripe's account and subscription defaults differ, or a method changes at the same price.
 * 13. Stripe needs authentication or refuses payment. No extra brands or raw errors may escape.
 */

const NOW = 1_800_000_000_000;
const PERIOD_END = NOW / 1000 + 20 * 86_400;
const USD: Record<string, number> = { papa_solo_monthly_usd: 4900, papa_team_monthly_usd: 12900, papa_agency_monthly_usd: 29900, papa_extra_brand_monthly_usd: 2500 };
const keyOfPlan = (plan: string) => `papa_${plan}_monthly_usd`;

function subscription(orgId: string, over: Partial<StripeSubscription> = {}, plan = "solo", extraBrands = 0): StripeSubscription {
  const line = (id: string, key: string, quantity: number) => ({ id, quantity, current_period_end: PERIOD_END, price: { lookup_key: key } });
  return {
    id: "sub_1",
    status: "active",
    customer: "cus_1",
    livemode: false,
    cancel_at_period_end: false,
    trial_end: null,
    metadata: { papa_org_id: orgId },
    items: { data: [line("si_plan", keyOfPlan(plan), 1), ...(extraBrands ? [line("si_extra", "papa_extra_brand_monthly_usd", extraBrands)] : [])] },
    schedule: null,
    ...over,
  };
}

/** Stripe, as far as a change of plan needs it. */
function fakeStripe() {
  const subs = new Map<string, StripeSubscription>();
  const calls: Array<{ what: string; target?: Target; prorationDate?: number; endTrial?: boolean }> = [];
  const keys: string[] = [];
  const done = new Set<string>();
  const state = { declined: false, down: false, readsLeft: Infinity, extraCharge: 0, answerLost: false };
  const monthly = (t: Target) => USD[keyOfPlan(t.plan)]! + t.extraBrands * 2500;
  const targetOf = (s: StripeSubscription): Target => {
    const read = billingFromSubscription(s)!.billing;
    return { plan: read.plan, extraBrands: read.extraBrands };
  };
  const stripe: StripePlanChange = {
    async readSubscription(id) {
      if (state.down || state.readsLeft-- <= 0) throw new Error("Stripe is down");
      return subs.get(id) ?? null;
    },
    async preview({ subscription: s, target, when, prorationDate, endTrial }) {
      calls.push({ what: "preview", target, prorationDate, endTrial });
      if (state.down) throw new Error("Stripe is down");
      const amount = when === "period_end" || endTrial ? monthly(target) : monthly(target) - monthly(targetOf(s));
      return { amount: amount + state.extraCharge, subtotal: amount, tax: state.extraCharge, currency: "usd" };
    },
    async paymentMethod() {
      return { identity: "pm_test", display: { type: "card", brand: "visa", last4: "4242" }, differentDefault: false };
    },
    async changeNow({ subscription: s, target, prorationDate, endTrial, idempotencyKey }) {
      calls.push({ what: "now", target, prorationDate, endTrial });
      keys.push(idempotencyKey);
      if (state.down) throw new Error("Stripe is down");
      if (state.declined) return "payment_failed";
      // As Stripe does: one change for one key.
      if (done.has(idempotencyKey)) return "done";
      done.add(idempotencyKey);
      subs.set(s.id, subscription(s.metadata.papa_org_id!, { id: s.id, status: "active", trial_end: endTrial ? NOW / 1000 : s.trial_end }, target.plan, target.extraBrands));
      // Stripe made the change and its answer never came.
      if (state.answerLost) throw new Error("timeout");
      return "done";
    },
    async changeAtPeriodEnd({ subscription: s, target, idempotencyKey }) {
      calls.push({ what: "period_end", target });
      keys.push(idempotencyKey);
      if (state.down) throw new Error("Stripe is down");
      const items = [{ quantity: 1, price: { lookup_key: keyOfPlan(target.plan) } }, ...(target.extraBrands ? [{ quantity: target.extraBrands, price: { lookup_key: "papa_extra_brand_monthly_usd" } }] : [])];
      subs.set(s.id, { ...s, schedule: { id: "sub_sched_1", status: "active", phases: [{ start_date: PERIOD_END - 30 * 86_400, items: [] }, { start_date: PERIOD_END, items }] } });
      if (state.answerLost) throw new Error("timeout");
    },
    async undoPending(scheduleId) {
      calls.push({ what: `undo ${scheduleId}` });
      if (state.down) throw new Error("Stripe is down");
      for (const [id, s] of subs) if (typeof s.schedule === "object" && s.schedule?.id === scheduleId) subs.set(id, { ...s, schedule: null });
      if (state.answerLost) throw new Error("timeout");
    },
  };
  return { stripe, subs, calls, keys, state };
}

async function setup(options: { off?: boolean; plan?: string; extraBrands?: number; over?: Partial<StripeSubscription> } = {}, store: MemoryPapaStore | PgPapaStore = new MemoryPapaStore(createTestEnvelopeVault())) {
  const mails: Array<{ kind: string; code?: string }> = [];
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const other = await store.createOrg("stranger", "stranger@example.test", { name: "Pop", slug: "pop" });
  const fake = fakeStripe();
  const clock = { now: NOW };
  const app = createApp({
    stage: "dev",
    region: "ap-southeast-2",
    store,
    webAppUrl: "https://app.example.test",
    verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
    webClientId: "web",
    hasMfa: async () => false,
    mfaRecovery: { findUserSub: async () => null, switchOff: async () => undefined, findEmail: async () => "owner@example.test", signOutEverywhere: async () => undefined, lockOutStrangers: async () => true },
    sendMfaMail: async (mail) => {
      mails.push(mail as { kind: string; code?: string });
      return true;
    },
    billing: { stripe: {} as StripeBilling, change: options.off ? undefined : fake.stripe, now: () => clock.now },
  });
  const device: { token?: string } = {};
  const call = (path: string, who: string | null, body?: unknown, method = "POST") =>
    app.request(`https://api.example.test/v1/${path.startsWith("security/") ? "" : `orgs/${org.id}/`}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who}` } : {}), ...(device.token ? { "x-papa-device": device.token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const proveDevice = async () => {
    await call("security/email-code", "owner");
    const res = await call("security/email-code/verify", "owner", { code: mails.at(-1)!.code });
    device.token = ((await res.json()) as { deviceToken: string }).deviceToken;
  };
  /** Stripe has this subscription, and Papa. keeps it as Stripe's message would. */
  const have = async (s: StripeSubscription) => {
    fake.subs.set(s.id, s);
    await store.updateOrgBilling(org.id, { id: `evt_${Math.random()}`, type: "test" }, async () => billingFromSubscription(s)!.billing);
  };
  await have(subscription(org.id, options.over, options.plan, options.extraBrands));
  const preview = (target: Partial<Target>, who: string | null = "owner") => call("billing/change/preview", who, target);
  const shown = async (target: Target) => (await (await preview(target)).json()) as Seen & { at: string; endsTrial: boolean };
  const change = (target: Target, seen: Seen & { at?: string }, who: string | null = "owner") =>
    call("billing/change", who, { ...target, when: seen.when, amount: seen.amount, prorationDate: seen.prorationDate, paymentMethodToken: seen.paymentMethodToken, ...(seen.at ? { at: seen.at } : {}) });
  const kept = async () => (await store.getOrgBilling(org.id))!;
  const join = async (sub: string, role: "admin" | "member") => {
    const invite = await store.createInvite(org.id, "owner", { email: `${sub}@example.test`, role });
    if (typeof invite === "string") throw new Error("no invite");
    await store.acceptInvite(invite.rawToken, sub, `${sub}@example.test`);
  };
  return { store, org, other, call, proveDevice, have, preview, shown, change, kept, join, clock, ...fake };
}
type Seen = { when: string; amount: number; prorationDate: number; paymentMethodToken?: string | null };
const guess: Seen = { when: "now", amount: 8000, prorationDate: NOW / 1000 };
const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;
const team: Target = { plan: "team", extraBrands: 0 };

describe("directionOf", () => {
  it("says more, less, the same, or one of each", () => {
    const solo: Target = { plan: "solo", extraBrands: 1 };
    expect(directionOf(solo, solo)).toBe("same");
    expect(directionOf(solo, { plan: "team", extraBrands: 1 })).toBe("more");
    expect(directionOf(solo, { plan: "solo", extraBrands: 2 })).toBe("more");
    expect(directionOf(solo, { plan: "agency", extraBrands: 3 })).toBe("more");
    expect(directionOf(solo, { plan: "solo", extraBrands: 0 })).toBe("less");
    expect(directionOf({ plan: "agency", extraBrands: 2 }, { plan: "team", extraBrands: 2 })).toBe("less");
    expect(directionOf(solo, { plan: "team", extraBrands: 0 })).toBe("mixed");
    expect(directionOf({ plan: "team", extraBrands: 0 }, { plan: "solo", extraBrands: 1 })).toBe("mixed");
  });
});

describe("a change of plan", () => {
  it("shows the Owner Stripe's amount for more, charged now, and changes nothing", async () => {
    const t = await setup();
    const res = await t.preview({ plan: "team", extraBrands: 1 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      when: "now", amount: 12900 + 2500 - 4900, subtotal: 10500, tax: 0, currency: "usd",
      at: new Date(NOW).toISOString(), prorationDate: NOW / 1000, endsTrial: false,
      paymentMethod: { type: "card", brand: "visa", last4: "4242" },
      paymentMethodToken: expect.stringMatching(/^[a-f0-9]{64}$/), differentDefault: false,
    });
    expect((await t.kept()).plan).toBe("solo");
    expect(t.calls.map((c) => c.what)).toEqual(["preview"]);
  });

  it("makes the change for the amount shown, and the plan is right before Stripe's message comes", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown({ plan: "team", extraBrands: 2 });
    const res = await t.change({ plan: "team", extraBrands: 2 }, seen);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body).billing).toMatchObject({ plan: "team", extraBrands: 2, status: "active", pending: null });
    expect(body).not.toMatch(/cus_|sub_|si_/);
    expect(await t.kept()).toMatchObject({ plan: "team", extraBrands: 2 });
    // Stripe was asked each time for the moment of the preview.
    expect(t.calls.map((c) => [c.what, c.prorationDate])).toEqual([["preview", seen.prorationDate], ["preview", seen.prorationDate], ["now", seen.prorationDate]]);
  });

  it("is for the Owner only, and only on a device proved with the email code", async () => {
    const t = await setup();
    await t.join("admin", "admin");
    for (const who of [null, "admin", "stranger"]) {
      const status = who ? 403 : 401;
      expect((await t.preview(team, who)).status).toBe(status);
      expect((await t.change(team, guess, who)).status).toBe(status);
      expect((await t.call("billing/change/undo", who)).status).toBe(status);
    }
    const seen = await t.shown(team);
    const noCode = await t.change(team, seen);
    expect(noCode.status).toBe(403);
    expect(await errorOf(noCode)).toBe("email_code_required");
    expect((await t.call("billing/change/undo", "owner")).status).toBe(403);
    expect(t.calls.some((c) => c.what === "now")).toBe(false);
    expect((await t.kept()).plan).toBe("solo");
  });

  it("stops when Stripe's amount is no longer the one shown", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    t.state.extraCharge = 1;
    const res = await t.change(team, seen);
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("amount_changed");
    expect(await errorOf(await t.change(team, { ...seen, amount: seen.amount - 100 }))).toBe("amount_changed");
    expect(t.calls.some((c) => c.what === "now")).toBe(false);
  });

  it("refuses an amount shown more than 15 minutes ago, and one from the future", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    expect(await errorOf(await t.change(team, { ...seen, prorationDate: seen.prorationDate + 120 }))).toBe("preview_expired");
    t.clock.now = NOW + 16 * 60_000;
    expect(await errorOf(await t.change(team, seen))).toBe("preview_expired");
    expect(t.calls.some((c) => c.what === "now")).toBe(false);
  });

  it("two presses are one change to Stripe", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    const [a, b] = await Promise.all([t.change(team, seen), t.change(team, seen)]);
    // The second press finds the change made, and says so with no second change.
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(t.calls.filter((c) => c.what === "now")).toHaveLength(1);
    expect((await t.kept()).plan).toBe("team");
  });

  it("Stripe made the change and its answer was lost: Papa. finds the plan at Stripe and says the change is made", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    t.state.answerLost = true;
    const res = await t.change(team, seen);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { billing: unknown }).billing).toMatchObject({ plan: "team" });
    expect((await t.kept()).plan).toBe("team");
    // The same for a change that waits.
    const solo: Target = { plan: "solo", extraBrands: 0 };
    const less = await t.shown(solo);
    expect((await t.change(solo, less)).status).toBe(200);
    expect((await t.kept()).pending).toMatchObject({ plan: "solo" });
  });

  it("the answer was lost and Stripe cannot be read: the next press finds Stripe at the new plan and Papa. behind, and makes no second change", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    t.state.answerLost = true;
    // One read to judge; the read after the lost answer fails.
    t.state.readsLeft = 1;
    expect((await t.change(team, seen)).status).toBe(502);
    expect(t.subs.get("sub_1")!.items.data[0]!.price.lookup_key).toBe("papa_team_monthly_usd");
    expect((await t.kept()).plan).toBe("solo");
    t.state.readsLeft = Infinity;
    t.state.answerLost = false;
    const res = await t.change(team, seen);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { billing: unknown }).billing).toMatchObject({ plan: "team", status: "active" });
    expect((await t.kept()).plan).toBe("team");
    expect(t.calls.filter((c) => c.what === "now")).toHaveLength(1);
  });

  it("the change is made and the new state cannot be read: the answer shows no plan, and says Stripe's message brings it", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    t.state.readsLeft = 1;
    const res = await t.change(team, seen);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ confirming: true });
    expect(t.calls.filter((c) => c.what === "now")).toHaveLength(1);
  });

  it("stops a change that would start at another time than the one shown", async () => {
    const t = await setup({ plan: "team" });
    await t.proveDevice();
    const solo: Target = { plan: "solo", extraBrands: 0 };
    const seen = await t.shown(solo);
    // The amount is right, the start is not.
    expect(await errorOf(await t.change(solo, { ...seen, when: "now" }))).toBe("amount_changed");
    expect((await t.call("billing/change", "owner", { ...solo, ...seen, when: "soon" })).status).toBe(400);
    expect(t.calls.filter((c) => c.what !== "preview")).toEqual([]);
    expect((await t.kept()).pending).toBeNull();
  });

  it("a refused card leaves the plan as it was", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    t.state.declined = true;
    const res = await t.change(team, seen);
    expect(res.status).toBe(402);
    expect(await errorOf(res)).toBe("payment_failed");
    expect((await t.kept()).plan).toBe("solo");
  });

  it("refuses a downgrade when the renewal date rolled forward after preview", async () => {
    const t = await setup({ plan: "team" });
    await t.proveDevice();
    const solo: Target = { plan: "solo", extraBrands: 0 };
    const seen = await t.shown(solo);
    expect(seen.when).toBe("period_end");
    t.subs.set(
      "sub_1",
      subscription(
        t.org.id,
        {
          items: { data: [{ quantity: 1, current_period_end: PERIOD_END + 30 * 86_400, price: { lookup_key: "papa_team_monthly_usd" } }] },
        },
        "team",
      ),
    );
    const res = await t.call("billing/change", "owner", { ...solo, when: seen.when, amount: seen.amount, prorationDate: seen.prorationDate, at: seen.at });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("amount_changed");
  });

  it("more in the free trial ends the trial and charges the full month", async () => {
    const t = await setup({ over: { status: "trialing", trial_end: PERIOD_END } });
    await t.proveDevice();
    const seen = await t.shown(team);
    expect(seen).toMatchObject({ when: "now", amount: 12900, endsTrial: true });
    expect((await t.change(team, seen)).status).toBe(200);
    expect(t.calls.at(-1)).toMatchObject({ what: "now", endTrial: true });
    expect(await t.kept()).toMatchObject({ plan: "team", status: "active" });
  });

  it("owes the Owner one email for a change made at once, none when Stripe's message repeats it, and none for a change that waits", async () => {
    const t = await setup();
    await t.proveDevice();
    const target: Target = { plan: "team", extraBrands: 2 };
    expect((await t.change(target, await t.shown(target))).status).toBe(200);
    const due = await t.store.listPlanMailsDue();
    expect(due).toHaveLength(1);
    // Stripe's message about the same change finds the plan already kept.
    await t.have(subscription(t.org.id, {}, "team", 2));
    expect(await t.store.listPlanMailsDue()).toHaveLength(1);
    expect(await t.store.claimPlanMail(t.org.id, due[0]!.id)).toMatchObject({ kind: "plan_changed", facts: { plan: "team", extraBrands: 2 } });
    const less: Target = { plan: "team", extraBrands: 1 };
    expect((await t.change(less, await t.shown(less))).status).toBe(200);
    expect(await t.store.listPlanMailsDue()).toHaveLength(0);
  });

  it("less starts at the end of the paid month: Stripe's next amount is shown, and the plan stays until then", async () => {
    const t = await setup({ plan: "agency", extraBrands: 2 });
    await t.proveDevice();
    const target: Target = { plan: "team", extraBrands: 1 };
    const seen = await t.shown(target);
    expect(seen).toMatchObject({ when: "period_end", amount: 12900 + 2500, at: new Date(PERIOD_END * 1000).toISOString(), endsTrial: false });
    const res = await t.change(target, seen);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { billing: unknown }).billing).toMatchObject({ plan: "agency", extraBrands: 2, pending: { plan: "team", extraBrands: 1, at: new Date(PERIOD_END * 1000).toISOString() } });
    expect(t.calls.some((c) => c.what === "now")).toBe(false);
  });

  it("no second change on top of one that waits, until it is undone", async () => {
    const t = await setup({ plan: "team" });
    await t.proveDevice();
    const solo: Target = { plan: "solo", extraBrands: 0 };
    expect((await t.change(solo, await t.shown(solo))).status).toBe(200);
    for (const target of [solo, { plan: "agency", extraBrands: 0 } as Target]) {
      const res = await t.preview(target);
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toBe("pending_change");
    }
    const undo = await t.call("billing/change/undo", "owner");
    expect(undo.status).toBe(200);
    expect(((await undo.json()) as { billing: unknown }).billing).toMatchObject({ plan: "team", pending: null });
    expect(t.calls.at(-1)?.what).toBe("undo sub_sched_1");
    expect(await errorOf(await t.call("billing/change/undo", "owner"))).toBe("no_pending");
    expect((await t.preview({ plan: "agency", extraBrands: 0 })).status).toBe(200);
  });

  it("Stripe undid the change and its answer was lost: Papa. finds nothing waiting at Stripe and says it is undone", async () => {
    const t = await setup({ plan: "team" });
    await t.proveDevice();
    const solo: Target = { plan: "solo", extraBrands: 0 };
    expect((await t.change(solo, await t.shown(solo))).status).toBe(200);
    t.state.answerLost = true;
    const res = await t.call("billing/change/undo", "owner");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { billing: unknown }).billing).toMatchObject({ plan: "team", pending: null });
    expect((await t.kept()).pending).toBeNull();
  });

  it("refuses the same plan, one change of each kind at once, and a target that is no plan", async () => {
    const t = await setup({ plan: "team", extraBrands: 1 });
    expect(await errorOf(await t.preview({ plan: "team", extraBrands: 1 }))).toBe("no_change");
    expect(await errorOf(await t.preview({ plan: "agency", extraBrands: 0 }))).toBe("mixed_change");
    for (const bad of [{ plan: "house", extraBrands: 0 }, { plan: "team" }, { plan: "team", extraBrands: -1 }, { plan: "team", extraBrands: 1.5 }, { plan: "team", extraBrands: 51 }, { plan: "team", extraBrands: "2" }]) {
      expect((await t.preview(bad as Partial<Target>)).status).toBe(400);
    }
    await t.proveDevice();
    expect((await t.call("billing/change", "owner", { plan: "agency", extraBrands: 1, when: "now", amount: "17000", prorationDate: NOW / 1000 })).status).toBe(400);
    expect(t.calls).toEqual([]);
  });

  it("refuses a plan that is ending, one with an open payment, and a workspace with no plan", async () => {
    for (const [over, error] of [
      [{ cancel_at_period_end: true }, "plan_ending"],
      [{ status: "past_due" }, "plan_not_active"],
      [{ status: "canceled" }, "no_plan"],
    ] as const) {
      const t = await setup({ over });
      expect(await errorOf(await t.preview(team))).toBe(error);
    }
    const none = await setup();
    none.subs.clear();
    expect(await errorOf(await none.preview(team))).toBe("no_plan");
  });

  it("a subscription that names another workspace at Stripe is never changed", async () => {
    const t = await setup();
    await t.proveDevice();
    t.subs.set("sub_1", subscription(t.other.id));
    expect(await errorOf(await t.preview(team))).toBe("no_plan");
    expect(await errorOf(await t.change(team, guess))).toBe("no_plan");
    expect(t.calls).toEqual([]);
  });

  it("when Stripe fails, nothing is said to be changed and nothing is kept", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    t.state.down = true;
    for (const res of [await t.preview(team), await t.change(team, seen), await t.call("billing/change/undo", "owner")]) {
      expect(res.status).toBe(502);
    }
    expect((await t.kept()).plan).toBe("solo");
  });

  it("with the switch off every route answers 503", async () => {
    const t = await setup({ off: true });
    await t.proveDevice();
    expect((await t.preview(team)).status).toBe(503);
    expect((await t.change(team, guess)).status).toBe(503);
    expect((await t.call("billing/change/undo", "owner")).status).toBe(503);
  });

  it("a Member sees that a change waits, and no Stripe id", async () => {
    const t = await setup({ plan: "team" });
    await t.proveDevice();
    await t.join("member", "member");
    const solo: Target = { plan: "solo", extraBrands: 0 };
    await t.change(solo, await t.shown(solo));
    const body = await (await t.call("billing", "member", undefined, "GET")).text();
    expect(JSON.parse(body).billing.pending).toEqual({ plan: "solo", extraBrands: 0, at: new Date(PERIOD_END * 1000).toISOString() });
    expect(body).not.toMatch(/cus_|sub_/);
  });
});

describe("Stripe's upgrade invoice and payment method", () => {
  const card = { id: "pm_original", type: "card", card: { brand: "visa", last4: "4242", fingerprint: "private" }, billing_details: { name: "private" } };
  const link = { id: "pm_new", type: "link", link: { email: "private" } };
  const bank = { id: "pm_bank", type: "sepa_debit", sepa_debit: { last4: "0123", fingerprint: "private" } };
  const source = { object: "card", id: "card_legacy", brand: "MasterCard", last4: "4444" };

  it("uses the subscription before the account, then the legacy source, and never guesses a missing method", async () => {
    const stripe = createStripePlanChange(async () => "test", async () => null);
    const sub = subscription("workspace");
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      for (const [method, legacy, account, fallback, expected] of [
        [card, null, link, source, { type: "card", brand: "visa", last4: "4242" }],
        [null, source, link, null, { type: "card", brand: "MasterCard", last4: "4444" }],
        [null, null, link, source, { type: "link" }],
        [null, null, bank, null, { type: "sepa_debit", last4: "0123" }],
        [null, null, null, { object: "bank_account", id: "ba_legacy", last4: "5678" }, { type: "bank_account", last4: "5678" }],
        [null, null, null, source, { type: "card", brand: "MasterCard", last4: "4444" }],
        [null, null, null, null, null],
      ] as const) {
        fetch.mockResolvedValueOnce(Response.json({
          ...sub, default_payment_method: method, default_source: legacy,
          customer: { id: "cus_1", invoice_settings: { default_payment_method: account }, default_source: fallback },
        }));
        const result = await stripe.paymentMethod(sub);
        expect(result?.display ?? null).toEqual(expected);
        expect(result?.differentDefault ?? false).toBe(Boolean((method || legacy) && account));
      }
    } finally {
      fetch.mockRestore();
    }
  });

  it("returns HTTP 402 authentication_required when Stripe requires action on the subscription", async () => {
    const t = await setup();
    await t.proveDevice();
    const seen = await t.shown(team);
    t.stripe.changeNow = createStripePlanChange(async () => "test", t.stripe.readSubscription).changeNow;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/prices") return Response.json({ data: [{ id: "price_test" }] });
      if (path !== "/v1/subscriptions/sub_1" || init?.method !== "POST") throw new Error("Unexpected Stripe request");
      return Response.json({ error: { code: "subscription_payment_intent_requires_action", type: "card_error" } }, { status: 402 });
    });
    try {
      const response = await t.change(team, seen);
      expect(response.status).toBe(402);
      expect(await response.json()).toEqual({
        error: "authentication_required",
        message: "Your bank needs to confirm this payment. Complete the bank check on Stripe or use another card. Your plan is unchanged.",
      });
      expect(await t.kept()).toMatchObject({ plan: "solo", extraBrands: 0 });
      const billing = await t.call("billing", "owner", undefined, "GET");
      expect(await billing.json()).toMatchObject({ brands: { limit: 1 } });
    } finally {
      fetch.mockRestore();
    }
  });

  it("locks the quote and method in Postgres, keeping Solo and its cap on every refusal", async () => {
    await withStore(async (store) => {
      const t = await setup({}, store);
      await t.proveDevice();
      const target = { ...team, extraBrands: 1 };
      const sub = t.subs.get("sub_1")!;
      const stripe = createStripePlanChange(async () => "test", t.stripe.readSubscription);
      Object.assign(t.stripe, stripe);
      let method: typeof card | null = card;
      let account: typeof link | null = null;
      let amount = 7999;
      let decline = "insufficient_funds";
      const updates: URLSearchParams[] = [];
      const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/v1/prices") return Response.json({ data: [{ id: "price_test" }] });
        if (path === "/v1/invoices/create_preview") {
          return Response.json({ currency: "usd", subtotal: 8100, total_taxes: [{ amount: 500 }, { amount: 12 }], amount_due: amount });
        }
        if (path !== "/v1/subscriptions/sub_1") throw new Error("Unexpected Stripe request");
        if (init?.method === "GET") return Response.json({
          ...sub, default_payment_method: method, default_source: null,
          customer: { id: "cus_1", invoice_settings: { default_payment_method: account }, default_source: null },
        });
        updates.push(new URLSearchParams(String(init?.body)));
        return Response.json({ error: { code: "card_declined", decline_code: decline, message: "private", payment_intent: { client_secret: "private" } } }, { status: 402 });
      });
      try {
        const seen = await t.shown(target);
        expect(seen).toMatchObject({ amount, subtotal: 8100, tax: 512, paymentMethod: { type: "card", brand: "visa", last4: "4242" } });
        expect(JSON.stringify(seen)).not.toMatch(/private|pm_|cus_|sub_|fingerprint/);
        expect(await errorOf(await t.change(target, { ...seen, paymentMethodToken: undefined }))).toBe("payment_method_changed");
        amount++;
        expect(await errorOf(await t.change(target, seen))).toBe("amount_changed");
        amount--;
        method = { ...card, id: "pm_same_digits" };
        expect(await errorOf(await t.change(target, seen))).toBe("payment_method_changed");
        method = null;
        const missing = await t.shown(target);
        expect(missing).toMatchObject({ paymentMethod: null, paymentMethodToken: null });
        expect(await errorOf(await t.change(target, missing))).toBe("payment_method_changed");
        // An immediate upgrade still needs a saved method when credits cover today's invoice.
        amount = 0;
        expect(await errorOf(await t.change(target, await t.shown(target)))).toBe("payment_method_changed");
        amount = seen.amount;
        account = link;
        const updated = await t.shown(target);
        expect(updated).toMatchObject({ paymentMethod: { type: "link" } });
        method = card;
        expect(await errorOf(await t.change(target, updated))).toBe("payment_method_changed");
        expect(await errorOf(await t.change(target, seen))).toBe("payment_method_changed");
        expect(await t.shown(target)).toMatchObject({ differentDefault: true, paymentMethod: { last4: "4242" } });
        account = null;
        expect(updates).toHaveLength(0);
        t.clock.now += 30_000;
        for (const reason of ["insufficient_funds", "authentication_required"]) {
          decline = reason;
          const response = await t.change(target, seen);
          expect(response.status).toBe(402);
          const body = await response.text();
          expect(JSON.parse(body).error).toBe(reason === "authentication_required" ? "authentication_required" : "payment_failed");
          expect(body).not.toMatch(/private|insufficient_funds|card_declined|pm_|client_secret/);
          expect(await t.kept()).toMatchObject({ plan: "solo", extraBrands: 0 });
        }
        expect(updates).toHaveLength(2);
        for (const form of updates) {
          expect(form.get("payment_behavior")).toBe("error_if_incomplete");
          expect(form.get("proration_date")).toBe(String(seen.prorationDate));
          expect(form.has("default_payment_method")).toBe(false);
        }
      } finally {
        fetch.mockRestore();
      }
    });
  }, 30_000);
});

describe("what Stripe's message says of a change that waits", () => {
  const phases = (next: Array<{ quantity: number; price: { lookup_key: string } }>, at = PERIOD_END) => [{ start_date: PERIOD_END - 30 * 86_400, items: [] }, { start_date: at, items: next }];
  const withSchedule = (schedule: StripeSubscription["schedule"]) => billingFromSubscription(subscription("0b0e6b1c-8a0e-4b57-9b0a-2f5f3f0f6a11", { schedule }, "team", 1))!.billing.pending;

  it("reads the next plan and its date from the schedule", () => {
    const solo = [{ quantity: 1, price: { lookup_key: "papa_solo_monthly_usd" } }];
    expect(withSchedule({ id: "sub_sched_1", status: "active", phases: phases(solo) })).toEqual({ plan: "solo", extraBrands: 0, at: new Date(PERIOD_END * 1000).toISOString() });
  });

  it("says nothing waits for no schedule, an id only, one let go, the same plan, and a next step that is no plan", () => {
    const same = [{ quantity: 1, price: { lookup_key: "papa_team_monthly_usd" } }, { quantity: 1, price: { lookup_key: "papa_extra_brand_monthly_usd" } }];
    const solo = [{ quantity: 1, price: { lookup_key: "papa_solo_monthly_usd" } }];
    expect(withSchedule(null)).toBeNull();
    expect(withSchedule("sub_sched_1")).toBeNull();
    expect(withSchedule({ id: "sub_sched_1", status: "released", phases: phases(solo) })).toBeNull();
    expect(withSchedule({ id: "sub_sched_1", status: "active", phases: phases(same) })).toBeNull();
    expect(withSchedule({ id: "sub_sched_1", status: "active", phases: phases([{ quantity: 1, price: { lookup_key: "other" } }]) })).toBeNull();
    expect(withSchedule({ id: "sub_sched_1", status: "active", phases: phases(solo, PERIOD_END - 86_400) })).toBeNull();
  });

  it("a message about a schedule names its subscription", () => {
    const event = (object: Record<string, unknown>) => ({ id: "evt_1", type: "subscription_schedule.updated", data: { object: { object: "subscription_schedule", id: "sub_sched_1", ...object } } });
    expect(subscriptionIdOf(event({ subscription: "sub_1" }))).toBe("sub_1");
    expect(subscriptionIdOf(event({ subscription: null, released_subscription: "sub_2" }))).toBe("sub_2");
    expect(subscriptionIdOf(event({ subscription: "../customers" }))).toBeNull();
  });
});
