import { GetParameterCommand, PutParameterCommand } from "@aws-sdk/client-ssm";
import { describe, expect, it, vi } from "vitest";
import { withStore } from "../db/test-store.js";
import type { PlanMailClaim } from "../store/repository.js";
import {
  BILLING_GATE_MAX_STALE_MS,
  createSsmBillingGate,
  isPlanCheckGateOpen,
  isPlanMailGateOpen,
  markBillingGateDirty,
  parseBillingDirtySignal,
  parsePlanCheckGateState,
  parsePlanMailGateState,
  type BillingDirtySignal,
  type BillingGate,
  type PlanCheckGateState,
  type PlanMailGateState,
  type SsmBillingGateClient,
} from "./billing-gate.js";
import { runGatedPlanCheck, type GatedPlanCheckDeps } from "./plan-check.js";
import { runGatedPlanMail, type GatedPlanMailDeps } from "./plan-mail.js";
import type { StripeSubscription } from "./stripe.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const BASE_NOW = Date.parse("2026-12-20T10:00:00.000Z"); // 10:00 UTC (non-daily)
const DAILY_NOW = Date.parse("2026-12-20T18:00:00.000Z"); // 18:00 UTC (daily sweep)

function cleanPlanState(overrides: Partial<PlanCheckGateState> = {}): PlanCheckGateState {
  return {
    v: 1,
    ackDirtyAt: 1_000,
    hasOpenDisputes: false,
    nextPlanDueAt: BASE_NOW + 6 * HOUR_MS,
    lastSweepAt: BASE_NOW - HOUR_MS,
    ...overrides,
  };
}

function cleanMailState(overrides: Partial<PlanMailGateState> = {}): PlanMailGateState {
  return {
    v: 1,
    ackDirtyAt: 1_000,
    planMailPending: false,
    nextMailDueAt: BASE_NOW + 6 * HOUR_MS,
    lastSweepAt: BASE_NOW - HOUR_MS,
    ...overrides,
  };
}

function makeInMemoryGate(init?: {
  planDirty?: BillingDirtySignal | null;
  mailDirty?: BillingDirtySignal | null;
  planState?: PlanCheckGateState | null;
  mailState?: PlanMailGateState | null;
  now?: () => number;
}) {
  let planDirty: BillingDirtySignal | null = init?.planDirty === undefined ? { v: 1, dirtyAt: 1_000 } : init.planDirty;
  let mailDirty: BillingDirtySignal | null = init?.mailDirty === undefined ? { v: 1, dirtyAt: 1_000 } : init.mailDirty;
  let planState: PlanCheckGateState | null = init?.planState === undefined ? cleanPlanState() : init.planState;
  let mailState: PlanMailGateState | null = init?.mailState === undefined ? cleanMailState() : init.mailState;
  const now = init?.now ?? (() => BASE_NOW);
  const gate: BillingGate = {
    readPlanDirty: vi.fn(async () => planDirty),
    readMailDirty: vi.fn(async () => mailDirty),
    readPlanState: vi.fn(async () => planState),
    writePlanState: vi.fn(async (s) => { planState = s; }),
    readMailState: vi.fn(async () => mailState),
    writeMailState: vi.fn(async (s) => { mailState = s; }),
    markPlanDirty: vi.fn(async () => { planDirty = { v: 1, dirtyAt: now() }; }),
    markMailDirty: vi.fn(async () => { mailDirty = { v: 1, dirtyAt: now() }; }),
  };
  return {
    gate,
    getPlanState: () => planState,
    getMailState: () => mailState,
    setPlanDirty: (d: BillingDirtySignal | null) => { planDirty = d; },
    setMailDirty: (d: BillingDirtySignal | null) => { mailDirty = d; },
  };
}

