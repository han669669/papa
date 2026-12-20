import { describe, expect, it, vi } from "vitest";
import { withStore } from "../db/test-store.js";
import {
  BILLING_GATE_MAX_STALE_MS,
  createSsmBillingGate,
  isPlanCheckGateOpen,
  isPlanMailGateOpen,
  markBillingGateDirty,
  parseBillingGateState,
  type BillingGate,
  type BillingGateState,
  type SsmBillingGateClient,
} from "./billing-gate.js";
import { runGatedPlanCheck } from "./plan-check.js";
import { runGatedPlanMail } from "./plan-mail.js";

const BASE_NOW = Date.UTC(2026, 11, 20, 10, 0, 0); // 10:00 UTC (non-18:00 daily hour)
const DAILY_NOW = Date.UTC(2026, 11, 20, 18, 0, 0); // 18:00 UTC (daily sweep hour)

function cleanGate(overrides: Partial<BillingGateState> = {}): BillingGateState {
  return {
    v: 1,
    dirty: false,
    hasOpenDisputes: false,
    planMailPending: false,
    nextPlanDueAt: null,
    nextMailDueAt: null,
    lastSweepAt: BASE_NOW - 3_600_000,
    ...overrides,
  };
}

function memoryGate(initial: BillingGateState | null): BillingGate & { state: BillingGateState | null; writes: BillingGateState[] } {
  const holder = {
    state: initial,
    writes: [] as BillingGateState[],
    async read() {
      return holder.state;
    },
    async write(next: BillingGateState) {
      holder.state = next;
      holder.writes.push(next);
    },
    async markDirty(opts?: { planMailPending?: boolean }) {
      const next: BillingGateState = holder.state
        ? { ...holder.state, dirty: true, planMailPending: holder.state.planMailPending || Boolean(opts?.planMailPending) }
        : { v: 1, dirty: true, hasOpenDisputes: false, planMailPending: Boolean(opts?.planMailPending), nextPlanDueAt: null, nextMailDueAt: null, lastSweepAt: 0 };
      await holder.write(next);
    },
  };
  return holder;
}

describe("billing-gate state helpers", () => {
  it("parses valid gate JSON and fails open (null) on missing, corrupt, or invalid fields", () => {
    const valid = cleanGate({ nextPlanDueAt: BASE_NOW + 60_000, nextMailDueAt: BASE_NOW + 120_000 });
    expect(parseBillingGateState(JSON.stringify(valid))).toEqual(valid);
    expect(parseBillingGateState(undefined)).toBeNull();
    expect(parseBillingGateState("not-json")).toBeNull();
    expect(parseBillingGateState("{}")).toBeNull();
    expect(parseBillingGateState(JSON.stringify({ ...valid, v: 2 }))).toBeNull();
    expect(parseBillingGateState(JSON.stringify({ ...valid, dirty: "no" }))).toBeNull();
    expect(parseBillingGateState(JSON.stringify({ ...valid, lastSweepAt: "2026-12-20" }))).toBeNull();
  });

  it("fails open for PlanCheck on null, stale >= 23h, dirty, open disputes, or nextPlanDueAt <= now", () => {
    expect(isPlanCheckGateOpen(null, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanGate(), BASE_NOW)).toBe(false);
    expect(isPlanCheckGateOpen(cleanGate({ lastSweepAt: BASE_NOW - BILLING_GATE_MAX_STALE_MS }), BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanGate({ dirty: true }), BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanGate({ hasOpenDisputes: true }), BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanGate({ nextPlanDueAt: BASE_NOW }), BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanGate({ nextPlanDueAt: BASE_NOW + 1 }), BASE_NOW)).toBe(false);
    expect(isPlanCheckGateOpen(cleanGate({ planMailPending: true }), BASE_NOW)).toBe(false);
  });

  it("fails open for PlanMail on null, stale >= 23h, dirty, planMailPending, or nextMailDueAt <= now", () => {
    expect(isPlanMailGateOpen(null, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanGate(), BASE_NOW)).toBe(false);
    expect(isPlanMailGateOpen(cleanGate({ lastSweepAt: BASE_NOW - BILLING_GATE_MAX_STALE_MS }), BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanGate({ dirty: true }), BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanGate({ planMailPending: true }), BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanGate({ nextMailDueAt: BASE_NOW }), BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanGate({ nextMailDueAt: BASE_NOW + 1 }), BASE_NOW)).toBe(false);
    expect(isPlanMailGateOpen(cleanGate({ hasOpenDisputes: true }), BASE_NOW)).toBe(false);
  });

  it("createSsmBillingGate returns null on ParameterNotFound or SSM error, and markDirty preserves fields", async () => {
    let stored: string | undefined;
    const send: SsmBillingGateClient["send"] = vi.fn(async (cmd) => {
      if (cmd.constructor.name === "GetParameterCommand") {
        if (!stored) {
          const err = new Error("missing");
          err.name = "ParameterNotFound";
          throw err;
        }
        return { Parameter: { Value: stored } };
      }
      const input = cmd.input as { Value?: string };
      stored = input.Value;
      return {};
    });
    const gate = createSsmBillingGate({ region: "ap-southeast-2", parameterName: "/papa/prod/billing-gate", client: { send } });
    expect(await gate.read()).toBeNull();
    await gate.write(cleanGate({ hasOpenDisputes: true }));
    expect((await gate.read())?.hasOpenDisputes).toBe(true);
    await gate.markDirty({ planMailPending: true });
    const after = await gate.read();
    expect(after?.dirty).toBe(true);
    expect(after?.planMailPending).toBe(true);
    expect(after?.hasOpenDisputes).toBe(true);

    const failingGate: BillingGate = {
      read: async () => null,
      write: async () => {},
      markDirty: async () => { throw new Error("ssm_down"); },
    };
    await expect(markBillingGateDirty(failingGate)).resolves.toBeUndefined();
  });
});

