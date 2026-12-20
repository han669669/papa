import type { PlanMailer } from "../providers/mail.js";
import type { OrgBillingInput, OrgBillingRecord, PapaStore, PlanMailDraft } from "../store/repository.js";
import { isPlanMailGateOpen, type BillingDirtyVersion, type BillingGate, type PlanMailGateState } from "./billing-gate.js";

/** Stripe's words for a plan that is on. */
const ON = new Set(["trialing", "active", "past_due"]);

/**
 * The emails a message of Stripe owes the Owner, from the plan as it was kept and as it is now. `eventId` is
 * the message's id: a plan can change to the same plan twice, and each change owes its own email.
 */
export function planMailsFor(before: OrgBillingRecord | null, after: OrgBillingInput, eventId: string): PlanMailDraft[] {
  const mails: PlanMailDraft[] = [];
  const sub = after.stripeSubscriptionId;
  const same = before?.stripeSubscriptionId === sub;
  if (after.status === "trialing" && after.trialEnd && !(same && before?.status === "trialing")) {
    mails.push({ kind: "trial_started", key: `trial_started:${sub}`, facts: { plan: after.plan, trialEnd: after.trialEnd } });
  }
  if (after.status === "past_due" && !(same && before?.status === "past_due" && before.currentPeriodEnd === after.currentPeriodEnd)) {
    mails.push({ kind: "payment_failed", key: `payment_failed:${sub}:${after.currentPeriodEnd}`, facts: { plan: after.plan } });
  }
  if (before && same && ON.has(before.status) && ON.has(after.status) && (before.plan !== after.plan || before.extraBrands !== after.extraBrands)) {
    mails.push({ kind: "plan_changed", key: `plan_changed:${eventId}`, facts: { plan: after.plan, extraBrands: after.extraBrands } });
  }
  if (before && same && ON.has(before.status) && !before.cancelAtPeriodEnd) {
    if (ON.has(after.status) && after.cancelAtPeriodEnd) {
      const endsOn = after.cancelAt ?? (after.status === "trialing" ? (after.trialEnd ?? after.currentPeriodEnd) : after.currentPeriodEnd);
      mails.push({ kind: "plan_canceled", key: `plan_canceled:${eventId}`, facts: { plan: after.plan, endsOn } });
    } else if (after.status === "canceled") {
      mails.push({ kind: "plan_canceled", key: `plan_canceled:${eventId}`, facts: { plan: after.plan } });
    }
  }
  return mails;
}

const DAY_MS = 86_400_000;
export const PLAN_DATE_BUDGET_MS = 8_000;
/** Safety reserve subtracted from Lambda remaining time so PlanMail never times out mid-send. */
export const PLAN_MAIL_SAFETY_RESERVE_MS = 4_000;
/** Stop starting new SES sends once remaining Lambda time drops below 5s so Postgres always has room to record delivery. */
export const PLAN_MAIL_MIN_SEND_REMAINING_MS = 5_000;
/** The email before the first charge goes out when the free trial has this long left, or less. */
export const CHARGE_SOON_MS = 3 * DAY_MS;
/** A plan with an open payment is on for 7 days. The email goes out from day 5: 2 days before read-only. */
export const GRACE_MS = 7 * DAY_MS;
export const READ_ONLY_SOON_MS = 5 * DAY_MS;

/**
 * The emails a plan owes by date, from the plan as it is kept. `failedAt` is the moment the newest "payment
 * failed" email was owed: Papa. keeps no other date for an open payment. Each trial owes one email before its
 * first charge, and each unpaid month one before read-only. A trial set to end owes none: it has no charge.
 */
export function planDateMailsFor(billing: OrgBillingRecord, failedAt: string | null, now: number): PlanMailDraft[] {
  const sub = billing.stripeSubscriptionId;
  if (billing.status === "trialing" && billing.trialEnd && !billing.cancelAtPeriodEnd) {
    const left = Date.parse(billing.trialEnd) - now;
    if (left > 0 && left <= CHARGE_SOON_MS) {
      return [{ kind: "charge_soon", key: `charge_soon:${sub}`, facts: { plan: billing.plan, extraBrands: billing.extraBrands, trialEnd: billing.trialEnd } }];
    }
  }
  if (billing.status === "past_due" && failedAt) {
    const since = now - Date.parse(failedAt);
    if (since >= READ_ONLY_SOON_MS && since < GRACE_MS) {
      return [{ kind: "read_only_soon", key: `read_only_soon:${sub}:${billing.currentPeriodEnd}`, facts: { plan: billing.plan, readOnlyOn: new Date(Date.parse(failedAt) + GRACE_MS).toISOString() } }];
    }
  }
  return [];
}

/**
 * Keeps the emails by date that are owed now. The hourly step runs it before it sends. A workspace it cannot
 * read does not stop the others, and it stops by the clock so the sending keeps its time: the next hour asks
 * again. Answers how many were new.
 */
