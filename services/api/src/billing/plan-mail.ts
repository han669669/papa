import type { PlanMailer } from "../providers/mail.js";
import type { OrgBillingInput, OrgBillingRecord, PapaStore, PlanMailDraft } from "../store/repository.js";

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
  return mails;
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