function makePlanCheckDeps(overrides: Partial<GatedPlanCheckDeps> = {}): GatedPlanCheckDeps {
  const store: GatedPlanCheckDeps["store"] = {
    listPlansToCheck: vi.fn(async () => []),
    markPlanChecked: vi.fn(async () => {}),
    updateOrgBilling: vi.fn(async () => "kept_as_is" as const),
    getOrgBilling: vi.fn(async () => null),
    claimTrialCard: vi.fn(async () => "first" as const),
    listOpenDisputes: vi.fn(async () => []),
    setOrgDispute: vi.fn(async () => "kept_as_is" as const),
    getPlanCheckGateSummary: vi.fn(async () => ({
      hasOpenDisputes: false,
      nextPlanDueAt: BASE_NOW + DAY_MS,
    })),
  };
  const stripe: GatedPlanCheckDeps["stripe"] = {
    fetchSubscription: vi.fn(async () => null),
    endTrial: vi.fn(async () => {}),
    fetchDispute: vi.fn(async () => null),
    listDisputesSince: vi.fn(async () => ({ disputes: [], cut: false })),
    listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [], cut: false })),
  };
  return {
    store,
    stripe,
    live: true,
    now: () => BASE_NOW,
    note: vi.fn(),
    ...overrides,
  };
}

function makePlanMailDeps(overrides: Partial<GatedPlanMailDeps> = {}): GatedPlanMailDeps {
  const store: GatedPlanMailDeps["store"] = {
    listPlanDateOrgs: vi.fn(async () => []),
    owePlanDateMails: vi.fn(async () => 0),
    listPlanMailsDue: vi.fn(async () => []),
    claimPlanMail: vi.fn(async (): Promise<PlanMailClaim | null> => null),
    releasePlanMail: vi.fn(async () => {}),
    markPlanMailSent: vi.fn(async () => {}),
    getPlanMailGateSummary: vi.fn(async () => ({
      planMailPending: false,
      nextMailDueAt: BASE_NOW + DAY_MS,
    })),
  };
  return {
    store,
    send: vi.fn(async () => true),
    webAppUrl: "https://app.example.test",
    now: () => BASE_NOW,
    ...overrides,
  };
}

describe("billing-gate state parsing & fail-open checks", () => {
  it("rejects missing, invalid JSON, wrong version, and negative/non-finite fields", () => {
    expect(parseBillingDirtySignal(undefined)).toBeNull();
    expect(parseBillingDirtySignal("{bad")).toBeNull();
    expect(parseBillingDirtySignal(JSON.stringify({ v: 2, dirtyAt: 1 }))).toBeNull();
    expect(parseBillingDirtySignal(JSON.stringify({ v: 1, dirtyAt: -1 }))).toBeNull();
    expect(parseBillingDirtySignal(JSON.stringify({ v: 1, dirtyAt: 100 }))).toEqual({ v: 1, dirtyAt: 100 });

    expect(parsePlanCheckGateState(null)).toBeNull();
    expect(parsePlanCheckGateState(JSON.stringify({ ...cleanPlanState(), v: 2 }))).toBeNull();
    expect(parsePlanCheckGateState(JSON.stringify({ ...cleanPlanState(), lastSweepAt: -5 }))).toBeNull();
    expect(parsePlanCheckGateState(JSON.stringify(cleanPlanState()))).toEqual(cleanPlanState());

    expect(parsePlanMailGateState(null)).toBeNull();
    expect(parsePlanMailGateState(JSON.stringify({ ...cleanMailState(), planMailPending: "no" }))).toBeNull();
    expect(parsePlanMailGateState(JSON.stringify(cleanMailState()))).toEqual(cleanMailState());
  });

  it("fails open on missing state/dirty, future clock skew, staleness, unacknowledged dirty, pending, or due timestamps", () => {
    const cleanDirty: BillingDirtySignal = { v: 1, dirtyAt: 1_000 };
    expect(isPlanCheckGateOpen(cleanPlanState(), cleanDirty, BASE_NOW)).toBe(false);
    expect(isPlanCheckGateOpen(null, cleanDirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState(), null, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ lastSweepAt: BASE_NOW + 1 }), cleanDirty, BASE_NOW)).toBe(true); // future skew
    expect(isPlanCheckGateOpen(cleanPlanState({ lastSweepAt: BASE_NOW - BILLING_GATE_MAX_STALE_MS }), cleanDirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ ackDirtyAt: 999 }), cleanDirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ hasOpenDisputes: true }), cleanDirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ nextPlanDueAt: BASE_NOW }), cleanDirty, BASE_NOW)).toBe(true);

    expect(isPlanMailGateOpen(cleanMailState(), cleanDirty, BASE_NOW)).toBe(false);
    expect(isPlanMailGateOpen(null, cleanDirty, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState(), null, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ lastSweepAt: BASE_NOW + 1 }), cleanDirty, BASE_NOW)).toBe(true); // future skew
    expect(isPlanMailGateOpen(cleanMailState({ lastSweepAt: BASE_NOW - BILLING_GATE_MAX_STALE_MS }), cleanDirty, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ ackDirtyAt: 999 }), cleanDirty, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ planMailPending: true }), cleanDirty, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ nextMailDueAt: BASE_NOW }), cleanDirty, BASE_NOW)).toBe(true);
  });
});

