import { GetParameterCommand, PutParameterCommand } from "@aws-sdk/client-ssm";
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { PapaDb } from "../db/rls.js";
import { withStore } from "../db/test-store.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { PgPapaStore } from "../store/repository.js";
import type { PlanMailClaim } from "../store/repository.js";
import {
  BILLING_GATE_MAX_STALE_MS,
  createSsmBillingGate,
  isPlanCheckGateOpen,
  isPlanMailGateOpen,
  markBillingGateDirty,
  parsePlanCheckGateState,
  parsePlanMailGateState,
  type BillingDirtyVersion,
  type BillingGate,
  type PlanCheckGateState,
  type PlanMailGateState,
  type SsmBillingGateClient,
} from "./billing-gate.js";
import { PLAN_CHECK_MAX_LOOKBACK_MS, PLAN_CHECK_NEW_MS, PLAN_CHECK_PREFLIGHT_NEW_MS, runGatedPlanCheck, type GatedPlanCheckDeps } from "./plan-check.js";
import { runGatedPlanMail, sendPlanMails, type GatedPlanMailDeps } from "./plan-mail.js";
import { LOOKUP_KEY as PLAN_LOOKUP_KEY } from "./checkout.js";
import type { StripeSubscription } from "./stripe.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const BASE_NOW = Date.parse("2026-12-20T10:00:00.000Z"); // 10:00 UTC (non-daily)
const DAILY_NOW = Date.parse("2026-12-20T18:00:00.000Z"); // 18:00 UTC (daily sweep)

function cleanPlanState(overrides: Partial<PlanCheckGateState> = {}): PlanCheckGateState {
  return {
    v: 1,
    ackVersion: 5,
    hasOpenDisputes: false,
    nextPlanDueAt: BASE_NOW + 6 * HOUR_MS,
    lastSweepAt: BASE_NOW - HOUR_MS,
    retrySince: null,
    retryDisputeWindows: [],
    mailSignalPending: false,
    hasIncomplete: false,
    ...overrides,
  };
}

function cleanMailState(overrides: Partial<PlanMailGateState> = {}): PlanMailGateState {
  return {
    v: 1,
    ackVersion: 5,
    planMailPending: false,
    nextMailDueAt: BASE_NOW + 6 * HOUR_MS,
    lastSweepAt: BASE_NOW - HOUR_MS,
    ...overrides,
  };
}

function makeInMemoryGate(init?: {
  planDirty?: BillingDirtyVersion | null;
  mailDirty?: BillingDirtyVersion | null;
  planState?: PlanCheckGateState | null;
  mailState?: PlanMailGateState | null;
}) {
  let planDirty: BillingDirtyVersion | null = init?.planDirty === undefined ? { version: 5 } : init.planDirty;
  let mailDirty: BillingDirtyVersion | null = init?.mailDirty === undefined ? { version: 5 } : init.mailDirty;
  let planState: PlanCheckGateState | null = init?.planState === undefined ? cleanPlanState() : init.planState;
  let mailState: PlanMailGateState | null = init?.mailState === undefined ? cleanMailState() : init.mailState;
  const gate: BillingGate = {
    readPlanDirty: vi.fn(async () => planDirty),
    readMailDirty: vi.fn(async () => mailDirty),
    readPlanState: vi.fn(async () => planState),
    writePlanState: vi.fn(async (s) => { planState = s; }),
    readMailState: vi.fn(async () => mailState),
    writeMailState: vi.fn(async (s) => { mailState = s; }),
    markPlanDirty: vi.fn(async () => { planDirty = { version: (planDirty?.version ?? 0) + 1 }; }),
    markMailDirty: vi.fn(async () => { mailDirty = { version: (mailDirty?.version ?? 0) + 1 }; }),
  };
  return {
    gate,
    getPlanDirty: () => planDirty,
    getMailDirty: () => mailDirty,
    getPlanState: () => planState,
    getMailState: () => mailState,
    setPlanDirty: (d: BillingDirtyVersion | null) => { planDirty = d; },
    setMailDirty: (d: BillingDirtyVersion | null) => { mailDirty = d; },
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
  it("rejects missing, invalid JSON, wrong version, and negative/non-integer fields", () => {
    expect(parsePlanCheckGateState(undefined)).toBeNull();
    expect(parsePlanCheckGateState("{bad")).toBeNull();
    expect(parsePlanCheckGateState(JSON.stringify({ v: 2, ackVersion: 1, hasOpenDisputes: false, nextPlanDueAt: null, lastSweepAt: 1 }))).toBeNull();
    expect(parsePlanCheckGateState(JSON.stringify({ v: 1, ackVersion: 1.5, hasOpenDisputes: false, nextPlanDueAt: null, lastSweepAt: 1 }))).toBeNull();
    expect(parsePlanCheckGateState(JSON.stringify({ v: 1, ackVersion: -1, hasOpenDisputes: false, nextPlanDueAt: null, lastSweepAt: 1 }))).toBeNull();
    expect(parsePlanMailGateState(JSON.stringify({ v: 1, ackVersion: 1, planMailPending: "yes", nextMailDueAt: null, lastSweepAt: 1 }))).toBeNull();
    expect(parsePlanCheckGateState(JSON.stringify(cleanPlanState()))).toEqual(cleanPlanState());
    expect(parsePlanMailGateState(JSON.stringify(cleanMailState()))).toEqual(cleanMailState());
  });

  it("fails open on missing state/dirty, future clock skew, staleness, unacknowledged version, retrySince/hasIncomplete, pending, or due timestamps", () => {
    const dirty: BillingDirtyVersion = { version: 5 };
    expect(isPlanCheckGateOpen(null, dirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState(), null, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ lastSweepAt: BASE_NOW + 1_000 }), dirty, BASE_NOW)).toBe(true); // future skew
    expect(isPlanCheckGateOpen(cleanPlanState({ lastSweepAt: BASE_NOW - BILLING_GATE_MAX_STALE_MS }), dirty, BASE_NOW)).toBe(true); // stale
    expect(isPlanCheckGateOpen(cleanPlanState({ ackVersion: 4 }), { version: 5 }, BASE_NOW)).toBe(true); // dirty version > ackVersion
    expect(isPlanCheckGateOpen(cleanPlanState({ hasOpenDisputes: true }), dirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ hasIncomplete: true }), dirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ retrySince: BASE_NOW - DAY_MS }), dirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ nextPlanDueAt: BASE_NOW }), dirty, BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState(), dirty, BASE_NOW)).toBe(false);

    expect(isPlanMailGateOpen(null, dirty, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState(), null, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ lastSweepAt: BASE_NOW + 1_000 }), dirty, BASE_NOW)).toBe(true); // future skew
    expect(isPlanMailGateOpen(cleanMailState({ lastSweepAt: BASE_NOW - BILLING_GATE_MAX_STALE_MS }), dirty, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ ackVersion: 4 }), { version: 5 }, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ planMailPending: true }), dirty, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ nextMailDueAt: BASE_NOW }), dirty, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState(), dirty, BASE_NOW)).toBe(false);
  });
});

