import { randomUUID } from "node:crypto";
import type { OrgBillingInput, OrgBillingRecord, PapaStore } from "../store/repository.js";
import { isPlanCheckGateOpen, type BillingDirtyVersion, type BillingGate, type PlanCheckGateState, type RetryDisputeWindow } from "./billing-gate.js";
import { planMailsFor } from "./plan-mail.js";
import { billingFromSubscription, disputeIsOpen, disputeOf, planNext, planReader, type createStripeDisputeLister, type StripeSubscription, type StripeWebhookConfig } from "./stripe.js";

const DAY_MS = 86_400_000;
/** A plan is compared with Stripe once in this time. */
export const PLAN_CHECK_EVERY_MS = DAY_MS;
/** A plan Stripe's message wrote in the last hour is left alone: it is as new as a check would make it. */
export const PLAN_CHECK_REST_MS = 3_600_000;
/** Subscriptions that started at Stripe in this time are looked at, for a workspace whose first message never came. */
export const PLAN_CHECK_NEW_MS = 2 * DAY_MS;
/** Default preflight/gated subscription lookback includes a 2h safety margin so transient retries never lose a 48h boundary item. */
export const PLAN_CHECK_PREFLIGHT_NEW_MS = PLAN_CHECK_NEW_MS + 2 * 3_600_000;
/** Safety cap for sweep-anchored lookbacks after multi-hour DB + SSM outages. */
export const PLAN_CHECK_MAX_LOOKBACK_MS = 7 * DAY_MS;
/** Allow a Stripe preflight, 25s Aurora cold resume, plus reconciliation. The scheduled Lambda has a 90s timeout. */
export const PLAN_CHECK_BUDGET_MS = 70_000;
/** Maximum workspaces across the due and recently created subscription passes together. */
export const PLAN_CHECK_PAGE = 200;
/** Independent cap on direct dispute reads, including multiple cases for the same workspace. */
const DISPUTE_CHECK_LIMIT = 200;
const ENDED = new Set(["canceled", "incomplete_expired"]);
const DISPUTE_CLOSED = new Set(["won", "lost", "prevented", "warning_closed"]);
/** Alert after Stripe's three-day webhook retry window. Never release access on age alone. */
const DISPUTE_STALE_MS = 3 * DAY_MS;

export interface PlanCheckDeps {
  store: Pick<PapaStore, "listPlansToCheck" | "markPlanChecked" | "updateOrgBilling" | "getOrgBilling" | "claimTrialCard" | "listOpenDisputes" | "setOrgDispute"> & Partial<Pick<PapaStore, "listKnownSubscriptionIds">>;
  stripe: Pick<StripeWebhookConfig, "fetchSubscription" | "endTrial" | "fetchDispute"> & {
    listDisputesSince: ReturnType<typeof createStripeDisputeLister>;
    /** The subscriptions that started at Stripe since a moment, of every state. It stops at `untilMs`; `cut` says it stopped before the end. */
    listSubscriptionsSince: (sinceMs: number, untilMs: number) => Promise<{ subscriptions: StripeSubscription[]; cut: boolean }>;
  };
  live: boolean;
  /** Only this workspace, now, whenever it was last checked. For the owner's hand and the live test. */
  only?: string;
  now?: () => number;
  budgetMs?: number;
  note?: (line: string) => void;
}

/** True for the schedule's own event: `{ planCheck: true }`, never an HTTP request. */
export function isPlanCheckEvent(event: unknown): boolean {
  const e = event as { planCheck?: unknown; requestContext?: unknown } | null;
  return Boolean(e && e.planCheck === true && e.requestContext === undefined);
}

/** The names of the fields in which the plan Papa. keeps differs from Stripe's. `new` when Papa. keeps none. */
export function planDiffers(kept: OrgBillingRecord | null, stripe: OrgBillingInput): string[] {
  if (!kept) return ["new"];
  const at = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);
  const a = kept.pending ?? null;
  const b = stripe.pending ?? null;
  const same: Record<string, boolean> = {
    customer: kept.stripeCustomerId === stripe.stripeCustomerId,
    subscription: kept.stripeSubscriptionId === stripe.stripeSubscriptionId,
    plan: kept.plan === stripe.plan,
    status: kept.status === stripe.status,
    extraBrands: kept.extraBrands === stripe.extraBrands,
    trialEnd: at(kept.trialEnd) === at(stripe.trialEnd),
    currentPeriodEnd: at(kept.currentPeriodEnd) === at(stripe.currentPeriodEnd),
    cancelAtPeriodEnd: kept.cancelAtPeriodEnd === stripe.cancelAtPeriodEnd,
    cancelAt: at(kept.cancelAt) === at(stripe.cancelAt),
    pending: a === null ? b === null : b !== null && a.plan === b.plan && a.extraBrands === b.extraBrands && at(a.at) === at(b.at),
  };
  return Object.keys(same).filter((name) => !same[name]);
}

