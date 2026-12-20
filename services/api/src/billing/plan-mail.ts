import type { PlanMailer } from "../providers/mail.js";
import type { OrgBillingInput, OrgBillingRecord, PapaStore, PlanMailDraft } from "../store/repository.js";
import { isPlanMailGateOpen, type BillingGate, type BillingGateState } from "./billing-gate.js";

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
export async function owePlanDateMails(deps: { store: Pick<PapaStore, "listPlanDateOrgs" | "owePlanDateMails">; now?: () => number; budgetMs?: number; random?: () => number }): Promise<number> {
  const now = deps.now ?? Date.now;
  const until = now() + (deps.budgetMs ?? PLAN_DATE_BUDGET_MS);
  let owed = 0;
  let failed = 0;
  const orgs = await deps.store.listPlanDateOrgs();
  // Each run starts at another workspace, so one that stops by the clock does not leave the same ones out.
  const first = orgs.length ? Math.floor((deps.random ?? Math.random)() * orgs.length) : 0;
  for (const orgId of [...orgs.slice(first), ...orgs.slice(0, first)]) {
    if (now() >= until) break;
    try {
      owed += await deps.store.owePlanDateMails(orgId, (billing, failedAt) => planDateMailsFor(billing, failedAt, now()));
    } catch (error) {
      failed += 1;
      console.error(`plan_date_mail_failed ${orgId} ${error instanceof Error ? error.name : "unknown"}`);
    }
  }
  if (failed) console.error(`plan_date_mails_failed ${failed}`);
  return owed;
}

export interface PlanMailDeps {
  store: Pick<PapaStore, "listPlanMailsDue" | "claimPlanMail" | "releasePlanMail" | "markPlanMailSent">;
  send: PlanMailer;
  /** The address of the web app. The email's one link opens it. */
  webAppUrl: string;
  /** The clock, for tests. */
  now?: () => number;
  budgetMs?: number;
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
    const claim = await deps.store.claimPlanMail(orgId, id);
    if (!claim) continue;
    const { token, ...mail } = claim;
    let ok = false;
    try {
      ok = await deps.send({ ...mail, link: deps.webAppUrl });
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
  store: PlanMailDeps["store"] & Pick<PapaStore, "listPlanDateOrgs" | "owePlanDateMails" | "getBillingGateSummary">;
  gate?: BillingGate;
  force?: boolean;
}

export interface GatedPlanMailResult {
  owed: number;
  sent: number;
  left: number;
  failed: number;
  skipped?: "gate_clean";
}

/**
 * Zero-wake hourly PlanMail wrapper using the SSM billing gate.
 * Skips Aurora entirely when the gate is clean (outside the daily 18:00 UTC sweep and non-forced runs).
 */
export async function runGatedPlanMail(deps: GatedPlanMailDeps): Promise<GatedPlanMailResult> {
  const now = deps.now ?? Date.now;
  const start = now();
  let existingGate: BillingGateState | null = null;

  if (deps.gate && !deps.force && new Date(start).getUTCHours() !== 18) {
    existingGate = await deps.gate.read();
    if (!isPlanMailGateOpen(existingGate, start)) {
      return { owed: 0, sent: 0, left: 0, failed: 0, skipped: "gate_clean" };
    }
  }

  let dateMailFailed = false;
  const owed = await owePlanDateMails({ store: deps.store, now: deps.now }).catch((error) => {
    dateMailFailed = true;
    console.error(`plan_date_mails_failed ${error instanceof Error ? error.name : "unknown"}`);
    return 0;
  });
  const { sent, left } = await sendPlanMails(deps);

  if (deps.gate) {
    try {
      const sweepNow = now();
      const summary = await deps.store.getBillingGateSummary(new Date(sweepNow));
      const current = existingGate ?? (await deps.gate.read());
      await deps.gate.write({
        v: 1,
        dirty: current?.dirty ?? false,
        hasOpenDisputes: current?.hasOpenDisputes ?? summary.hasOpenDisputes,
        planMailPending: dateMailFailed || left > 0,
        nextPlanDueAt: current?.nextPlanDueAt ?? summary.nextPlanDueAt,
        nextMailDueAt: summary.nextMailDueAt,
        lastSweepAt: current?.lastSweepAt ?? 0,
      });
    } catch (error) {
      console.error(`billing_gate_refresh_failed ${error instanceof Error ? error.name : "unknown"}`);
    }
  }

  return { owed, sent, left, failed: dateMailFailed ? 1 : 0 };
}