describe("createSsmBillingGate (atomic server-assigned Parameter.Version)", () => {
  it("uses strictly monotonic server-assigned SSM Version so out-of-order concurrent writes can never lose dirty signals", async () => {
    const versions = new Map<string, number>([["/papa/prod/billing-gate/plan-dirty", 1], ["/papa/prod/billing-gate/mail-dirty", 1]]);
    const values = new Map<string, string>();
    const send = vi.fn<SsmBillingGateClient["send"]>(async (command) => {
      if (command instanceof PutParameterCommand) {
        const name = command.input.Name!;
        values.set(name, command.input.Value!);
        versions.set(name, (versions.get(name) ?? 0) + 1);
        return {};
      }
      const name = command.input.Name!;
      const version = versions.get(name);
      if (version === undefined) {
        const err = new Error("missing");
        err.name = "ParameterNotFound";
        throw err;
      }
      return { Parameter: { Value: values.get(name) ?? "init", Version: version } };
    });

    const gate = createSsmBillingGate({ region: "ap-southeast-2", prefix: "/papa/prod/billing-gate", client: { send } });
    expect(await gate.readPlanDirty()).toEqual({ version: 1 });

    // Two concurrent Lambdas call markPlanDirty() in parallel; server increments Version atomically to 2 then 3.
    await Promise.all([gate.markPlanDirty(), gate.markPlanDirty()]);
    expect(await gate.readPlanDirty()).toEqual({ version: 3 });
    expect(isPlanCheckGateOpen(cleanPlanState({ ackVersion: 2 }), await gate.readPlanDirty(), BASE_NOW)).toBe(true);
    expect(isPlanCheckGateOpen(cleanPlanState({ ackVersion: 3 }), await gate.readPlanDirty(), BASE_NOW)).toBe(false);
  });

  it("fails open (returns null) on ParameterNotFound and AccessDeniedException, and retries throttling once inside 1.5s budget", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let putCalls = 0;
    const send = vi.fn<SsmBillingGateClient["send"]>(async (command, opts) => {
      if (command instanceof GetParameterCommand) {
        const err = new Error("boom");
        err.name = command.input.Name?.endsWith("plan-dirty") ? "ParameterNotFound" : "AccessDeniedException";
        throw err;
      }
      expect(opts?.abortSignal).toBeDefined();
      putCalls += 1;
      if (putCalls === 1) {
        const err = new Error("slow down");
        err.name = "ThrottlingException";
        throw err;
      }
      return {};
    });

    const gate = createSsmBillingGate({ region: "ap-southeast-2", prefix: "/papa/prod/billing-gate", client: { send }, dirtyTimeoutMs: 1_500 });
    expect(await gate.readPlanDirty()).toBeNull(); // ParameterNotFound -> null -> fail open!
    expect(await gate.readPlanState()).toBeNull(); // AccessDeniedException -> null -> fail open!
    await markBillingGateDirty(gate, { plan: true, mail: false });
    expect(putCalls).toBe(2); // retried once on ThrottlingException
    errSpy.mockRestore();
    warnSpy.mockRestore();
  });
});

describe("runGatedPlanCheck", () => {
  it("skips Aurora with zero DB calls when gate is clean, ignoring test-mode and canceled Stripe subs", async () => {
    const { gate } = makeInMemoryGate();
    const deps = makePlanCheckDeps({ gate });
    (deps.stripe.listSubscriptionsSince as ReturnType<typeof vi.fn>).mockResolvedValue({
      subscriptions: [
        { id: "sub_test", livemode: false, status: "active", customer: "cus_1", metadata: { orgId: "org_1" }, items: { data: [] } } as unknown as StripeSubscription,
        { id: "sub_ended", livemode: true, status: "canceled", customer: "cus_1", metadata: { orgId: "org_1" }, items: { data: [] } } as unknown as StripeSubscription,
      ],
      cut: false,
    });
    const res = await runGatedPlanCheck(deps);
    expect(res).toEqual({ checked: 0, corrected: 0, missing: 0, failed: 0, left: 0, skipped: "gate_clean" });
    expect(deps.store.listPlansToCheck).not.toHaveBeenCalled();
    expect(deps.store.listOpenDisputes).not.toHaveBeenCalled();
  });

  it("reuses preflight Stripe disputes, subscriptions, and remaining budget without a second Stripe list call", async () => {
    let clock = BASE_NOW;
    const { gate } = makeInMemoryGate();
    const deps = makePlanCheckDeps({ gate, now: () => clock, budgetMs: 45_000 });
    (deps.stripe.listDisputesSince as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      clock += 3_000;
      return { disputes: [{ id: "dp_1", orgId: "org_1", livemode: true }], cut: false };
    });
    (deps.stripe.listSubscriptionsSince as ReturnType<typeof vi.fn>).mockResolvedValue({ subscriptions: [], cut: false });
    await runGatedPlanCheck(deps);
    expect(deps.stripe.listDisputesSince).toHaveBeenCalledTimes(2);
    expect(deps.stripe.listSubscriptionsSince).toHaveBeenCalledTimes(1);
    expect(deps.store.listPlansToCheck).toHaveBeenCalledTimes(1);
  });

  it("signals mail-dirty whenever PlanCheck commits a correction (corrected > 0)", async () => {
    const { gate, getMailDirty } = makeInMemoryGate({ planState: cleanPlanState({ ackVersion: 1 }), planDirty: { version: 2 } });
    const deps = makePlanCheckDeps({ gate });
    const orgUuid = "11111111-1111-4111-8111-111111111111";
    (deps.store.listPlansToCheck as ReturnType<typeof vi.fn>).mockResolvedValue([{ orgId: orgUuid, subscriptionId: "sub_1" }]);
    (deps.stripe.fetchSubscription as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "sub_1",
      livemode: true,
      status: "past_due",
      customer: "cus_1",
      metadata: { papa_org_id: orgUuid },
      items: { data: [{ price: { lookup_key: PLAN_LOOKUP_KEY.team }, quantity: 1, current_period_end: Math.floor((BASE_NOW + 10 * DAY_MS) / 1000) }] },
    } as unknown as StripeSubscription);
    (deps.store.updateOrgBilling as ReturnType<typeof vi.fn>).mockResolvedValue("saved");

    const res = await runGatedPlanCheck(deps);
    expect(res.corrected).toBe(1);
    expect(gate.markMailDirty).toHaveBeenCalledTimes(1);
    expect(getMailDirty()?.version).toBe(6); // bumped from 5 -> 6
  });

  it("preserves concurrent webhook plan-dirty written during a PlanCheck scan so the next hour wakes Aurora", async () => {
    const { gate, getPlanState } = makeInMemoryGate({ planDirty: { version: 5 }, planState: cleanPlanState({ ackVersion: 4 }) });
    const deps = makePlanCheckDeps({ gate });
    (deps.store.listPlansToCheck as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      await gate.markPlanDirty(); // webhook bumps plan-dirty version 5 -> 6 mid-scan
      return [];
    });
    await runGatedPlanCheck(deps);
    expect(getPlanState()?.ackVersion).toBe(5);
    expect(isPlanCheckGateOpen(getPlanState(), await gate.readPlanDirty(), BASE_NOW + HOUR_MS)).toBe(true);
  });

  it("persists retrySince and hasIncomplete when PlanCheck fails so no 48h subscription window ages out", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { gate, getPlanState } = makeInMemoryGate({ planDirty: { version: 5 }, planState: cleanPlanState({ ackVersion: 4 }) });
    const deps1 = makePlanCheckDeps({ gate, now: () => BASE_NOW });
    (deps1.stripe.listSubscriptionsSince as ReturnType<typeof vi.fn>).mockRejectedValue(new Error("stripe_503"));
    const r1 = await runGatedPlanCheck(deps1);
    expect(r1.failed).toBeGreaterThan(0);
    expect(getPlanState()?.hasIncomplete).toBe(true);
    expect(getPlanState()?.retrySince).toBe(BASE_NOW - PLAN_CHECK_PREFLIGHT_NEW_MS);
    expect(getPlanState()?.ackVersion).toBe(4); // NOT advanced!

    // Next hour: gate stays open via retrySince/hasIncomplete and scans from the earlier retrySince timestamp!
    const nextHour = BASE_NOW + HOUR_MS;
    const deps2 = makePlanCheckDeps({ gate, now: () => nextHour });
    const r2 = await runGatedPlanCheck(deps2);
    expect(r2.failed).toBe(0);
    expect(deps2.stripe.listSubscriptionsSince).toHaveBeenCalledWith(BASE_NOW - PLAN_CHECK_PREFLIGHT_NEW_MS, expect.any(Number));
    expect(getPlanState()?.hasIncomplete).toBe(false);
    expect(getPlanState()?.retrySince).toBeNull();
    expect(getPlanState()?.ackVersion).toBe(5);
    errSpy.mockRestore();
  });

  it("always runs Aurora on force=true outside 18:00 UTC (dedicated non-daily force test)", async () => {
    const { gate } = makeInMemoryGate(); // gate is completely clean at 10:00 UTC
    const deps = makePlanCheckDeps({ gate, now: () => BASE_NOW, force: true });
    const res = await runGatedPlanCheck(deps);
    expect(res.skipped).toBeUndefined();
    expect(deps.store.listPlansToCheck).toHaveBeenCalledTimes(1);
    expect(gate.writePlanState).toHaveBeenCalledTimes(1);
  });

  it("always runs Aurora on the 18:00 UTC daily sweep even when gate is clean", async () => {
    const { gate } = makeInMemoryGate({ planState: cleanPlanState({ lastSweepAt: DAILY_NOW - HOUR_MS }) });
    const deps = makePlanCheckDeps({ gate, now: () => DAILY_NOW });
    const res = await runGatedPlanCheck(deps);
    expect(res.skipped).toBeUndefined();
    expect(deps.store.listPlansToCheck).toHaveBeenCalledTimes(1);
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
  });

  it("preserves concurrent mail-dirty written during a PlanMail scan so the next hour wakes Aurora", async () => {
    const { gate, getMailState } = makeInMemoryGate({ mailDirty: { version: 5 }, mailState: cleanMailState({ ackVersion: 4 }) });
    const deps = makePlanMailDeps({ gate });
    (deps.store.listPlanDateOrgs as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      await gate.markMailDirty(); // webhook bumps mail-dirty version 5 -> 6 mid-scan
      return [];
    });
    await runGatedPlanMail(deps);
    expect(getMailState()?.ackVersion).toBe(5);
    expect(isPlanMailGateOpen(getMailState(), await gate.readMailDirty(), BASE_NOW + HOUR_MS)).toBe(true);
  });

  it("starts the 8s scan budget AFTER listPlanDateOrgs returns so a 20s Aurora cold resume succeeds on the first try", async () => {
    let clock = BASE_NOW;
    const { gate, getMailState } = makeInMemoryGate({ mailDirty: { version: 6 }, mailState: cleanMailState({ ackVersion: 5 }) });
    const deps = makePlanMailDeps({ gate, now: () => clock, dateBudgetMs: 8_000 });
    (deps.store.listPlanDateOrgs as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      clock += 20_000; // simulate 20s Aurora Serverless v2 cold resume!
      return ["org_1", "org_2"];
    });
    (deps.store.owePlanDateMails as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      clock += 50;
      return 1;
    });
    const res = await runGatedPlanMail(deps);
    expect(res.owed).toBe(2);
    expect(res.incomplete).toBe(0);
    expect(getMailState()?.ackVersion).toBe(6);
  });

  it("handles mid-loop budget exhaustion in PlanMail: returns incomplete > 0 and does NOT mark mail-state clean", async () => {
    let clock = BASE_NOW;
    const { gate, getMailState } = makeInMemoryGate({ mailDirty: { version: 6 }, mailState: cleanMailState({ ackVersion: 5, planMailPending: false }) });
    const deps = makePlanMailDeps({ gate, now: () => clock, dateBudgetMs: 1_000 });
    (deps.store.listPlanDateOrgs as ReturnType<typeof vi.fn>).mockResolvedValue(["org_1", "org_2"]);
    (deps.store.owePlanDateMails as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      clock += 2_000; // exceeds 1s budget after first org
      return 0;
    });
    const res = await runGatedPlanMail(deps);
    expect(res.incomplete).toBe(1);
    expect(getMailState()?.planMailPending).toBe(true);
    expect(getMailState()?.ackVersion).toBe(5); // NOT advanced!
  });

  it("runs on force=true and preserves planMailPending when SES refuses mail", async () => {
    const { gate, getMailState } = makeInMemoryGate();
    const deps = makePlanMailDeps({ gate, force: true });
    (deps.store.listPlanMailsDue as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: "pm_1", orgId: "org_1" }]);
    (deps.store.claimPlanMail as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "pm_1", orgId: "org_1", kind: "payment_failed", to: "owner@example.com", token: "tok_1", facts: { plan: "team" },
    });
    (deps.send as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    const res = await runGatedPlanMail(deps);
    expect(res.left).toBe(1);
    expect(res.incomplete).toBe(1);
    expect(getMailState()?.planMailPending).toBe(true);
  });
});