export async function owePlanDateMailsDetailed(deps: {
  store: Pick<PapaStore, "listPlanDateOrgs" | "owePlanDateMails">;
  now?: () => number;
  budgetMs?: number;
  getRemainingTimeInMillis?: () => number;
  random?: () => number;
}): Promise<{ owed: number; failed: number; incomplete: number }> {
  const now = deps.now ?? Date.now;
  let owed = 0;
  let failed = 0;
  let visited = 0;
  const orgs = await deps.store.listPlanDateOrgs();
  // Start the 8s scan budget AFTER listPlanDateOrgs() returns, capped to remaining Lambda time minus 4s reserve.
  const rawBudget = deps.budgetMs ?? PLAN_DATE_BUDGET_MS;
  const remainingCap = deps.getRemainingTimeInMillis
    ? Math.max(1_000, deps.getRemainingTimeInMillis() - PLAN_MAIL_SAFETY_RESERVE_MS)
    : rawBudget;
  const until = now() + Math.min(rawBudget, remainingCap);
  // Each run starts at another workspace, so one that stops by the clock does not leave the same ones out.
  const first = orgs.length ? Math.floor((deps.random ?? Math.random)() * orgs.length) : 0;
  const ordered = [...orgs.slice(first), ...orgs.slice(0, first)];
  for (const orgId of ordered) {
    if (now() >= until) break;
    visited += 1;
    try {
      owed += await deps.store.owePlanDateMails(orgId, (billing, failedAt) => planDateMailsFor(billing, failedAt, now()));
    } catch (error) {
      failed += 1;
      console.error(`plan_date_mail_failed ${orgId} ${error instanceof Error ? error.name : "unknown"}`);
    }
  }
  const incomplete = ordered.length - visited;
  if (failed) console.error(`plan_date_mails_failed ${failed}`);
  return { owed, failed, incomplete };
}

export async function owePlanDateMails(deps: { store: Pick<PapaStore, "listPlanDateOrgs" | "owePlanDateMails">; now?: () => number; budgetMs?: number; random?: () => number }): Promise<number> {
  return (await owePlanDateMailsDetailed(deps)).owed;
}

export interface PlanMailDeps {
  store: Pick<PapaStore, "listPlanMailsDue" | "claimPlanMail" | "releasePlanMail" | "markPlanMailSent">;
  send: PlanMailer;
  /** The address of the web app. The email's one link opens it. */
  webAppUrl: string;
  /** The clock, for tests. */
  now?: () => number;
  budgetMs?: number;
  getRemainingTimeInMillis?: () => number;
}

/** The hourly schedule sends this event to the API function. A web request cannot have this shape. */
export function isPlanMailEvent(event: unknown): boolean {
  const e = event as { planMail?: unknown; requestContext?: unknown } | null;
  return Boolean(e && e.planMail === true && e.requestContext === undefined);
}

export const PLAN_MAIL_BUDGET_MS = 10_000;

/**
 * Sends the emails that are owed. Each is taken before it goes out, so two runs at once send it once. A mail
 * the mail service refused is given back, and the next run tries again, for 3 days. A run that died holds its
 * email for 15 minutes; then another run takes it. So an email goes out twice only when the mail service took
 * it and Papa. could not learn or keep that. Answers how many were sent and how many are left for a later run.
 */
export async function sendPlanMails(deps: PlanMailDeps): Promise<{ sent: number; left: number }> {
  const now = deps.now ?? Date.now;
  const until = now() + (deps.budgetMs ?? PLAN_MAIL_BUDGET_MS);
  const due = await deps.store.listPlanMailsDue();
  let sent = 0;
  let refused = 0;
  for (const [at, { orgId, id }] of due.entries()) {
    if (now() >= until) return { sent, left: refused + due.length - at };
    if (deps.getRemainingTimeInMillis && deps.getRemainingTimeInMillis() < PLAN_MAIL_MIN_SEND_REMAINING_MS) {
      return { sent, left: refused + due.length - at };
    }
    const claim = await deps.store.claimPlanMail(orgId, id);
    if (!claim) continue;
    if (deps.getRemainingTimeInMillis && deps.getRemainingTimeInMillis() < PLAN_MAIL_MIN_SEND_REMAINING_MS) {
      await deps.store.releasePlanMail(orgId, id, claim.token).catch(() => deps.store.releasePlanMail(orgId, id, claim.token));
      return { sent, left: refused + due.length - at };
    }
    const { token, ...mail } = claim;
    const sendTimeoutMs = deps.getRemainingTimeInMillis
      ? Math.max(500, Math.min(8_000, deps.getRemainingTimeInMillis() - PLAN_MAIL_SAFETY_RESERVE_MS))
      : undefined;
    let ok = false;
    try {
      ok = await deps.send(
        { ...mail, link: deps.webAppUrl },
        sendTimeoutMs !== undefined ? { timeoutMs: sendTimeoutMs } : undefined,
      );
    } finally {
      // Also when the send threw. One more try if the first could not write. If both fail, the hold ends by itself.
      if (!ok) await deps.store.releasePlanMail(orgId, id, token).catch(() => deps.store.releasePlanMail(orgId, id, token));
    }
    if (!ok) {
      refused += 1;
      continue;
    }
    await deps.store.markPlanMailSent(orgId, id, token).catch(() => deps.store.markPlanMailSent(orgId, id, token));
    sent += 1;
  }
  return { sent, left: refused };
}