function makePlanCheckStore() {
  return {
    listPlansToCheck: vi.fn(async () => []),
    markPlanChecked: vi.fn(async () => {}),
    updateOrgBilling: vi.fn(async () => "kept_as_is" as const),
    getOrgBilling: vi.fn(async () => null),
    claimTrialCard: vi.fn(async () => "first" as const),
    listOpenDisputes: vi.fn(async () => []),
    setOrgDispute: vi.fn(async () => "kept_as_is" as const),
    getBillingGateSummary: vi.fn(async () => ({ hasOpenDisputes: false, nextPlanDueAt: null, nextMailDueAt: null })),
  };
}

function makePlanCheckStripe() {
  return {
    fetchSubscription: vi.fn(async () => null),
    endTrial: vi.fn(async () => {}),
    fetchDispute: vi.fn(async () => null),
    listDisputesSince: vi.fn(async () => ({ disputes: [] as Array<{ id: string; orgId: string; livemode: boolean }>, cut: false })),
    listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [] as never[], cut: false })),
  };
}

describe("runGatedPlanCheck", () => {
  it("skips Aurora with zero DB calls when gate is clean and Stripe has 0 disputes and 0 new subscriptions", async () => {
    const store = makePlanCheckStore();
    const stripe = makePlanCheckStripe();
    const gate = memoryGate(cleanGate());
    const result = await runGatedPlanCheck({ store, stripe, live: true, gate, now: () => BASE_NOW });
    expect(result).toEqual({ checked: 0, corrected: 0, missing: 0, failed: 0, left: 0, skipped: "gate_clean" });
    expect(stripe.listDisputesSince).toHaveBeenCalledTimes(2);
    expect(stripe.listSubscriptionsSince).toHaveBeenCalledTimes(1);
    expect(store.listPlansToCheck).not.toHaveBeenCalled();
    expect(store.listOpenDisputes).not.toHaveBeenCalled();
    expect(store.getBillingGateSummary).not.toHaveBeenCalled();
    expect(gate.writes).toHaveLength(0);
  });

  it("wakes Aurora when Stripe-first check finds a dispute, new subscription, cut, or error", async () => {
    // 1. Stripe dispute found
    const store1 = makePlanCheckStore();
    const stripe1 = makePlanCheckStripe();
    stripe1.listDisputesSince.mockResolvedValueOnce({ disputes: [{ id: "dp_1", orgId: "org_1", livemode: true }], cut: false });
    const res1 = await runGatedPlanCheck({ store: store1, stripe: stripe1, live: true, gate: memoryGate(cleanGate()), now: () => BASE_NOW });
    expect(res1.skipped).toBeUndefined();
    expect(store1.listPlansToCheck).toHaveBeenCalledTimes(1);

    // 2. Stripe list cut
    const store2 = makePlanCheckStore();
    const stripe2 = makePlanCheckStripe();
    stripe2.listSubscriptionsSince.mockResolvedValueOnce({ subscriptions: [], cut: true });
    const res2 = await runGatedPlanCheck({ store: store2, stripe: stripe2, live: true, gate: memoryGate(cleanGate()), now: () => BASE_NOW });
    expect(res2.skipped).toBeUndefined();
    expect(store2.listPlansToCheck).toHaveBeenCalledTimes(1);

    // 3. Stripe API error
    const store3 = makePlanCheckStore();
    const stripe3 = makePlanCheckStripe();
    stripe3.listDisputesSince.mockRejectedValueOnce(new Error("stripe_503"));
    const res3 = await runGatedPlanCheck({ store: store3, stripe: stripe3, live: true, gate: memoryGate(cleanGate()), now: () => BASE_NOW });
    expect(res3.skipped).toBeUndefined();
    expect(store3.listPlansToCheck).toHaveBeenCalledTimes(1);
  });

  it("fails open and refreshes the gate when gate is missing, stale, dirty, open-dispute, due, daily 18:00 UTC, or forced", async () => {
    const cases: Array<{ name: string; initial: BillingGateState | null; now?: number; force?: boolean }> = [
      { name: "missing", initial: null },
      { name: "stale", initial: cleanGate({ lastSweepAt: BASE_NOW - BILLING_GATE_MAX_STALE_MS }) },
      { name: "dirty", initial: cleanGate({ dirty: true }) },
      { name: "hasOpenDisputes", initial: cleanGate({ hasOpenDisputes: true }) },
      { name: "nextPlanDueAt", initial: cleanGate({ nextPlanDueAt: BASE_NOW }) },
      { name: "daily 18:00 UTC", initial: cleanGate(), now: DAILY_NOW },
      { name: "force", initial: cleanGate(), force: true },
    ];
    for (const tc of cases) {
      const store = makePlanCheckStore();
      const stripe = makePlanCheckStripe();
      const gate = memoryGate(tc.initial);
      const runNow = tc.now ?? BASE_NOW;
      const res = await runGatedPlanCheck({ store, stripe, live: true, gate, force: tc.force, now: () => runNow });
      expect(res.skipped, tc.name).toBeUndefined();
      expect(store.listPlansToCheck, tc.name).toHaveBeenCalledTimes(1);
      expect(gate.writes, tc.name).toHaveLength(1);
      expect(gate.state, tc.name).toEqual({
        v: 1,
        dirty: false,
        hasOpenDisputes: false,
        planMailPending: false,
        nextPlanDueAt: null,
        nextMailDueAt: null,
        lastSweepAt: runNow,
      });
    }
  });

  it("does not overwrite gate as clean when checkPlans records a failure", async () => {
    const store = makePlanCheckStore();
    const stripe = makePlanCheckStripe();
    stripe.listSubscriptionsSince.mockResolvedValue({ subscriptions: [], cut: true });
    const gate = memoryGate(cleanGate({ dirty: true }));
    const res = await runGatedPlanCheck({ store, stripe, live: true, gate, now: () => BASE_NOW });
    expect(res.failed).toBeGreaterThan(0);
    expect(gate.writes).toHaveLength(0);
    expect(gate.state?.dirty).toBe(true);
  });
});