describe("PgPapaStore batched active-org gate summaries under Postgres RLS", () => {
  it("trial with 2 days left sets planMailPending=true; trial with 10 days left sets nextMailDueAt=trialEnd-3d", async () => {
    await withStore(async (store) => {
      const org = await store.createOrg("sub-trial", "owner@trial.test", { name: "Trial Co", slug: "trial-co" });
      const trialEnd2d = new Date(BASE_NOW + 2 * DAY_MS).toISOString();
      await store.updateOrgBilling(
        org.id,
        { id: "evt_trial_1", type: "customer.subscription.created" },
        async () => ({
          stripeCustomerId: "cus_trial",
          stripeSubscriptionId: "sub_trial",
          plan: "team",
          status: "trialing",
          extraBrands: 0,
          trialEnd: trialEnd2d,
          currentPeriodEnd: trialEnd2d,
          cancelAtPeriodEnd: false,
          cancelAt: null,
          pending: null,
        }),
        () => [],
      );
      const s1 = await store.getPlanMailGateSummary(new Date(BASE_NOW));
      expect(s1.planMailPending).toBe(true);

      const trialEnd10d = new Date(BASE_NOW + 10 * DAY_MS).toISOString();
      await store.updateOrgBilling(
        org.id,
        { id: "evt_trial_2", type: "customer.subscription.updated" },
        async () => ({
          stripeCustomerId: "cus_trial",
          stripeSubscriptionId: "sub_trial",
          plan: "team",
          status: "trialing",
          extraBrands: 0,
          trialEnd: trialEnd10d,
          currentPeriodEnd: trialEnd10d,
          cancelAtPeriodEnd: false,
          cancelAt: null,
          pending: null,
        }),
        () => [],
      );
      const s2 = await store.getPlanMailGateSummary(new Date(BASE_NOW));
      expect(s2.planMailPending).toBe(false);
      expect(s2.nextMailDueAt).toBe(Date.parse(trialEnd10d) - 3 * DAY_MS);
    });
  });

  it("past_due past 7-day window does NOT wake Aurora; active claimed_at keeps planMailPending=true; closed orgs are excluded", async () => {
    await withStore(async (store) => {
      const org = await store.createOrg("sub-pd", "owner@pd.test", { name: "PastDue Co", slug: "pastdue-co" });
      const periodEnd = new Date(BASE_NOW + 30 * DAY_MS).toISOString();
      await store.updateOrgBilling(
        org.id,
        { id: "evt_pd_1", type: "customer.subscription.updated" },
        async () => ({
          stripeCustomerId: "cus_pd",
          stripeSubscriptionId: "sub_pd",
          plan: "team",
          status: "past_due",
          extraBrands: 0,
          trialEnd: null,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          cancelAt: null,
          pending: null,
        }),
        () => [{ kind: "payment_failed", key: `payment_failed:sub_pd:${periodEnd}`, facts: { plan: "team" } }],
      );

      const nowReal = Date.now();
      const due = await store.listPlanMailsDue();
      expect(due.length).toBe(1);
      const claimed = await store.claimPlanMail(org.id, due[0]!.id);
      expect(claimed).not.toBeNull();

      // Active 15-min claimed_at lock must STILL keep planMailPending = true
      const whileClaimed = await store.getPlanMailGateSummary(new Date(nowReal));
      expect(whileClaimed.planMailPending).toBe(true);

      // Mark payment_failed sent -> day +2 schedules nextMailDueAt at failedAt + 5d; day +10 (past 7d grace) does NOT wake Aurora
      await store.markPlanMailSent(org.id, due[0]!.id, claimed!.token);
      const day2 = await store.getPlanMailGateSummary(new Date(nowReal + 2 * DAY_MS));
      expect(day2.planMailPending).toBe(false);
      expect(day2.nextMailDueAt).not.toBeNull();
      const day10 = await store.getPlanMailGateSummary(new Date(nowReal + 10 * DAY_MS));
      expect(day10.planMailPending).toBe(false);
      expect(day10.nextMailDueAt).toBeNull();

      // Closed workspace with unsent mail or due trial must NOT wake Aurora
      await store.closeOrg(org.id, "sub-pd", org.slug);
      const afterClose = await store.getPlanMailGateSummary(new Date(nowReal + 2 * DAY_MS));
      expect(afterClose.planMailPending).toBe(false);
      expect(afterClose.nextMailDueAt).toBeNull();
    });
  });

  it("0049 RLS scope: app.plan_mail cannot read sent mail history or organisations; app.billing_gate_summary excludes closed orgs; tenant RLS stays isolated", async () => {
    await withStore(async (store, pg) => {
      const activeOrg = await store.createOrg("sub-active", "owner@active.test", { name: "Active Co", slug: "active-co" });
      const closedOrg = await store.createOrg("sub-closed", "owner@closed.test", { name: "Closed Co", slug: "closed-co" });
      const periodEnd = new Date(BASE_NOW + 30 * DAY_MS).toISOString();
      for (const [org, id] of [[activeOrg, "act"], [closedOrg, "cls"]] as const) {
        await store.updateOrgBilling(
          org.id,
          { id: `evt_rls_${id}`, type: "customer.subscription.updated" },
          async () => ({
            stripeCustomerId: `cus_${id}`,
            stripeSubscriptionId: `sub_${id}`,
            plan: "team",
            status: "past_due",
            extraBrands: 0,
            trialEnd: null,
            currentPeriodEnd: periodEnd,
            cancelAtPeriodEnd: false,
            cancelAt: null,
            pending: null,
          }),
          () => [{ kind: "payment_failed", key: `payment_failed:sub_${id}:${periodEnd}`, facts: { plan: "team" } }],
        );
      }

      // Mark both payment_failed mails as sent (so they become historical sent reminders)
      const due = await store.listPlanMailsDue();
      expect(due).toHaveLength(2);
      for (const row of due) {
        const claim = await store.claimPlanMail(row.orgId, row.id);
        expect(claim).not.toBeNull();
        await store.markPlanMailSent(row.orgId, row.id, claim!.token);
      }
      // Close closedOrg
      await store.closeOrg(closedOrg.id, "sub-closed", closedOrg.slug);

      // 1. Ordinary tenant reads/writes remain 100% isolated
      await pg.exec("BEGIN");
      await pg.query("SELECT set_config('app.org_id', $1, true)", [activeOrg.id]);
      const tenantOwn = await pg.query<{ org_id: string }>("SELECT org_id FROM plan_mail");
      expect(tenantOwn.rows.map((r) => r.org_id)).toEqual([activeOrg.id]);
      const crossUpdate = await pg.query("UPDATE plan_mail SET taken_at = now() WHERE org_id = $1 RETURNING id", [closedOrg.id]);
      expect(crossUpdate.rows).toHaveLength(0);
      await pg.exec("COMMIT");

      // 2. With only app.plan_mail enabled, papa_app CANNOT read sent mail history or organisations
      await pg.exec("BEGIN");
      await pg.exec("SELECT set_config('app.plan_mail', 'on', true)");
      const planMailHistory = await pg.query("SELECT id FROM plan_mail");
      expect(planMailHistory.rows).toHaveLength(0);
      const planMailOrgs = await pg.query("SELECT id FROM organisations");
      expect(planMailOrgs.rows).toHaveLength(0);
      await pg.exec("COMMIT");

      // 3. Under app.billing_gate_summary = '1', ONLY active open workspace history is visible; closed workspace is excluded
      await pg.exec("BEGIN");
      await pg.exec("SELECT set_config('app.billing_gate_summary', '1', true)");
      const summaryMail = await pg.query<{ org_id: string }>("SELECT org_id FROM plan_mail");
      expect(summaryMail.rows.map((r) => r.org_id)).toEqual([activeOrg.id]);
      const summaryOrgs = await pg.query<{ id: string }>("SELECT id FROM organisations");
      expect(summaryOrgs.rows.map((r) => r.id)).toEqual([activeOrg.id]);
      await pg.exec("COMMIT");

      // 4. Sent mail and ordinary tenant context cannot use plan_mail_send_eligible as a workspace status oracle
      const sentMailId = due.find((r) => r.orgId === activeOrg.id)!.id;
      await pg.exec("BEGIN");
      await pg.exec("SELECT set_config('app.plan_mail', 'on', true)");
      const sentOracle = await pg.query<{ ok: boolean }>(
        "SELECT plan_mail_send_eligible($1, $2) AS ok",
        [sentMailId, activeOrg.id],
      );
      expect(sentOracle.rows[0]?.ok).toBe(false);
      await pg.exec("COMMIT");

      await pg.exec("BEGIN");
      await pg.query("SELECT set_config('app.org_id', $1, true)", [activeOrg.id]);
      const tenantOracle = await pg.query<{ ok: boolean }>(
        "SELECT plan_mail_send_eligible($1, $2) AS ok",
        [sentMailId, activeOrg.id],
      );
      expect(tenantOracle.rows[0]?.ok).toBe(false);
      await pg.exec("COMMIT");

      // 5. Summary transaction summarizes active open workspace accurately while excluding closed workspace
      const summary = await store.getPlanMailGateSummary(new Date(Date.now() + 2 * DAY_MS));
      expect(summary.planMailPending).toBe(false);
      expect(summary.nextMailDueAt).not.toBeNull();
    });
  });

  it("0049 RLS sender scope: recent unsent mail is hidden from listPlanMailsDue while workspace is closed, and becomes eligible again after restore", async () => {
    await withStore(async (store, pg) => {
      const org = await store.createOrg("sub-close-restore", "owner@cr.test", { name: "Restore Co", slug: "restore-co" });
      const periodEnd = new Date(BASE_NOW + 30 * DAY_MS).toISOString();
      await store.updateOrgBilling(
        org.id,
        { id: "evt_unsent_cr", type: "customer.subscription.updated" },
        async () => ({
          stripeCustomerId: "cus_cr",
          stripeSubscriptionId: "sub_cr",
          plan: "team",
          status: "past_due",
          extraBrands: 0,
          trialEnd: null,
          currentPeriodEnd: periodEnd,
          cancelAtPeriodEnd: false,
          cancelAt: null,
          pending: null,
        }),
        () => [{ kind: "payment_failed", key: `payment_failed:sub_cr:${periodEnd}`, facts: { plan: "team" } }],
      );

      // Unsent mail is visible while workspace is active
      expect(await store.listPlanMailsDue()).toHaveLength(1);

      // Close workspace WITHOUT sending the mail -> sender cannot see it AND organisations stays private under app.plan_mail
      await store.closeOrg(org.id, "sub-close-restore", org.slug);
      expect(await store.listPlanMailsDue()).toEqual([]);
      await pg.exec("BEGIN");
      await pg.exec("SELECT set_config('app.plan_mail', 'on', true)");
      expect((await pg.query("SELECT id FROM plan_mail")).rows).toHaveLength(0);
      expect((await pg.query("SELECT id FROM organisations")).rows).toHaveLength(0);
      await pg.exec("COMMIT");

      // Restore workspace -> unsent mail becomes eligible again for listPlanMailsDue and claimPlanMail
      await store.restoreOrg(org.id, "sub-close-restore");
      const dueAfterRestore = await store.listPlanMailsDue();
      expect(dueAfterRestore).toHaveLength(1);
      const claim = await store.claimPlanMail(dueAfterRestore[0]!.orgId, dueAfterRestore[0]!.id);
      expect(claim).not.toBeNull();
    });
  });

  it("0049 RLS Aurora parity: NOSUPERUSER NOBYPASSRLS migration owner still allows PlanMail sends for active orgs while hiding closed orgs and keeping organisations private", async () => {
    const pg = new PGlite();
    try {
      const dbDir = new URL("../db/", import.meta.url);
      const read = (file: string) => readFileSync(new URL(file, dbDir), "utf8");
      await pg.exec("CREATE ROLE papa_app NOSUPERUSER NOBYPASSRLS");
      await pg.exec("CREATE ROLE rds_iam");
      await pg.exec("CREATE ROLE papa_migrator CREATEROLE NOSUPERUSER NOBYPASSRLS");
      await pg.exec("GRANT CREATE, USAGE ON SCHEMA public TO papa_migrator");
      await pg.exec("GRANT rds_iam TO papa_migrator WITH ADMIN OPTION");
      await pg.exec("GRANT papa_app TO papa_migrator WITH ADMIN OPTION");
      // Run schema + migrations strictly as the non-superuser, non-bypassrls migration owner (matching Aurora RDS).
      await pg.exec("SET ROLE papa_migrator");
      await pg.exec(read("rls-init.sql"));
      for (const file of readdirSync(new URL("migrations/", dbDir)).sort()) {
        if (file.endsWith(".sql")) await pg.exec(read("migrations/" + file));
      }
      // Verify is_active_open_org is owned by a NOSUPERUSER NOBYPASSRLS role.
      const ownerRes = await pg.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
        `SELECT r.rolname, r.rolsuper, r.rolbypassrls
         FROM pg_proc p
         JOIN pg_roles r ON r.oid = p.proowner
         WHERE p.proname = 'plan_mail_send_eligible'`,
      );
      expect(ownerRes.rows).toEqual([{ rolname: "papa_migrator", rolsuper: false, rolbypassrls: false }]);

      // Switch to runtime app role (NOSUPERUSER NOBYPASSRLS).
      await pg.exec("RESET ROLE");
      await pg.exec("SET ROLE papa_app");
      const store = new PgPapaStore(drizzle(pg) as unknown as PapaDb, createTestEnvelopeVault());

      const activeOrg = await store.createOrg("sub-aurora-act", "act@aurora.test", { name: "Aurora Active", slug: "aurora-active" });
      const closedOrg = await store.createOrg("sub-aurora-cls", "cls@aurora.test", { name: "Aurora Closed", slug: "aurora-closed" });
      const periodEnd = new Date(BASE_NOW + 30 * DAY_MS).toISOString();
      for (const [org, tag] of [[activeOrg, "act"], [closedOrg, "cls"]] as const) {
        await store.updateOrgBilling(
          org.id,
          { id: `evt_aurora_${tag}`, type: "customer.subscription.updated" },
          async () => ({
            stripeCustomerId: `cus_au_${tag}`,
            stripeSubscriptionId: `sub_au_${tag}`,
            plan: "team",
            status: "past_due",
            extraBrands: 0,
            trialEnd: null,
            currentPeriodEnd: periodEnd,
            cancelAtPeriodEnd: false,
            cancelAt: null,
            pending: null,
          }),
          () => [{ kind: "payment_failed", key: `payment_failed:sub_au_${tag}:${periodEnd}`, facts: { plan: "team" } }],
        );
      }

      // Close closedOrg while both messages are unsent.
      await store.closeOrg(closedOrg.id, "sub-aurora-cls", closedOrg.slug);

      // Under app.plan_mail = 'on', activeOrg's mail IS visible and claimable; closedOrg's is hidden; organisations stays 0 rows for papa_app.
      const dueBeforeRestore = await store.listPlanMailsDue();
      expect(dueBeforeRestore.map((r) => r.orgId)).toEqual([activeOrg.id]);
      const activeClaim = await store.claimPlanMail(dueBeforeRestore[0]!.orgId, dueBeforeRestore[0]!.id);
      expect(activeClaim).not.toBeNull();
      await store.markPlanMailSent(dueBeforeRestore[0]!.orgId, dueBeforeRestore[0]!.id, activeClaim!.token);

      await pg.exec("BEGIN");
      await pg.exec("SELECT set_config('app.plan_mail', 'on', true)");
      expect((await pg.query("SELECT id FROM organisations")).rows).toHaveLength(0);
      expect((await pg.query("SELECT id FROM plan_mail")).rows).toHaveLength(0);
      await pg.exec("COMMIT");

      // After restoring closedOrg, its unsent mail becomes visible and claimable.
      await store.restoreOrg(closedOrg.id, "sub-aurora-cls");
      const dueAfterRestore = await store.listPlanMailsDue();
      expect(dueAfterRestore.map((r) => r.orgId)).toEqual([closedOrg.id]);
      const restoredClaim = await store.claimPlanMail(dueAfterRestore[0]!.orgId, dueAfterRestore[0]!.id);
      expect(restoredClaim).not.toBeNull();

      // Regression: a workspace that has NEVER queued mail cannot be probed for active/closed status
      // under app.plan_mail = 'on' before closure, while closed, or after restore.
      const noMailOrg = await store.createOrg("sub-aurora-nomail", "nomail@aurora.test", {
        name: "No Mail Co",
        slug: "no-mail-co",
      });
      const probeNoMail = async () => {
        await pg.exec("BEGIN");
        await pg.exec("SELECT set_config('app.plan_mail', 'on', true)");
        const res = await pg.query<{ ok: boolean }>(
          "SELECT plan_mail_send_eligible(gen_random_uuid(), $1) AS ok",
          [noMailOrg.id],
        );
        await pg.exec("COMMIT");
        return res.rows[0]?.ok;
      };
      expect(await probeNoMail()).toBe(false);
      await store.closeOrg(noMailOrg.id, "sub-aurora-nomail", noMailOrg.slug);
      expect(await probeNoMail()).toBe(false);
      await store.restoreOrg(noMailOrg.id, "sub-aurora-nomail");
      expect(await probeNoMail()).toBe(false);

      // Summary transaction also works cleanly under NOSUPERUSER NOBYPASSRLS migration owner.
      const summary = await store.getPlanMailGateSummary(new Date(Date.now() + 2 * DAY_MS));
      expect(summary.planMailPending).toBe(true);
    } finally {
      await pg.close();
    }
  });
});