describe("createSsmBillingGate (single-writer SSM parameters)", () => {
  it("handles ParameterNotFound vs AccessDeniedException and writes bounded single-writer dirty signals", async () => {
    const stored = new Map<string, string>();
    let failAccessDenied = false;
    const abortSignals: Array<AbortSignal | undefined> = [];
    const send = vi.fn<SsmBillingGateClient["send"]>(async (cmd, opts) => {
      abortSignals.push(opts?.abortSignal);
      if (failAccessDenied) {
        const err = new Error("Access denied");
        err.name = "AccessDeniedException";
        throw err;
      }
      if (cmd instanceof GetParameterCommand) {
        const name = cmd.input.Name ?? "";
        if (!stored.has(name)) {
          const err = new Error("not found");
          err.name = "ParameterNotFound";
          throw err;
        }
        return { Parameter: { Value: stored.get(name) } };
      }
      if (cmd instanceof PutParameterCommand) {
        stored.set(cmd.input.Name ?? "", cmd.input.Value ?? "");
        return {};
      }
      return {};
    });

    const gate = createSsmBillingGate({
      region: "ap-southeast-2",
      prefix: "/papa/prod/billing-gate",
      client: { send },
      now: () => BASE_NOW,
    });

    // Missing dirty parameter defaults to dirtyAt: 0; missing state returns null (fail-open).
    expect(await gate.readPlanDirty()).toEqual({ v: 1, dirtyAt: 0 });
    expect(await gate.readPlanState()).toBeNull();

    // Non-ParameterNotFound SSM error (AccessDeniedException) returns null on BOTH dirty and state (fail-open).
    failAccessDenied = true;
    expect(await gate.readPlanDirty()).toBeNull();
    expect(await gate.readMailDirty()).toBeNull();
    expect(await gate.readPlanState()).toBeNull();
    expect(await gate.readMailState()).toBeNull();
    expect(isPlanCheckGateOpen(cleanPlanState(), await gate.readPlanDirty(), BASE_NOW)).toBe(true);
    // markBillingGateDirty never throws even on SSM errors.
    await expect(markBillingGateDirty(gate, { plan: true, mail: true })).resolves.toBeUndefined();

    // Healthy writes target exact single-writer leaves and pass an AbortSignal timeout on dirty writes.
    failAccessDenied = false;
    abortSignals.length = 0;
    await markBillingGateDirty(gate, { plan: true, mail: true });
    expect(stored.get("/papa/prod/billing-gate/plan-dirty")).toBe(JSON.stringify({ v: 1, dirtyAt: BASE_NOW }));
    expect(stored.get("/papa/prod/billing-gate/mail-dirty")).toBe(JSON.stringify({ v: 1, dirtyAt: BASE_NOW }));
    expect(abortSignals.every((s) => s instanceof AbortSignal)).toBe(true);
  });
});