export interface GatedPlanMailDeps extends Omit<PlanMailDeps, "store"> {
  store: PlanMailDeps["store"] & Pick<PapaStore, "listPlanDateOrgs" | "owePlanDateMails" | "getPlanMailGateSummary">;
  gate?: Pick<BillingGate, "readMailDirty" | "readMailState" | "writeMailState">;
  dateBudgetMs?: number;
  getRemainingTimeInMillis?: () => number;
  force?: boolean;
}

export interface GatedPlanMailResult {
  owed: number;
  sent: number;
  left: number;
  failed: number;
  incomplete: number;
  skipped?: "gate_clean";
}

/**
 * Zero-wake hourly PlanMail wrapper using single-writer SSM billing-gate parameters.
 * Reads mail-dirty BEFORE any DB work so concurrent webhooks/plan changes can never be lost.
 * Skips Aurora entirely when the gate is clean (outside the daily 18:00 UTC sweep and non-forced runs).
 */
export async function runGatedPlanMail(deps: GatedPlanMailDeps): Promise<GatedPlanMailResult> {
  const now = deps.now ?? Date.now;
  const start = now();
  const mustRun = !deps.gate || Boolean(deps.force) || new Date(start).getUTCHours() === 18;
  let seenDirty: BillingDirtyVersion | null = null;
  let existingState: PlanMailGateState | null = null;

  if (deps.gate) {
    if (mustRun) {
      [seenDirty, existingState] = await Promise.all([deps.gate.readMailDirty(), deps.gate.readMailState()]);
    } else {
      [seenDirty, existingState] = await Promise.all([deps.gate.readMailDirty(), deps.gate.readMailState()]);
      if (!isPlanMailGateOpen(existingState, seenDirty, start)) {
        return { owed: 0, sent: 0, left: 0, failed: 0, incomplete: 0, skipped: "gate_clean" };
      }
    }
  }

  const dateResult = await owePlanDateMailsDetailed({
    store: deps.store,
    now: deps.now,
    budgetMs: deps.dateBudgetMs,
    getRemainingTimeInMillis: deps.getRemainingTimeInMillis,
  }).catch((error: unknown) => {
    console.error(`plan_date_mails_failed ${error instanceof Error ? error.name : "unknown"}`);
    return { owed: 0, failed: 1, incomplete: 1 };
  });
  let sent = 0;
  let left = 0;
  let sendSkippedForReserve = 0;
  const remainingBeforeSend = deps.getRemainingTimeInMillis?.();
  if (remainingBeforeSend !== undefined && remainingBeforeSend < PLAN_MAIL_MIN_SEND_REMAINING_MS) {
    sendSkippedForReserve = 1;
  } else {
    const sendCap = remainingBeforeSend !== undefined
      ? Math.max(1_000, remainingBeforeSend - PLAN_MAIL_SAFETY_RESERVE_MS)
      : deps.budgetMs;
    const sendBudgetMs =
      deps.budgetMs !== undefined && sendCap !== undefined ? Math.min(deps.budgetMs, sendCap) : sendCap;
    const sendRes = await sendPlanMails(sendBudgetMs !== undefined ? { ...deps, budgetMs: sendBudgetMs } : deps);
    sent = sendRes.sent;
    left = sendRes.left;
  }
  const incomplete = dateResult.incomplete + left + sendSkippedForReserve;

  if (deps.gate && seenDirty !== null) {
    try {
      if (dateResult.failed > 0 || incomplete > 0) {
        // Do NOT mark mail-state clean or advance ackVersion / lastSweepAt when any scan was incomplete or failed.
        if (existingState && !existingState.planMailPending) {
          await deps.gate.writeMailState({ ...existingState, planMailPending: true });
        }
      } else {
        const sweepNow = now();
        const summary = await deps.store.getPlanMailGateSummary(new Date(sweepNow));
        await deps.gate.writeMailState({
          v: 1,
          ackVersion: seenDirty.version,
          planMailPending: summary.planMailPending,
          nextMailDueAt: summary.nextMailDueAt,
          lastSweepAt: sweepNow,
        });
      }
    } catch (error) {
      console.error(`billing_gate_refresh_failed mail ${error instanceof Error ? error.name : "unknown"}`);
    }
  }

  return { owed: dateResult.owed, sent, left, failed: dateResult.failed, incomplete };
}