function makePlanMailStore() {
  return {
    listPlanDateOrgs: vi.fn(async () => []),
    owePlanDateMails: vi.fn(async () => 0),
    listPlanMailsDue: vi.fn(async (): Promise<Array<{ orgId: string; id: string }>> => []),
    claimPlanMail: vi.fn(async (): Promise<Awaited<ReturnType<import("../store/repository.js").PapaStore["claimPlanMail"]>>> => null),
    releasePlanMail: vi.fn(async () => {}),
    markPlanMailSent: vi.fn(async () => {}),
    getBillingGateSummary: vi.fn(async () => ({ hasOpenDisputes: false, nextPlanDueAt: null, nextMailDueAt: null })),
  };
}

describe("runGatedPlanMail", () => {
  it("skips Aurora with zero DB calls when gate is clean outside 18:00 UTC", async () => {
    const store = makePlanMailStore();
    const send = vi.fn(async () => true);
    const gate = memoryGate(cleanGate());
    const res = await runGatedPlanMail({ store, send, webAppUrl: "https://app.heypapa.pro", gate, now: () => BASE_NOW });
    expect(res).toEqual({ owed: 0, sent: 0, left: 0, failed: 0, skipped: "gate_clean" });
    expect(store.listPlanDateOrgs).not.toHaveBeenCalled();
    expect(store.listPlanMailsDue).not.toHaveBeenCalled();
    expect(store.getBillingGateSummary).not.toHaveBeenCalled();
    expect(gate.writes).toHaveLength(0);
  });

  it("wakes Aurora when gate is missing, stale, dirty, planMailPending, due, daily 18:00 UTC, or forced, and preserves dirty for PlanCheck", async () => {
    const cases: Array<{ name: string; initial: BillingGateState | null; now?: number; force?: boolean; expectDirty: boolean }> = [
      { name: "missing", initial: null, expectDirty: false },
      { name: "stale", initial: cleanGate({ lastSweepAt: BASE_NOW - BILLING_GATE_MAX_STALE_MS }), expectDirty: false },
      { name: "dirty", initial: cleanGate({ dirty: true }), expectDirty: true },
      { name: "planMailPending", initial: cleanGate({ planMailPending: true }), expectDirty: false },
      { name: "nextMailDueAt", initial: cleanGate({ nextMailDueAt: BASE_NOW }), expectDirty: false },
      { name: "daily 18:00 UTC", initial: cleanGate(), now: DAILY_NOW, expectDirty: false },
      { name: "force", initial: cleanGate(), force: true, expectDirty: false },
    ];
    for (const tc of cases) {
      const store = makePlanMailStore();
      const send = vi.fn(async () => true);
      const gate = memoryGate(tc.initial);
      const res = await runGatedPlanMail({ store, send, webAppUrl: "https://app.heypapa.pro", gate, force: tc.force, now: () => tc.now ?? BASE_NOW });
      expect(res.skipped, tc.name).toBeUndefined();
      expect(store.listPlanDateOrgs, tc.name).toHaveBeenCalledTimes(1);
      expect(store.listPlanMailsDue, tc.name).toHaveBeenCalledTimes(1);
      expect(gate.writes, tc.name).toHaveLength(1);
      expect(gate.state?.planMailPending, tc.name).toBe(false);
      expect(gate.state?.dirty, tc.name).toBe(tc.expectDirty);
    }
  });

  it("keeps planMailPending true when a mail send fails and leaves unsent mail", async () => {
    const store = makePlanMailStore();
    store.listPlanMailsDue.mockResolvedValue([{ orgId: "org_1", id: "mail_1" }]);
    store.claimPlanMail.mockResolvedValue({
      kind: "payment_failed",
      facts: { plan: "solo" },
      to: "owner@example.com",
      workspaceName: "Acme",
      token: "tok_1",
    });
    const send = vi.fn(async () => false);
    const gate = memoryGate(cleanGate({ planMailPending: true }));
    const res = await runGatedPlanMail({ store, send, webAppUrl: "https://app.heypapa.pro", gate, now: () => BASE_NOW });
    expect(res.left).toBe(1);
    expect(gate.state?.planMailPending).toBe(true);
  });
});