describe("runGatedPlanCheck", () => {
  it("skips Aurora with zero DB calls when gate is clean, ignoring test-mode and canceled Stripe subs", async () => {
    const { gate } = makeInMemoryGate();
    const testModeSub = { id: "sub_test", livemode: false, status: "active", customer: "cus_1", metadata: { org_id: "org_1" } } as unknown as StripeSubscription;
    const canceledSub = { id: "sub_end", livemode: true, status: "canceled", customer: "cus_2", metadata: { org_id: "org_2" } } as unknown as StripeSubscription;
    const deps = makePlanCheckDeps({ gate });
    vi.mocked(deps.stripe.listSubscriptionsSince).mockResolvedValueOnce({ subscriptions: [testModeSub, canceledSub], cut: false });

    const res = await runGatedPlanCheck(deps);
    expect(res).toEqual({ checked: 0, corrected: 0, missing: 0, failed: 0, left: 0, skipped: "gate_clean" });
    expect(deps.stripe.listDisputesSince).toHaveBeenCalledTimes(2);
    expect(deps.stripe.listSubscriptionsSince).toHaveBeenCalledTimes(1);
    expect(deps.store.listPlansToCheck).not.toHaveBeenCalled();
    expect(deps.store.listOpenDisputes).not.toHaveBeenCalled();
    expect(deps.store.getPlanCheckGateSummary).not.toHaveBeenCalled();
  });

  it("reuses preflight Stripe disputes, subscriptions, and remaining budget without a second Stripe list call", async () => {
    let clock = BASE_NOW;
    const { gate } = makeInMemoryGate();
    const deps = makePlanCheckDeps({ gate, now: () => clock, budgetMs: 20_000 });
    vi.mocked(deps.stripe.listDisputesSince)
      .mockImplementationOnce(async () => {
        clock += 5_000; // preflight takes 5s
        return { disputes: [{ id: "dp_1", orgId: "00000000-0000-4000-8000-000000000001", livemode: true }], cut: false };
      })
      .mockResolvedValueOnce({ disputes: [], cut: false });
    vi.mocked(deps.stripe.listSubscriptionsSince).mockResolvedValueOnce({ subscriptions: [], cut: false });

    const res = await runGatedPlanCheck(deps);
    expect(res.skipped).toBeUndefined();
    // Preflight listed disputes (2 calls) and subscriptions (1 call) — checkPlans MUST NOT re-list them!
    expect(deps.stripe.listDisputesSince).toHaveBeenCalledTimes(2);
    expect(deps.stripe.listSubscriptionsSince).toHaveBeenCalledTimes(1);
    expect(deps.store.listPlansToCheck).toHaveBeenCalledTimes(1);
    expect(deps.store.setOrgDispute).toHaveBeenCalledTimes(1);
    expect(gate.writePlanState).toHaveBeenCalledTimes(1);
  });

  it("preserves concurrent webhook plan-dirty written during a PlanCheck scan so the next hour wakes Aurora", async () => {
    const { gate, getPlanState, setPlanDirty } = makeInMemoryGate({
      planDirty: { v: 1, dirtyAt: 2_000 },
      planState: cleanPlanState({ ackDirtyAt: 1_000 }),
    });
    const deps = makePlanCheckDeps({ gate });
    // Simulate a Stripe webhook arriving mid-scan and bumping plan-dirty to 5_000.
    vi.mocked(deps.store.listPlansToCheck).mockImplementationOnce(async () => {
      setPlanDirty({ v: 1, dirtyAt: 5_000 });
      return [];
    });

    await runGatedPlanCheck(deps);
    expect(getPlanState()?.ackDirtyAt).toBe(2_000);
    // Next hour: plan-dirty (5_000) > plan-state.ackDirtyAt (2_000) -> gate MUST be open!
    expect(isPlanCheckGateOpen(getPlanState(), await gate.readPlanDirty(), BASE_NOW + HOUR_MS)).toBe(true);
  });

  it("always runs Aurora on the 18:00 UTC daily sweep or force=true, and does not mark clean when failed > 0", async () => {
    const { gate } = makeInMemoryGate({
      planState: cleanPlanState({ lastSweepAt: DAILY_NOW - HOUR_MS, nextPlanDueAt: DAILY_NOW + DAY_MS }),
    });
    const dailyDeps = makePlanCheckDeps({ gate, now: () => DAILY_NOW });
    const dailyRes = await runGatedPlanCheck(dailyDeps);
    expect(dailyRes.skipped).toBeUndefined();
    expect(dailyDeps.store.listPlansToCheck).toHaveBeenCalledTimes(1);
    expect(gate.writePlanState).toHaveBeenCalledTimes(1);

    const failGate = makeInMemoryGate({ planState: null });
    const failDeps = makePlanCheckDeps({ gate: failGate.gate });
    vi.mocked(failDeps.stripe.listSubscriptionsSince).mockRejectedValueOnce(new Error("stripe down"));
    const failRes = await runGatedPlanCheck(failDeps);
    expect(failRes.failed).toBeGreaterThan(0);
    expect(failGate.gate.writePlanState).not.toHaveBeenCalled();
  });
});