/** True when Papa. keeps the plan as Stripe has it. */
export function samePlan(kept: OrgBillingRecord | null, stripe: OrgBillingInput): boolean {
  return planDiffers(kept, stripe).length === 0;
}

/** Vary the first item each hour so short runs need not restart at the same case. */
function rotate<T>(items: T[], hour: number): T[] {
  if (items.length < 2) return items;
  const offset = hour % items.length;
  return [...items.slice(offset), ...items.slice(0, offset)];
}

type DisputeListResult = PromiseSettledResult<Awaited<ReturnType<PlanCheckDeps["stripe"]["listDisputesSince"]>>>;
type SubscriptionListResult = PromiseSettledResult<Awaited<ReturnType<PlanCheckDeps["stripe"]["listSubscriptionsSince"]>>>;

interface PlanCheckPreflight {
  start: number;
  subSinceMs: number;
  disputeLists: [DisputeListResult, DisputeListResult];
  recentSubscriptions: SubscriptionListResult;
}

interface PlanCheckProgress {
  committed: boolean;
  failedDisputeWindows: RetryDisputeWindow[];
}

function mergeDisputeWindows(...lists: Array<ReadonlyArray<RetryDisputeWindow> | undefined>): RetryDisputeWindow[] {
  const seen = new Set<string>();
  const out: RetryDisputeWindow[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const w of list) {
      const key = `${w.since}:${w.before}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ since: w.since, before: w.before });
      }
    }
  }
  return out.slice(0, 24);
}

function computeDisputeSliceWindow(start: number): RetryDisputeWindow {
  const hour = Math.floor(start / 3_600_000);
  const midnight = Math.floor(start / DAY_MS) * DAY_MS;
  const slice = (180 * DAY_MS) / 24;
  const before = midnight - (hour % 24) * slice;
  return { since: before - slice, before };
}

function safeEligibleNewSubscription(
  subscription: StripeSubscription | null | undefined,
  live: boolean,
): { ok: true; ours: ReturnType<typeof billingFromSubscription> } | { ok: false } {
  if (!subscription || typeof subscription !== "object") return { ok: false };
  if (subscription.livemode !== live || ENDED.has(subscription.status)) return { ok: true, ours: null };
  try {
    return { ok: true, ours: billingFromSubscription(subscription) };
  } catch {
    return { ok: false };
  }
}

/** The list finds missed openings. Stored IDs also cover old cases and deleted or replaced customers. */
async function checkDisputes(
  deps: PlanCheckDeps,
  start: number,
  listDeadline: number,
  until: number,
  preflightLists?: [DisputeListResult, DisputeListResult],
  retryDisputeWindows?: ReadonlyArray<RetryDisputeWindow>,
  progress?: PlanCheckProgress,
) {
  const now = deps.now ?? Date.now;
  const note = deps.note ?? console.log;
  const result = { corrected: 0, failed: 0 };
  const candidates = new Map<string, Map<string, boolean>>();
  const candidateWindows = new Map<string, RetryDisputeWindow>();
  const recordFailedWindow = (w: RetryDisputeWindow) => {
    if (!progress) return;
    progress.failedDisputeWindows = mergeDisputeWindows(progress.failedDisputeWindows, [w]);
  };
  // Always check recent openings. Scan a different 1/24 of the prior 180 days each UTC hour,
  // and replay ALL persisted retryDisputeWindows so consecutive failures across midnight never drop a slice.
  const hour = Math.floor(start / 3_600_000);
  const sliceWindow = computeDisputeSliceWindow(start);
  const distinctRetries = (retryDisputeWindows ?? []).filter(
    (w) => w.since !== sliceWindow.since || w.before !== sliceWindow.before,
  );
  let stored: PromiseSettledResult<Awaited<ReturnType<PapaStore["listOpenDisputes"]>>>;
  let lists: Array<{ list: DisputeListResult; window: RetryDisputeWindow | null }>;
  if (preflightLists) {
    const [storedRes, ...retryResults] = await Promise.allSettled([
      deps.store.listOpenDisputes(DISPUTE_CHECK_LIMIT + 1),
      ...distinctRetries.map((w) => deps.stripe.listDisputesSince(w.since, listDeadline, w.before)),
    ]);
    stored = storedRes;
    lists = [
      { list: preflightLists[0], window: null },
      { list: preflightLists[1], window: sliceWindow },
      ...distinctRetries.map((w, i) => ({ list: retryResults[i] as DisputeListResult, window: w })),
    ];
  } else {
    const settled = await Promise.allSettled([
      deps.store.listOpenDisputes(DISPUTE_CHECK_LIMIT + 1),
      deps.stripe.listDisputesSince(start - DISPUTE_STALE_MS, listDeadline),
      deps.stripe.listDisputesSince(sliceWindow.since, listDeadline, sliceWindow.before),
      ...distinctRetries.map((w) => deps.stripe.listDisputesSince(w.since, listDeadline, w.before)),
    ]);
    stored = settled[0];
    lists = [
      { list: settled[1] as DisputeListResult, window: null },
      { list: settled[2] as DisputeListResult, window: sliceWindow },
      ...distinctRetries.map((w, i) => ({ list: settled[3 + i] as DisputeListResult, window: w })),
    ];
  }
  if (stored.status === "fulfilled") {
    for (const { orgId, ids } of stored.value) {
      candidates.set(orgId, new Map(ids.map((id) => [id, true])));
    }
  } else {
    result.failed++;
    note("plan_check_dispute_store_failed");
  }
  for (const { list, window } of lists) {
    if (list.status === "rejected") {
      result.failed++;
      if (window) recordFailedWindow(window);
      note("plan_check_dispute_list_failed");
      continue;
    }
    if (list.value.cut) {
      result.failed++;
      if (window) recordFailedWindow(window);
      note("plan_check_dispute_list_cut");
    }
    for (const item of list.value.disputes) {
      if (!item || typeof item !== "object") {
        result.failed++;
        continue;
      }
      const { orgId, id, livemode } = item;
      if (livemode !== deps.live) continue;
      const cases = candidates.get(orgId) ?? new Map<string, boolean>();
      if (!cases.has(id)) cases.set(id, false);
      candidates.set(orgId, cases);
      if (window) candidateWindows.set(`${orgId}:${id}`, window);
    }
  }

  // Rotate within each workspace too, keeping unrecorded cases ahead of possible closures.
  const cases = rotate([...candidates], hour).flatMap(([orgId, ids]) => {
    const ordered = rotate([...ids], hour).sort((a, b) => Number(a[1]) - Number(b[1]));
    return ordered.map(([id, recorded]) => ({ orgId, id, recorded }));
  });
  const uncertain = new Set<string>();
  for (const [index, { orgId, id, recorded }] of cases.entries()) {
    if (index >= DISPUTE_CHECK_LIMIT || now() >= until) {
      result.failed++;
      for (let rest = index; rest < cases.length; rest++) {
        const rem = cases[rest]!;
        const src = candidateWindows.get(`${rem.orgId}:${rem.id}`);
        if (src) recordFailedWindow(src);
      }
      recordFailedWindow(sliceWindow);
      note("plan_check_dispute_scan_cut");
      break;
    }
    let held = recorded;
    if (recorded && uncertain.has(orgId)) continue;
    try {
      const outcome = await deps.store.setOrgDispute(orgId, null, async (current) => {
        if (!current) return null;
        held = current.openDisputes?.includes(id) ?? false;
        const fresh = await deps.stripe.fetchDispute(id, until);
        if (!fresh || fresh.id !== id || fresh.livemode !== deps.live) throw new Error("Cannot verify dispute.");
        // A trusted stored id is enough to close a case, even after the customer was deleted.
        if (DISPUTE_CLOSED.has(fresh.status)) return held ? { id, open: false } : null;
        if (!disputeIsOpen(fresh)) {
          if (held) throw new Error("Unknown dispute status.");
          return null;
        }
        const match = disputeOf(fresh);
        if (match?.orgId !== orgId || match.customerId !== current.stripeCustomerId) {
          if (held) throw new Error("Cannot verify dispute customer.");
          return null;
        }
        if (fresh.created && start - fresh.created * 1000 >= DISPUTE_STALE_MS) note(`plan_check_stale_dispute ${orgId} open`);
        return held ? null : { id, open: true };
      });
      if (outcome === "saved") {
        result.corrected++;
        if (progress) progress.committed = true;
        note(`plan_check_corrected ${orgId} openDisputes`);
      }
    } catch {
      // Do not release the last hold when an apparent new dispute could not be checked.
      if (!recorded) uncertain.add(orgId);
      const src = candidateWindows.get(`${orgId}:${id}`) ?? sliceWindow;
      recordFailedWindow(src);
      result.failed++;
      note(held ? `plan_check_stale_dispute ${orgId} unverified` : `plan_check_dispute_failed ${orgId}`);
    }
  }
  return result;
}

/**
 * Compares the plans Papa. keeps with Stripe and corrects each that differs, as a message from Stripe would
 * have: under the workspace's lock, with a second read of Stripe inside it, and with the emails the change
 * owes. Then it looks at the subscriptions that started at Stripe in the last 2 days, for a workspace with no
 * plan on record or an ended one: its first message never came. It never ends, starts or changes a plan at
 * Stripe, but for the one rule of a message: a second free trial on one card is ended.
 * A workspace it cannot read does not stop the others. The oldest check goes first, so a run that stops by
 * the clock leaves the rest to the next hour. `failed` counts each fault, and a list of Stripe that was cut.
 */
export async function checkPlans(
  deps: PlanCheckDeps,
  preflight?: PlanCheckPreflight,
  subSinceOverrideMs?: number,
  retryDisputeWindows?: ReadonlyArray<RetryDisputeWindow>,
  progress?: PlanCheckProgress,
): Promise<{ checked: number; corrected: number; missing: number; failed: number; left: number }> {
  const now = deps.now ?? Date.now;
  const note = deps.note ?? console.log;
  const start = preflight?.start ?? now();
  const baseNow = preflight ? now() : start;
  const budget = deps.budgetMs ?? PLAN_CHECK_BUDGET_MS;
  const remainingBudget = preflight ? Math.max(1_000, budget - Math.max(0, baseNow - preflight.start)) : budget;
  const until = baseNow + remainingBudget;
  const count = { checked: 0, corrected: 0, missing: 0, failed: 0, left: 0 };
  let due: Awaited<ReturnType<PapaStore["listPlansToCheck"]>>;
  let subscriptions: StripeSubscription[] = [];
  if (deps.only) {
    const plan = await deps.store.getOrgBilling(deps.only);
    due = plan ? [{ orgId: plan.orgId, subscriptionId: plan.stripeSubscriptionId }] : [];
  } else {
    // List from Stripe while Aurora wakes. Reserve the second half for direct reads and locked updates.
    const listDeadline = baseNow + Math.floor(remainingBudget / 2);
    const disputeDeadline = baseNow + Math.floor((2 * remainingBudget) / 3);
    const [plans, disputes, recent] = await Promise.allSettled([
      deps.store.listPlansToCheck(new Date(start - PLAN_CHECK_EVERY_MS), new Date(start - PLAN_CHECK_REST_MS), PLAN_CHECK_PAGE),
      checkDisputes(deps, start, listDeadline, disputeDeadline, preflight?.disputeLists, retryDisputeWindows, progress),
      preflight
        ? preflight.recentSubscriptions.status === "fulfilled"
          ? Promise.resolve(preflight.recentSubscriptions.value)
          : Promise.reject(preflight.recentSubscriptions.reason)
        : deps.stripe.listSubscriptionsSince(subSinceOverrideMs ?? (start - PLAN_CHECK_NEW_MS), listDeadline),
    ]);
    if (plans.status === "rejected") throw plans.reason;
    if (disputes.status === "rejected") throw disputes.reason;
    due = plans.value;
    count.corrected = disputes.value.corrected;
    count.failed = disputes.value.failed;
    if (recent.status === "rejected") {
      count.failed++;
      console.error(`plan_check_list_failed ${recent.reason instanceof Error ? recent.reason.name : "unknown"}`);
    } else {
      subscriptions = recent.value.subscriptions;
      if (recent.value.cut) {
        count.failed++;
        console.error("plan_check_list_cut");
      }
    }
  }
  // The word for a correction of the hourly run sets off the alarm. A check of one workspace by hand does not.
  const word = deps.only ? "plan_check_only" : "plan_check_corrected";

  const checkOne = async (orgId: string, subscriptionId: string, fromRow: boolean): Promise<void> => {
    const read = planReader(deps, subscriptionId);
    const first = await read();
    if (!first || first.orgId !== orgId) {
      // Stripe has no such subscription for this workspace. Nothing here can say what is right.
      if (fromRow) {
        count.missing += 1;
        note(`${deps.only ? "plan_check_only_missing" : "plan_check_missing"} ${orgId}`);
      }
      return;
    }
    const next = planNext(deps, read, orgId);
    // The names of the fields that differed, never their values: for the one who reads the alarm.
    let differs: string[] = [];
    const outcome = await deps.store.updateOrgBilling(
      orgId,
      null,
      async (current) => {
        // The plan was replaced since the list was read: its own message, or the next run, has it.
        if (fromRow ? current?.stripeSubscriptionId !== subscriptionId : current !== null && !ENDED.has(current.status)) return null;
        const stripe = await next(current);
        differs = stripe ? planDiffers(current, stripe) : [];
        return stripe && differs.length ? stripe : null;
      },
      (before, after) => planMailsFor(before, after, `check-${randomUUID()}`),
    );
    if (outcome === "saved") {
      count.corrected += 1;
      if (progress) progress.committed = true;
      note(`${word} ${orgId} ${differs.join(",")}`);
    }
  };

  // Run unseen recent subscriptions BEFORE the 200-plan due backlog so slow due plans never starve new subs.
  let subsReconciled = 0;
  try {
    const eligibleSubs: Array<{ subscription: StripeSubscription; ours: NonNullable<ReturnType<typeof billingFromSubscription>> }> = [];
    for (const subscription of subscriptions) {
      const parsed = safeEligibleNewSubscription(subscription, deps.live);
      if (!parsed.ok) {
        count.failed += 1;
        console.error("plan_check_sub_parse_failed");
        continue;
      }
      if (parsed.ours !== null) eligibleSubs.push({ subscription, ours: parsed.ours });
    }
    // Deduplicate ONLY by subscription.id (never orgId, so a due cancelled sub never hides its replacement).
    // Batch-lookup known active subscription IDs in ONE SQL query so unseen subscriptions run FIRST
    // and 200 known active subscriptions can never starve subscription #201 on time or count.
    const dueSubIds = new Set(due.map((row) => row.subscriptionId));
    const candidateSubs = eligibleSubs.filter(({ subscription }) => !dueSubIds.has(subscription.id));
    const knownSubIds =
      deps.store.listKnownSubscriptionIds && candidateSubs.length > 0
        ? await deps.store.listKnownSubscriptionIds(candidateSubs.map(({ subscription }) => subscription.id))
        : null;
    const unseenSubs = knownSubIds
      ? candidateSubs.filter(({ subscription }) => !knownSubIds.has(subscription.id))
      : candidateSubs;
    let subsVisited = 0;
    for (const { subscription, ours } of unseenSubs) {
      if (now() >= until || subsReconciled >= PLAN_CHECK_PAGE) break;
      subsVisited += 1;
      try {
        if (!knownSubIds) {
          const kept = await deps.store.getOrgBilling(ours.orgId);
          if (kept && kept.stripeSubscriptionId === subscription.id && !ENDED.has(kept.status)) continue;
        }
        subsReconciled += 1;
        await checkOne(ours.orgId, subscription.id, false);
      } catch (error) {
        count.failed += 1;
        console.error(`plan_check_failed ${ours.orgId} ${error instanceof Error ? error.name : "unknown"}`);
      }
    }
    count.left += unseenSubs.length - subsVisited;
  } catch (error) {
    count.failed += 1;
    console.error(`plan_check_list_failed ${error instanceof Error ? error.name : "unknown"}`);
  }

  let done = 0;
  for (const { orgId, subscriptionId } of due) {
    if (now() >= until || subsReconciled + done >= PLAN_CHECK_PAGE) break;
    done += 1;
    try {
      await checkOne(orgId, subscriptionId, true);
      await deps.store.markPlanChecked(orgId);
      count.checked += 1;
    } catch (error) {
      count.failed += 1;
      console.error(`plan_check_failed ${orgId} ${error instanceof Error ? error.name : "unknown"}`);
    }
  }
  count.left += due.length - done;
  // A full page of due plans means more rows may still wait in Postgres; do not claim left === 0.
  if (!deps.only && due.length >= PLAN_CHECK_PAGE && count.left === 0) {
    count.left = 1;
  }
  return count;
}

export interface GatedPlanCheckDeps extends Omit<PlanCheckDeps, "store"> {
  store: PlanCheckDeps["store"] & Pick<PapaStore, "getPlanCheckGateSummary">;
  gate?: Pick<BillingGate, "readPlanDirty" | "readPlanState" | "readPlanStateStatus" | "writePlanState" | "markMailDirty" | "enqueueDirtyFallback">;
  force?: boolean;
}

export interface GatedPlanCheckResult {
  checked: number;
  corrected: number;
  missing: number;
  failed: number;
  left: number;
  skipped?: "gate_clean";
}

/**
 * Stripe-first hourly PlanCheck wrapper using single-writer SSM billing-gate parameters.
 * Reads server-assigned plan-dirty Parameter.Version BEFORE any DB work so concurrent webhooks
 * can never be lost, signals mail-dirty when reconciliation commits (corrected > 0), and persists
 * retrySince/hasIncomplete if any sweep fails or hits cutoff so no 48h window can age out.
 */
export async function runGatedPlanCheck(deps: GatedPlanCheckDeps): Promise<GatedPlanCheckResult> {
  const now = deps.now ?? Date.now;
  const start = now();
  const mustRun = !deps.gate || Boolean(deps.only) || Boolean(deps.force) || new Date(start).getUTCHours() === 18;
  let seenDirty: BillingDirtyVersion | null = null;
  let existingState: PlanCheckGateState | null = null;
  let stateReadFailed = false;
  let preflight: PlanCheckPreflight | undefined;
  const currentSliceWindow = computeDisputeSliceWindow(start);

  if (deps.gate && !deps.only) {
    const [dirty, stateStatus] = await Promise.all([
      deps.gate.readPlanDirty(),
      deps.gate.readPlanStateStatus
        ? deps.gate.readPlanStateStatus()
        : deps.gate.readPlanState().then((state) => ({ ok: true as const, state })),
    ]);
    seenDirty = dirty;
    if (stateStatus.ok) {
      existingState = stateStatus.state;
    } else {
      stateReadFailed = true;
      existingState = null;
    }
  }

  const baseSince = start - PLAN_CHECK_PREFLIGHT_NEW_MS;
  const sweepAnchoredSince =
    existingState?.lastSweepAt && existingState.lastSweepAt > 0
      ? existingState.lastSweepAt - PLAN_CHECK_NEW_MS
      : baseSince;
  const subSinceMs = Math.max(
    start - PLAN_CHECK_MAX_LOOKBACK_MS,
    Math.min(existingState?.retrySince ?? baseSince, sweepAnchoredSince, baseSince),
  );

  if (deps.gate && !deps.only && !mustRun && !stateReadFailed && !isPlanCheckGateOpen(existingState, seenDirty, start)) {
    const budget = deps.budgetMs ?? PLAN_CHECK_BUDGET_MS;
    const listDeadline = start + Math.floor(budget / 2);
    const [recentDisputes, sliceDisputes, recentSubs] = await Promise.allSettled([
      deps.stripe.listDisputesSince(start - DISPUTE_STALE_MS, listDeadline),
      deps.stripe.listDisputesSince(currentSliceWindow.since, listDeadline, currentSliceWindow.before),
      deps.stripe.listSubscriptionsSince(subSinceMs, listDeadline),
    ]);
    const allClean =
      recentDisputes.status === "fulfilled" &&
      !recentDisputes.value.cut &&
      sliceDisputes.status === "fulfilled" &&
      !sliceDisputes.value.cut &&
      recentSubs.status === "fulfilled" &&
      !recentSubs.value.cut &&
      !recentDisputes.value.disputes.some((d) => !d || typeof d !== "object" || d.livemode === deps.live) &&
      !sliceDisputes.value.disputes.some((d) => !d || typeof d !== "object" || d.livemode === deps.live) &&
      !recentSubs.value.subscriptions.some((s) => {
        const parsed = safeEligibleNewSubscription(s, deps.live);
        return !parsed.ok || parsed.ours !== null;
      });
    if (allClean) {
      return { checked: 0, corrected: 0, missing: 0, failed: 0, left: 0, skipped: "gate_clean" };
    }
    preflight = {
      start,
      subSinceMs,
      disputeLists: [recentDisputes, sliceDisputes],
      recentSubscriptions: recentSubs,
    };
  }
  const progress: PlanCheckProgress = { committed: false, failedDisputeWindows: [] };
  let count: GatedPlanCheckResult | undefined;
  let threw = false;
  let postRunError: unknown = null;
  try {
    count = await checkPlans(deps, preflight, subSinceMs, existingState?.retryDisputeWindows ?? [], progress);
  } catch (error) {
    threw = true;
    throw error;
  } finally {
    // Signal mail-dirty BEFORE writing clean plan-state whenever ANY write committed OR a prior mailSignalPending exists.
    const needsMailSignal = Boolean(existingState?.mailSignalPending) || progress.committed || (count !== undefined && count.corrected > 0);
    let mailSignalPending = false;
    if (deps.gate && needsMailSignal) {
      try {
        await deps.gate.markMailDirty({ throwOnError: true });
      } catch (error) {
        mailSignalPending = true;
        if (!threw) postRunError = error;
      }
    }
    const hadIncomplete = threw || (count !== undefined && (count.failed > 0 || count.left > 0));
    if (deps.gate && !deps.only) {
      if (stateReadFailed) {
        // Never overwrite/clear an existing retry cursor when plan-state could not be read from SSM;
        // if mailSignalPending could not be persisted, fire the async self-invoke fallback before rethrowing.
        if (mailSignalPending && deps.gate.enqueueDirtyFallback) {
          await deps.gate.enqueueDirtyFallback({ plan: false, mail: true });
        }
        if (hadIncomplete && !threw && !postRunError) {
          postRunError = new Error("billing_gate_plan_state_unreadable_after_incomplete");
        }
      } else if (!threw && count && count.failed === 0 && count.left === 0 && seenDirty !== null && !mailSignalPending) {
        try {
          const sweepNow = now();
          const summary = await deps.store.getPlanCheckGateSummary(new Date(sweepNow));
          await deps.gate.writePlanState({
            v: 1,
            ackVersion: seenDirty.version,
            hasOpenDisputes: summary.hasOpenDisputes,
            nextPlanDueAt: summary.nextPlanDueAt,
            lastSweepAt: sweepNow,
            retrySince: null,
            retryDisputeWindows: [],
            mailSignalPending: false,
            hasIncomplete: false,
          });
        } catch (error) {
          console.error(`billing_gate_refresh_failed plan ${error instanceof Error ? error.name : "unknown"}`);
        }
      } else if (hadIncomplete || mailSignalPending) {
        // Persist retrySince, ALL unfinished retryDisputeWindows, and mailSignalPending; rethrow if SSM write fails.
        const retryDisputeWindows = threw
          ? mergeDisputeWindows(existingState?.retryDisputeWindows, progress.failedDisputeWindows, [currentSliceWindow])
          : mergeDisputeWindows(progress.failedDisputeWindows);
        try {
          await deps.gate.writePlanState(
            {
              v: 1,
              ackVersion: existingState?.ackVersion ?? 0,
              hasOpenDisputes: existingState?.hasOpenDisputes ?? false,
              nextPlanDueAt: existingState?.nextPlanDueAt ?? null,
              lastSweepAt: existingState?.lastSweepAt ?? 0,
              retrySince: hadIncomplete ? subSinceMs : (existingState?.retrySince ?? null),
              retryDisputeWindows,
              mailSignalPending,
              hasIncomplete: hadIncomplete,
            },
            { throwOnError: true },
          );
        } catch (error) {
          console.error(`billing_gate_refresh_failed plan ${error instanceof Error ? error.name : "unknown"}`);
          if (mailSignalPending && deps.gate.enqueueDirtyFallback) {
            await deps.gate.enqueueDirtyFallback({ plan: false, mail: true });
          }
          if (!threw && !postRunError) postRunError = error;
        }
      }
    }
  }
  if (postRunError) throw postRunError;
  return count!;
}