describe("PgPapaStore.getBillingGateSummary", () => {
  it("computes empty and populated billing-gate summaries under PostgreSQL RLS", async () => {
    await withStore(async (store) => {
      const now = new Date(BASE_NOW);
      expect(await store.getBillingGateSummary(now)).toEqual({
        hasOpenDisputes: false,
        nextPlanDueAt: null,
        nextMailDueAt: null,
      });

      const org = await store.createOrg("owner-gate", "owner@gate.test", { name: "Gate", slug: "gate" });
      const trialEnd = new Date(BASE_NOW + 10 * 86_400_000);
      await store.updateOrgBilling(org.id, { id: "evt_gate_1", type: "customer.subscription.created" }, async () => ({
        stripeCustomerId: "cus_gate",
        stripeSubscriptionId: "sub_gate",
        plan: "solo",
        status: "trialing",
        extraBrands: 0,
        trialEnd: trialEnd.toISOString(),
        currentPeriodEnd: trialEnd.toISOString(),
        cancelAtPeriodEnd: false,
        cancelAt: null,
        pending: null,
      }));
      await store.setOrgDispute(org.id, { id: "evt_gate_2", type: "charge.dispute.created" }, async () => ({ id: "dp_gate", open: true }));

      const summary = await store.getBillingGateSummary(now);
      expect(summary.hasOpenDisputes).toBe(true);
      expect(summary.nextPlanDueAt).not.toBeNull();
      expect(summary.nextMailDueAt).toBe(trialEnd.getTime() - 3 * 86_400_000);
    });
  });
});