describe("runGatedPlanMail", () => {
  it("skips Aurora with zero DB calls when gate is clean outside 18:00 UTC", async () => {
    const { gate } = makeInMemoryGate();
    const deps = makePlanMailDeps({ gate });

    const res = await runGatedPlanMail(deps);
    expect(res).toEqual({ owed: 0, sent: 0, left: 0, failed: 0, incomplete: 0, skipped: "gate_clean" });
    expect(deps.store.listPlanDateOrgs).not.toHaveBeenCalled();
    expect(deps.store.listPlanMailsDue).not.toHaveBeenCalled();
    expect(deps.store.getPlanMailGateSummary).not.toHaveBeenCalled();
  });

  it("preserves concurrent mail-dirty written during a PlanMail scan so the next hour wakes Aurora", async () => {
    const { gate, getMailState, setMailDirty } = makeInMemoryGate({
      mailDirty: { v: 1, dirtyAt: 2_000 },
      mailState: cleanMailState({ ackDirtyAt: 1_000 }),
    });
    const deps = makePlanMailDeps({ gate });
    vi.mocked(deps.store.listPlanMailsDue).mockImplementationOnce(async () => {
      setMailDirty({ v: 1, dirtyAt: 9_000 });
      return [];
    });

    await runGatedPlanMail(deps);
    expect(getMailState()?.ackDirtyAt).toBe(2_000);
    expect(isPlanMailGateOpen(getMailState(), await gate.readMailDirty(), BASE_NOW + HOUR_MS)).toBe(true);
  });

  it("handles cold-resume budget exhaustion in PlanMail: returns incomplete > 0 and does NOT mark mail-state clean", async () => {
    const initialState = cleanMailState({ ackDirtyAt: 1_000, lastSweepAt: DAILY_NOW - HOUR_MS, planMailPending: false });
    const { gate, getMailState } = makeInMemoryGate({
      mailDirty: { v: 1, dirtyAt: 2_000 },
      mailState: initialState,
    });
    const deps = makePlanMailDeps({ gate, now: () => DAILY_NOW, dateBudgetMs: 0 });
    vi.mocked(deps.store.listPlanDateOrgs).mockResolvedValueOnce(["org-1", "org-2"]);

    const res = await runGatedPlanMail(deps);
    expect(res.incomplete).toBe(2);
    expect(deps.store.owePlanDateMails).not.toHaveBeenCalled();
    expect(deps.store.getPlanMailGateSummary).not.toHaveBeenCalled();
    // Must NOT advance ackDirtyAt or lastSweepAt, and must mark planMailPending: true so next hour retries.
    expect(getMailState()).toEqual({
      ...initialState,
      planMailPending: true,
    });
  });

  it("runs on force=true and preserves planMailPending when SES refuses mail", async () => {
    const initialState = cleanMailState({ ackDirtyAt: 1_000, lastSweepAt: BASE_NOW - HOUR_MS, planMailPending: false });
    const { gate, getMailState } = makeInMemoryGate({ mailState: initialState });
    const deps = makePlanMailDeps({ gate, force: true });
    vi.mocked(deps.store.listPlanMailsDue).mockResolvedValueOnce([{ orgId: "org-1", id: "mail-1" }]);
    vi.mocked(deps.store.claimPlanMail).mockResolvedValueOnce({
      kind: "payment_failed",
      facts: { plan: "solo" },
      to: "owner@example.test",
      workspaceName: "Acme",
      token: "tok-1",
    });
    vi.mocked(deps.send).mockResolvedValueOnce(false);

    const res = await runGatedPlanMail(deps);
    expect(res.left).toBe(1);
    expect(res.incomplete).toBe(1);
    expect(getMailState()?.planMailPending).toBe(true);
    expect(getMailState()?.lastSweepAt).toBe(initialState.lastSweepAt);
  });
});