describe("final distributed-systems edge cases (Checker 4 P1 + 4 P2)", () => {
  it("P2 #7: recreated SSM parameter at Version 1 against old ackVersion 17 fails open", () => {
    expect(isPlanCheckGateOpen(cleanPlanState({ ackVersion: 17 }), { version: 1 }, BASE_NOW)).toBe(true);
    expect(isPlanMailGateOpen(cleanMailState({ ackVersion: 17 }), { version: 1 }, BASE_NOW)).toBe(true);
  });

  it("P1 #4: bumpDirtyVersion retries up to 3 attempts with 50/150ms backoff and logs structured error if all 3 fail", async () => {
    const sleeps: number[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let calls = 0;
    const client: SsmBillingGateClient = {
      send: vi.fn(async () => {
        calls += 1;
        const err = new Error("throttled");
        err.name = "ThrottlingException";
        throw err;
      }),
    };
    const gate = createSsmBillingGate({
      region: "ap-southeast-2",
      prefix: "/papa/prod/billing-gate",
      client,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    await gate.markPlanDirty();
    expect(calls).toBe(3);
    expect(sleeps).toEqual([50, 150]);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('"event":"billing_gate_mark_dirty_failed"'));
    errSpy.mockRestore();
  });

  it("P1 #1: persists retryDisputeWindow on dispute-slice failure and replays that exact window across midnight", async () => {
    const mem = makeInMemoryGate({ planDirty: { version: 6 }, planState: cleanPlanState({ ackVersion: 5 }) });
    const preMidnight = Date.parse("2026-12-20T23:00:00.000Z");
    const postMidnight = Date.parse("2026-12-21T00:00:00.000Z");
    let failSlice = true;
    const seenWindows: Array<{ since: number; before?: number }> = [];
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      now: () => preMidnight,
      stripe: {
        fetchSubscription: vi.fn(async () => null),
        endTrial: vi.fn(async () => {}),
        fetchDispute: vi.fn(async () => null),
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [], cut: false })),
        listDisputesSince: vi.fn(async (since, _until, before) => {
          seenWindows.push({ since, before });
          if (before !== undefined && failSlice) throw new Error("stripe_slice_down");
          return { disputes: [], cut: false };
        }),
      },
    });
    const first = await runGatedPlanCheck(deps);
    expect(first.failed).toBeGreaterThan(0);
    const savedWindow = mem.getPlanState()?.retryDisputeWindows[0];
    expect(savedWindow).toBeDefined();
    expect(isPlanCheckGateOpen(mem.getPlanState(), mem.getPlanDirty(), postMidnight)).toBe(true);

    // Next run after midnight replays the exact savedWindow and clears it on success
    failSlice = false;
    seenWindows.length = 0;
    deps.now = () => postMidnight;
    const second = await runGatedPlanCheck(deps);
    expect(second.failed).toBe(0);
    expect(seenWindows.some((w) => w.since === savedWindow!.since && w.before === savedWindow!.before)).toBe(true);
    expect(mem.getPlanState()?.retryDisputeWindows).toEqual([]);
  });

  it("P1 #2 + #4: persists incomplete state and signals mail-dirty in finally when a DB query throws mid-run, and never clears retry cursor on SSM state read failure", async () => {
    const mem = makeInMemoryGate({ planDirty: { version: 6 }, planState: cleanPlanState({ ackVersion: 5 }) });
    const orgUuid = "22222222-2222-4222-8222-222222222222";
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      store: {
        ...makePlanCheckDeps().store,
        listOpenDisputes: vi.fn(async () => [{ orgId: orgUuid, ids: ["dp_1"] }]),
        setOrgDispute: vi.fn(async () => "saved" as const),
        listPlansToCheck: vi.fn(async () => { throw new Error("aurora_connection_lost"); }),
      },
      stripe: {
        ...makePlanCheckDeps().stripe,
        fetchDispute: vi.fn(async () => ({ id: "dp_1", status: "won", livemode: true } as never)),
      },
    });
    await expect(runGatedPlanCheck(deps)).rejects.toThrow("aurora_connection_lost");
    expect(mem.getPlanState()?.hasIncomplete).toBe(true);
    expect(mem.getPlanState()?.retrySince).toBe(BASE_NOW - PLAN_CHECK_PREFLIGHT_NEW_MS);
    expect(mem.getPlanState()?.retryDisputeWindows.length).toBeGreaterThan(0);
    expect(mem.gate.markMailDirty).toHaveBeenCalledTimes(1);

    // When readPlanStateStatus returns { ok: false }, writePlanState must NOT be called to clobber an existing retry cursor
    const writePlanState = vi.fn(async () => {});
    const unreadableGate: GatedPlanCheckDeps["gate"] = {
      readPlanDirty: vi.fn(async () => ({ version: 6 })),
      readPlanState: vi.fn(async () => null),
      readPlanStateStatus: vi.fn(async () => ({ ok: false as const })),
      writePlanState,
      markMailDirty: vi.fn(async () => {}),
    };
    const okDeps = makePlanCheckDeps({ gate: unreadableGate });
    await runGatedPlanCheck(okDeps);
    expect(writePlanState).not.toHaveBeenCalled();
  });

  it("P1 #3: 205 already-known active subscriptions never starve unseen subscription #206", async () => {
    const makeSub = (idx: number, orgId: string): StripeSubscription => ({
      id: `sub_known_${String(idx).padStart(4, "0")}`,
      status: "active",
      livemode: true,
      cancel_at_period_end: false,
      trial_end: null,
      customer: `cus_${idx}`,
      metadata: { papa_org_id: orgId },
      items: { data: [{ current_period_end: Math.floor((BASE_NOW + 30 * DAY_MS) / 1000), price: { lookup_key: PLAN_LOOKUP_KEY.solo } }] },
    });
    const missingOrgId = "33333333-3333-4333-8333-333333333333";
    const subs: StripeSubscription[] = [];
    for (let i = 0; i < 205; i++) {
      subs.push(makeSub(i, `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`));
    }
    const sub206 = makeSub(206, missingOrgId);
    subs.push(sub206);

    const mem = makeInMemoryGate({ planDirty: { version: 6 }, planState: cleanPlanState({ ackVersion: 5 }) });
    const updateOrgBilling = vi.fn(async () => "saved" as const);
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      store: {
        ...makePlanCheckDeps().store,
        getOrgBilling: vi.fn(async (orgId) => (orgId === missingOrgId ? null : ({ status: "active", stripeSubscriptionId: `sub_known_${orgId.slice(-4)}` } as never))),
        updateOrgBilling,
      },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: subs, cut: false })),
        fetchSubscription: vi.fn(async (id) => (id === sub206.id ? sub206 : null)),
      },
    });
    const res = await runGatedPlanCheck(deps);
    expect(res.corrected).toBe(1);
    expect(res.left).toBe(0);
    expect(updateOrgBilling).toHaveBeenCalledTimes(1);
  });

  it("P2 #8: null Stripe subscription and dispute items count as failed without aborting valid following items", async () => {
    const validOrgId = "44444444-4444-4444-8444-444444444444";
    const validSub: StripeSubscription = {
      id: "sub_valid_after_null",
      status: "active",
      livemode: true,
      cancel_at_period_end: false,
      trial_end: null,
      customer: "cus_valid",
      metadata: { papa_org_id: validOrgId },
      items: { data: [{ current_period_end: Math.floor((BASE_NOW + 30 * DAY_MS) / 1000), price: { lookup_key: PLAN_LOOKUP_KEY.solo } }] },
    };
    const mem = makeInMemoryGate({ planDirty: { version: 6 }, planState: cleanPlanState({ ackVersion: 5 }) });
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      store: {
        ...makePlanCheckDeps().store,
        updateOrgBilling: vi.fn(async () => "saved" as const),
      },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listDisputesSince: vi.fn(async () => ({ disputes: [null as never], cut: false })),
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [null as never, validSub], cut: false })),
        fetchSubscription: vi.fn(async () => validSub),
      },
    });
    const res = await runGatedPlanCheck(deps);
    expect(res.corrected).toBe(1);
    expect(res.failed).toBeGreaterThanOrEqual(2);
  });

  it("P2 #6: PlanMail skips sending cleanly when Lambda remaining time is below 5s reserve", async () => {
    const mem = makeInMemoryGate({ mailDirty: { version: 6 }, mailState: cleanMailState({ ackVersion: 5 }) });
    const send = vi.fn(async () => true);
    const deps = makePlanMailDeps({
      gate: mem.gate,
      send,
      getRemainingTimeInMillis: () => 4_500,
    });
    const res = await runGatedPlanMail(deps);
    expect(send).not.toHaveBeenCalled();
    expect(res.sent).toBe(0);
    expect(mem.getMailState()?.planMailPending).toBe(true);
    expect(mem.getMailState()?.ackVersion).toBe(5);
  });

  it("P1 #1: due cancelled subscription does NOT exclude its newer active replacement subscription for the same org", async () => {
    const orgId = "55555555-5555-4555-8555-555555555555";
    const replacementSub: StripeSubscription = {
      id: "sub_replacement_active",
      status: "active",
      livemode: true,
      cancel_at_period_end: false,
      trial_end: null,
      customer: "cus_rep",
      metadata: { papa_org_id: orgId },
      items: { data: [{ current_period_end: Math.floor((BASE_NOW + 30 * DAY_MS) / 1000), price: { lookup_key: PLAN_LOOKUP_KEY.solo } }] },
    };
    const mem = makeInMemoryGate({ planDirty: { version: 6 }, planState: cleanPlanState({ ackVersion: 5 }) });
    const fetchedIds: string[] = [];
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      store: {
        ...makePlanCheckDeps().store,
        listPlansToCheck: vi.fn(async () => [{ orgId, subscriptionId: "sub_old_canceled" }]),
        listKnownSubscriptionIds: vi.fn(async () => new Set<string>()),
        updateOrgBilling: vi.fn(async () => "saved" as const),
      },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [replacementSub], cut: false })),
        fetchSubscription: vi.fn(async (id) => {
          fetchedIds.push(id);
          return id === replacementSub.id ? replacementSub : null;
        }),
      },
    });
    await runGatedPlanCheck(deps);
    expect(fetchedIds).toContain("sub_old_canceled");
    expect(fetchedIds).toContain("sub_replacement_active");
  });

  it("P1 #2: direct dispute read failure persists retryDisputeWindow so the slice replays after midnight", async () => {
    const mem = makeInMemoryGate({ planDirty: { version: 6 }, planState: cleanPlanState({ ackVersion: 5 }) });
    const orgId = "66666666-6666-4666-8666-666666666666";
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      store: {
        ...makePlanCheckDeps().store,
        setOrgDispute: vi.fn(async (_o, _e, fn) => {
          await fn({ stripeCustomerId: "cus_d", openDisputes: [] } as never);
          return "kept_as_is" as const;
        }),
      },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listDisputesSince: vi.fn(async (_since, _until, before) => ({
          disputes: before !== undefined ? [{ orgId, id: "dp_direct_fail", livemode: true }] : [],
          cut: false,
        })),
        fetchDispute: vi.fn(async () => { throw new Error("stripe_timeout"); }),
      },
    });
    const res = await runGatedPlanCheck(deps);
    expect(res.failed).toBe(1);
    expect(mem.getPlanState()?.retryDisputeWindows.length).toBeGreaterThan(0);
  });

  it("P1 #3: batch listKnownSubscriptionIds filters 205 known active subs in ONE query without per-sub getOrgBilling calls", async () => {
    const missingOrgId = "77777777-7777-4777-8777-777777777777";
    const makeSub = (id: string, orgId: string): StripeSubscription => ({
      id,
      status: "active",
      livemode: true,
      cancel_at_period_end: false,
      trial_end: null,
      customer: `cus_${id}`,
      metadata: { papa_org_id: orgId },
      items: { data: [{ current_period_end: Math.floor((BASE_NOW + 30 * DAY_MS) / 1000), price: { lookup_key: PLAN_LOOKUP_KEY.solo } }] },
    });
    const knownIds = new Set<string>();
    const subs: StripeSubscription[] = [];
    for (let i = 0; i < 205; i++) {
      const id = `sub_batch_${i}`;
      knownIds.add(id);
      subs.push(makeSub(id, `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`));
    }
    const unseen = makeSub("sub_unseen_206", missingOrgId);
    subs.push(unseen);

    const getOrgBilling = vi.fn(async () => null);
    const listKnownSubscriptionIds = vi.fn(async () => knownIds);
    const mem = makeInMemoryGate({ planDirty: { version: 6 }, planState: cleanPlanState({ ackVersion: 5 }) });
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      store: {
        ...makePlanCheckDeps().store,
        getOrgBilling,
        listKnownSubscriptionIds,
        updateOrgBilling: vi.fn(async () => "saved" as const),
      },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: subs, cut: false })),
        fetchSubscription: vi.fn(async () => unseen),
      },
    });
    const res = await runGatedPlanCheck(deps);
    expect(listKnownSubscriptionIds).toHaveBeenCalledTimes(1);
    expect(getOrgBilling).not.toHaveBeenCalled();
    expect(res.corrected).toBe(1);
    expect(res.left).toBe(0);
  });

  it("P1 #4 + #5: rethrows when retry-cursor write or PlanCheck mail-dirty fails, and invokes onDirtyExhausted in ApiFunction mode", async () => {
    // (a) Failed retry-cursor write rethrows so Lambda async retry + alarm fire
    const writeErrGate: GatedPlanCheckDeps["gate"] = {
      readPlanDirty: vi.fn(async () => ({ version: 6 })),
      readPlanState: vi.fn(async () => cleanPlanState({ ackVersion: 5 })),
      writePlanState: vi.fn(async () => { throw new Error("ssm_down"); }),
      markMailDirty: vi.fn(async () => {}),
    };
    const failingDeps = makePlanCheckDeps({
      gate: writeErrGate,
      stripe: {
        ...makePlanCheckDeps().stripe,
        listDisputesSince: vi.fn(async () => { throw new Error("stripe_err"); }),
      },
    });
    await expect(runGatedPlanCheck(failingDeps)).rejects.toThrow("ssm_down");

    // (b) Failed mail-dirty after PlanCheck correction rethrows
    const mailErrGate: GatedPlanCheckDeps["gate"] = {
      readPlanDirty: vi.fn(async () => ({ version: 6 })),
      readPlanState: vi.fn(async () => cleanPlanState({ ackVersion: 5 })),
      writePlanState: vi.fn(async () => {}),
      markMailDirty: vi.fn(async () => { throw new Error("ssm_mail_dirty_throttled"); }),
    };
    const orgId = "88888888-8888-4888-8888-888888888888";
    const sub: StripeSubscription = {
      id: "sub_mail_dirty_rethrow",
      status: "active",
      livemode: true,
      cancel_at_period_end: false,
      trial_end: null,
      customer: "cus_m",
      metadata: { papa_org_id: orgId },
      items: { data: [{ current_period_end: Math.floor((BASE_NOW + 30 * DAY_MS) / 1000), price: { lookup_key: PLAN_LOOKUP_KEY.solo } }] },
    };
    const correctedDeps = makePlanCheckDeps({
      gate: mailErrGate,
      store: { ...makePlanCheckDeps().store, updateOrgBilling: vi.fn(async () => "saved" as const) },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [sub], cut: false })),
        fetchSubscription: vi.fn(async () => sub),
      },
    });
    await expect(runGatedPlanCheck(correctedDeps)).rejects.toThrow("ssm_mail_dirty_throttled");

    // (c) createSsmBillingGate invokes onDirtyExhausted in best-effort mode and rethrows when throwOnError=true
    const onDirtyExhausted = vi.fn(async () => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failingClient: SsmBillingGateClient = {
      send: vi.fn(async () => {
        const err = new Error("throttled");
        err.name = "ThrottlingException";
        throw err;
      }),
    };
    const ssmGate = createSsmBillingGate({
      region: "ap-southeast-2",
      prefix: "/papa/prod/billing-gate",
      client: failingClient,
      sleep: async () => {},
      onDirtyExhausted,
    });
    await ssmGate.markPlanDirty();
    expect(onDirtyExhausted).toHaveBeenCalledWith({ plan: true, mail: false });
    await expect(ssmGate.markMailDirty({ throwOnError: true })).rejects.toThrow("throttled");
    errSpy.mockRestore();
  });

  it("P2 #6 + cubic P1: sendPlanMails bounds per-send SES timeout to remainingMs - 4s and stops below 5s", async () => {
    const remainingValues = [7_500, 7_500, 7_500, 4_500];
    let idx = 0;
    const seenTimeouts: Array<number | undefined> = [];
    const store = {
      listPlanMailsDue: vi.fn(async () => [
        { orgId: "org-1", id: "mail-1" },
        { orgId: "org-2", id: "mail-2" },
      ]),
      claimPlanMail: vi.fn(async (_orgId: string, id: string): Promise<PlanMailClaim | null> => ({
        token: `tok-${id}`,
        to: "owner@example.com",
        workspaceName: "Demo",
        kind: "payment_failed",
        facts: { plan: "solo" },
      })),
      releasePlanMail: vi.fn(async () => {}),
      markPlanMailSent: vi.fn(async () => {}),
    };
    const res = await sendPlanMails({
      store,
      webAppUrl: "https://app.heypapa.pro",
      getRemainingTimeInMillis: () => remainingValues[Math.min(idx++, remainingValues.length - 1)]!,
      send: vi.fn(async (_mail, opts) => {
        seenTimeouts.push(opts?.timeoutMs);
        return true;
      }),
    });
    expect(res).toEqual({ sent: 1, left: 1 });
    expect(seenTimeouts).toEqual([3_500]);
  });

  it("P1 #1 (multi-slice): consecutive dispute slice failures at 22:00 and 23:00 UTC retain BOTH windows across midnight", async () => {
    const h22 = Date.parse("2026-12-20T22:00:00.000Z");
    const h23 = Date.parse("2026-12-20T23:00:00.000Z");
    const h00 = Date.parse("2026-12-21T00:00:00.000Z");
    const mem = makeInMemoryGate({ planDirty: { version: 2 }, planState: cleanPlanState({ ackVersion: 1, lastSweepAt: h22 - HOUR_MS }) });
    let failSlices = true;
    const seenAtMidnight: Array<{ since: number; before?: number }> = [];
    let currentNow = h22;
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      now: () => currentNow,
      stripe: {
        ...makePlanCheckDeps().stripe,
        listDisputesSince: vi.fn(async (since: number, _deadline: number, before?: number) => {
          if (currentNow === h00) seenAtMidnight.push({ since, before });
          if (failSlices && before !== undefined) throw new Error("stripe_slice_down");
          return { disputes: [], cut: false };
        }),
      },
    });
    await runGatedPlanCheck(deps);
    const after22 = mem.getPlanState()!.retryDisputeWindows;
    expect(after22).toHaveLength(1);

    currentNow = h23;
    await runGatedPlanCheck(deps);
    const after23 = mem.getPlanState()!.retryDisputeWindows;
    expect(after23).toHaveLength(2);

    failSlices = false;
    currentNow = h00;
    const res = await runGatedPlanCheck(deps);
    expect(res.failed).toBe(0);
    expect(mem.getPlanState()!.retryDisputeWindows).toEqual([]);
    for (const w of after23) {
      expect(seenAtMidnight.some((s) => s.since === w.since && s.before === w.before)).toBe(true);
    }
  });

  it("P1 #2 (mailSignalPending): calls markMailDirty BEFORE clean plan-state and persists mailSignalPending on failure for next-run retry", async () => {
    const callOrder: string[] = [];
    let failMailDirty = true;
    const mem = makeInMemoryGate({ planDirty: { version: 3 }, planState: cleanPlanState({ ackVersion: 2 }) });
    const wrappedGate: BillingGate = {
      ...mem.gate,
      markMailDirty: vi.fn(async (opts) => {
        callOrder.push("markMailDirty");
        if (failMailDirty) throw new Error("mail_dirty_ssm_err");
        return mem.gate.markMailDirty(opts);
      }),
      writePlanState: vi.fn(async (state, opts) => {
        callOrder.push(`writePlanState:mailPending=${Boolean(state.mailSignalPending)}`);
        return mem.gate.writePlanState(state, opts);
      }),
    };
    const orgId = "99999999-9999-4999-8999-999999999999";
    const sub: StripeSubscription = {
      id: "sub_mail_order",
      status: "active",
      livemode: true,
      cancel_at_period_end: false,
      trial_end: null,
      customer: "cus_mo",
      metadata: { papa_org_id: orgId },
      items: { data: [{ current_period_end: Math.floor((BASE_NOW + 30 * DAY_MS) / 1000), price: { lookup_key: PLAN_LOOKUP_KEY.solo } }] },
    };
    const deps = makePlanCheckDeps({
      gate: wrappedGate,
      store: { ...makePlanCheckDeps().store, updateOrgBilling: vi.fn(async () => "saved" as const) },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [sub], cut: false })),
        fetchSubscription: vi.fn(async () => sub),
      },
    });
    await expect(runGatedPlanCheck(deps)).rejects.toThrow("mail_dirty_ssm_err");
    expect(mem.getPlanState()?.mailSignalPending).toBe(true);
    expect(isPlanCheckGateOpen(mem.getPlanState(), mem.getPlanDirty(), BASE_NOW + 1000)).toBe(true);

    // Next run has 0 fresh corrections, yet MUST retry markMailDirty BEFORE writing clean plan-state
    failMailDirty = false;
    callOrder.length = 0;
    deps.stripe.listSubscriptionsSince = vi.fn(async () => ({ subscriptions: [], cut: false }));
    const retry = await runGatedPlanCheck(deps);
    expect(retry.corrected).toBe(0);
    expect(callOrder).toEqual(["markMailDirty", "writePlanState:mailPending=false"]);
    expect(mem.getPlanState()?.mailSignalPending).toBe(false);
  });

  it("P1 #3 (unseen-first): unseen recent subscription runs BEFORE 200 slow due plans so backlog cannot starve it", async () => {
    const mem = makeInMemoryGate({ planDirty: { version: 2 }, planState: cleanPlanState({ ackVersion: 1 }) });
    const unseenOrg = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const dueRows = Array.from({ length: 200 }, (_, i) => ({
      orgId: `bbbbbbbb-bbbb-4bbb-8bbb-${String(i).padStart(12, "0")}`,
      subscriptionId: `sub_due_${i}`,
    }));
    const unseenSub: StripeSubscription = {
      id: "sub_unseen_first",
      status: "active",
      livemode: true,
      cancel_at_period_end: false,
      trial_end: null,
      customer: "cus_uf",
      metadata: { papa_org_id: unseenOrg },
      items: { data: [{ current_period_end: Math.floor((BASE_NOW + 30 * DAY_MS) / 1000), price: { lookup_key: PLAN_LOOKUP_KEY.solo } }] },
    };
    const reconciledOrder: string[] = [];
    let clock = BASE_NOW;
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      budgetMs: 5_000,
      now: () => clock,
      store: {
        ...makePlanCheckDeps().store,
        listPlansToCheck: vi.fn(async () => dueRows),
        listKnownSubscriptionIds: vi.fn(async () => new Set<string>()),
        updateOrgBilling: vi.fn(async (orgId: string) => {
          reconciledOrder.push(orgId);
          clock += 4_000; // simulate slow due/check step exhausting budget after first few
          return "saved" as const;
        }),
      },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [unseenSub], cut: false })),
        fetchSubscription: vi.fn(async (id: string) => ({ ...unseenSub, id, metadata: { papa_org_id: id === unseenSub.id ? unseenOrg : dueRows[0]!.orgId } })),
      },
    });
    const res = await runGatedPlanCheck(deps);
    expect(reconciledOrder[0]).toBe(unseenOrg);
    expect(res.left).toBeGreaterThan(0);
  });

  it("P1 #4 (lastSweepAt anchor): anchors lookback to lastSweepAt - PLAN_CHECK_NEW_MS (capped at 7 days) after multi-hour outage", async () => {
    const outageNow = BASE_NOW + 10 * HOUR_MS;
    const mem = makeInMemoryGate({
      planDirty: { version: 2 },
      planState: cleanPlanState({ ackVersion: 1, lastSweepAt: BASE_NOW }),
    });
    const seenSince: number[] = [];
    const deps = makePlanCheckDeps({
      gate: mem.gate,
      now: () => outageNow,
      stripe: {
        ...makePlanCheckDeps().stripe,
        listSubscriptionsSince: vi.fn(async (since: number) => {
          seenSince.push(since);
          return { subscriptions: [], cut: false };
        }),
      },
    });
    await runGatedPlanCheck(deps);
    expect(seenSince[0]).toBe(BASE_NOW - PLAN_CHECK_NEW_MS);

    // Also verify 7-day safety cap when lastSweepAt is very old
    const oldMem = makeInMemoryGate({
      planDirty: { version: 2 },
      planState: cleanPlanState({ ackVersion: 1, lastSweepAt: outageNow - 20 * DAY_MS }),
    });
    seenSince.length = 0;
    await runGatedPlanCheck({ ...deps, gate: oldMem.gate });
    expect(seenSince[0]).toBe(outageNow - PLAN_CHECK_MAX_LOOKBACK_MS);
  });

  it("P2 #6 (post-claim check): sendPlanMails releases claim and skips SES send if remaining time drops below 5s after claim", async () => {
    const remainingValues = [6_000, 4_200]; // >= 5s before claim, < 5s right after claim
    let idx = 0;
    const send = vi.fn(async () => true);
    const releasePlanMail = vi.fn(async () => {});
    const store = {
      listPlanMailsDue: vi.fn(async () => [{ orgId: "org-1", id: "mail-1" }]),
      claimPlanMail: vi.fn(async (): Promise<PlanMailClaim | null> => ({
        token: "tok-1",
        to: "owner@example.com",
        workspaceName: "Demo",
        kind: "payment_failed",
        facts: { plan: "solo" },
      })),
      releasePlanMail,
      markPlanMailSent: vi.fn(async () => {}),
    };
    const res = await sendPlanMails({
      store,
      webAppUrl: "https://app.heypapa.pro",
      getRemainingTimeInMillis: () => remainingValues[Math.min(idx++, remainingValues.length - 1)]!,
      send,
    });
    expect(send).not.toHaveBeenCalled();
    expect(releasePlanMail).toHaveBeenCalledWith("org-1", "mail-1", "tok-1");
    expect(res).toEqual({ sent: 0, left: 1 });
  });

  it("P1 #1 (preflight anchor): clean-gate Stripe preflight uses the same lastSweepAt-anchored lookback (not fixed 50h)", async () => {
    const nowMs = BASE_NOW + 6 * HOUR_MS;
    const mem = makeInMemoryGate({
      planDirty: { version: 4 },
      planState: cleanPlanState({ ackVersion: 4, lastSweepAt: BASE_NOW, nextPlanDueAt: BASE_NOW + 24 * HOUR_MS }),
    });
    const seenSince: number[] = [];
    const res = await runGatedPlanCheck(
      makePlanCheckDeps({
        gate: mem.gate,
        now: () => nowMs,
        stripe: {
          ...makePlanCheckDeps().stripe,
          listSubscriptionsSince: vi.fn(async (since: number) => {
            seenSince.push(since);
            return { subscriptions: [], cut: false };
          }),
        },
      }),
    );
    expect(res.skipped).toBe("gate_clean");
    expect(seenSince).toEqual([BASE_NOW - PLAN_CHECK_NEW_MS]);
  });

  it("P1 #2 (PlanCheck fallback): fires async self-invoke fallback when both markMailDirty and mailSignalPending plan-state write fail", async () => {
    const enqueueDirtyFallback = vi.fn(async () => {});
    const mem = makeInMemoryGate({ planDirty: { version: 2 }, planState: cleanPlanState({ ackVersion: 1 }) });
    const failingGate: BillingGate = {
      ...mem.gate,
      markMailDirty: vi.fn(async () => { throw new Error("ssm_mail_dirty_down"); }),
      writePlanState: vi.fn(async () => { throw new Error("ssm_plan_state_down"); }),
      enqueueDirtyFallback,
    };
    const orgId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const sub: StripeSubscription = {
      id: "sub_both_ssm_fail",
      status: "active",
      livemode: true,
      cancel_at_period_end: false,
      trial_end: null,
      customer: "cus_bf",
      metadata: { papa_org_id: orgId },
      items: { data: [{ current_period_end: Math.floor((BASE_NOW + 30 * DAY_MS) / 1000), price: { lookup_key: PLAN_LOOKUP_KEY.solo } }] },
    };
    const deps = makePlanCheckDeps({
      gate: failingGate,
      store: { ...makePlanCheckDeps().store, updateOrgBilling: vi.fn(async () => "saved" as const) },
      stripe: {
        ...makePlanCheckDeps().stripe,
        listSubscriptionsSince: vi.fn(async () => ({ subscriptions: [sub], cut: false })),
        fetchSubscription: vi.fn(async () => sub),
      },
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runGatedPlanCheck(deps)).rejects.toThrow("ssm_mail_dirty_down");
    expect(enqueueDirtyFallback).toHaveBeenCalledWith({ plan: false, mail: true });
    errSpy.mockRestore();
  });
});