describe("PgPapaStore gate summaries under Postgres RLS", () => {
  it("trial with 2 days left sets planMailPending=true; trial with 10 days left sets nextMailDueAt=trialEnd-3d", async () => {
    await withStore(async (store) => {
      const now = new Date("2026-12-20T10:00:00.000Z");

      // Trial with 10 days left -> not pending, nextMailDueAt = trialEnd - 3 days.
      const futureOrg = await store.createOrg("sub-trial-future", "future@example.test", { name: "Trial Future", slug: "trial-future" });
      const futureTrialEnd = new Date(now.getTime() + 10 * DAY_MS).toISOString();
      await store.updateOrgBilling(futureOrg.id, null, async () => ({
        stripeCustomerId: "cus_future",
        stripeSubscriptionId: "sub_future",
        plan: "solo",
        status: "trialing",
        extraBrands: 0,
        trialEnd: futureTrialEnd,
        currentPeriodEnd: futureTrialEnd,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        pending: null,
      }));
      const futureSummary = await store.getPlanMailGateSummary(now);
      expect(futureSummary.planMailPending).toBe(false);
      expect(futureSummary.nextMailDueAt).toBe(Date.parse(futureTrialEnd) - 3 * DAY_MS);

      // Trial with 2 days left (charge_soon due now, no charge_soon mail yet) -> planMailPending = true!
      const dueOrg = await store.createOrg("sub-trial-due", "due@example.test", { name: "Trial Due", slug: "trial-due" });
      const dueTrialEnd = new Date(now.getTime() + 2 * DAY_MS).toISOString();
      await store.updateOrgBilling(dueOrg.id, null, async () => ({
        stripeCustomerId: "cus_due",
        stripeSubscriptionId: "sub_due",
        plan: "solo",
        status: "trialing",
        extraBrands: 0,
        trialEnd: dueTrialEnd,
        currentPeriodEnd: dueTrialEnd,
        cancelAtPeriodEnd: false,
        cancelAt: null,
        pending: null,
      }));
      const dueSummary = await store.getPlanMailGateSummary(now);
      expect(dueSummary.planMailPending).toBe(true);
    });
  });

  it("past_due past 7-day window does NOT wake Aurora; active 15-min claimed_at keeps planMailPending=true", async () => {
    await withStore(async (store) => {
      const now = new Date();

      const oldOrg = await store.createOrg("sub-past-due", "pastdue@example.test", { name: "Past Due", slug: "past-due-old" });
      const periodEnd = new Date(now.getTime() + 20 * DAY_MS).toISOString();
      await store.updateOrgBilling(
        oldOrg.id,
        null,
        async () => ({
          stripeCustomerId: "cus_old",
          stripeSubscriptionId: "sub_old",
          plan: "team",
          status: "past_due",
          extraBrands: 0,
          trialEnd: null,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          cancelAt: null,
          pending: null,
        }),
        () => [{ kind: "payment_failed", key: `payment_failed:sub_old:${periodEnd}`, facts: { plan: "team" } }],
      );
      const dueMails = await store.listPlanMailsDue();
      expect(dueMails.length).toBe(1);
      const claimed = await store.claimPlanMail(oldOrg.id, dueMails[0]!.id);
      expect(claimed).not.toBeNull();
      // While claimed (active 15-min taken_at lock) and unsent -> planMailPending MUST stay true!
      const whileClaimed = await store.getPlanMailGateSummary(now);
      expect(whileClaimed.planMailPending).toBe(true);

      // Now mark it sent, and evaluate 10 days later (past the 7-day grace window).
      await store.markPlanMailSent(oldOrg.id, dueMails[0]!.id, claimed!.token);
      const afterWindow = new Date(now.getTime() + 10 * DAY_MS);
      const afterWindowSummary = await store.getPlanMailGateSummary(afterWindow);
      expect(afterWindowSummary).toEqual({ planMailPending: false, nextMailDueAt: null });

      // At day 2 after payment_failed -> nextMailDueAt = failedAt + 5 days (not pending yet).
      const day2 = new Date(now.getTime() + 2 * DAY_MS);
      const day2Summary = await store.getPlanMailGateSummary(day2);
      expect(day2Summary.planMailPending).toBe(false);
      expect(day2Summary.nextMailDueAt).not.toBeNull();
      expect(Math.abs(day2Summary.nextMailDueAt! - (now.getTime() + 5 * DAY_MS))).toBeLessThan(60_000);

      // At day 6 after payment_failed (inside 5-7d window, no read_only_soon yet) -> planMailPending = true!
      const day6 = new Date(now.getTime() + 6 * DAY_MS);
      const day6Summary = await store.getPlanMailGateSummary(day6);
      expect(day6Summary.planMailPending).toBe(true);

      // PlanCheck summary under app.plan_check RLS.
      const planSummary = await store.getPlanCheckGateSummary();
      expect(planSummary.hasOpenDisputes).toBe(false);
      expect(typeof planSummary.nextPlanDueAt).toBe("number");
    });
  });
});
