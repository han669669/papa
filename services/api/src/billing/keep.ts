import type { ReadOnlyMailer } from "../providers/mail.js";
import type { HousePlan, OrgBillingRecord, PapaStore } from "../store/repository.js";
import { hasOpenDispute, planHasEnded } from "./lock.js";

const DAY_MS = 24 * 3600_000;
/** A read-only workspace is kept this long, then deleted the normal way (kept 30 more days, can be restored). */
export const READ_ONLY_KEEP_DAYS = 90;
/** The Owner is told on these days. */
export const READ_ONLY_FIRST_MAIL_DAY = 60;
export const READ_ONLY_LAST_MAIL_DAY = 83;
/** No workspace is deleted sooner than this after its last email, however late that email went out. */
export const READ_ONLY_NOTICE_DAYS = READ_ONLY_KEEP_DAYS - READ_ONLY_LAST_MAIL_DAY;

/** What Papa. keeps of the 90 days of a read-only workspace. `since` null: they do not run. */
export interface ReadOnlyClock {
  since: string | null;
  /** The subscription at Stripe the days are counted for. A new plan that ends starts new days. */
  subscriptionId: string | null;
  firstMailAt: string | null;
  lastMailAt: string | null;
}

export type ReadOnlyKeepAct = "none" | "start" | "clear" | "first_mail" | "last_mail" | "delete";

/**
 * The next thing the daily step does for one open workspace. The days run only while the plan has ended, no
 * payment is in dispute and Papa. gave no free plan; they start again when a dispute closes or a new plan ends.
 * The workspace is deleted on day 90 at the earliest, and never without the last email 7 days before.
 */
export function readOnlyKeepAct(
  billing: Pick<OrgBillingRecord, "status" | "openDisputes" | "stripeSubscriptionId"> | null,
  house: HousePlan | null,
  clock: ReadOnlyClock,
  now = Date.now(),
): ReadOnlyKeepAct {
  const runs = Boolean(billing) && planHasEnded(billing, house) && !hasOpenDispute(billing, house);
  if (!runs) return clock.since ? "clear" : "none";
  if (!clock.since || clock.subscriptionId !== billing!.stripeSubscriptionId) return "start";
  const days = (now - new Date(clock.since).getTime()) / DAY_MS;
  if (clock.lastMailAt) {
    const told = (now - new Date(clock.lastMailAt).getTime()) / DAY_MS;
    return days >= READ_ONLY_KEEP_DAYS && told >= READ_ONLY_NOTICE_DAYS ? "delete" : "none";
  }
  // The first email always goes out before the last, however late: a refused first email is not left out.
  if (!clock.firstMailAt) return days >= READ_ONLY_FIRST_MAIL_DAY ? "first_mail" : "none";
  return days >= READ_ONLY_LAST_MAIL_DAY ? "last_mail" : "none";
}

/** The day the workspace is deleted, as an email sent at `now` names it. */
export function readOnlyDeleteDay(since: string, which: "first" | "last", now = Date.now()): string {
  const day90 = new Date(since).getTime() + READ_ONLY_KEEP_DAYS * DAY_MS;
  // A late first email is followed by the last one a day later, and that by 7 days.
  const soonest = now + (READ_ONLY_NOTICE_DAYS + (which === "first" ? 1 : 0)) * DAY_MS;
  return new Date(Math.max(day90, soonest)).toISOString();
}

export interface ReadOnlyKeepDeps {
  store: Pick<PapaStore, "listReadOnlyKeepDue" | "stepReadOnlyKeep" | "releaseReadOnlyMail">;
  send: ReadOnlyMailer;
  /** The address of the web app. The email's one link opens it. */
  webAppUrl: string;
  /** The clock, for tests. */
  now?: () => number;
}

/** The daily schedule sends this event to the API function. A web request cannot have this shape. */
export function isReadOnlyKeepEvent(event: unknown): boolean {
  const e = event as { readOnlyKeep?: unknown; requestContext?: unknown } | null;
  return Boolean(e && e.readOnlyKeep === true && e.requestContext === undefined);
}

/** As for the day-3 email: no new workspace after 10 seconds, so the step is never cut between the mark and the mail. */
export const READ_ONLY_KEEP_BUDGET_MS = 10_000;

/**
 * Once a day, for each read-only workspace: starts its 90 days, mails the Owner on day 60 and day 83, and
 * deletes it after day 90 (closed, kept 30 more days, an Owner can restore it). Each mail is taken before it
 * goes out, so two runs at once send one; a mail the mail service refused is given back for the next day.
 */
export async function keepReadOnlyWorkspaces(deps: ReadOnlyKeepDeps): Promise<{ mails: number; deleted: number; left: number }> {
  const now = deps.now ?? Date.now;
  const until = now() + READ_ONLY_KEEP_BUDGET_MS;
  const due = await deps.store.listReadOnlyKeepDue();
  let mails = 0;
  let deleted = 0;
  for (const [at, orgId] of due.entries()) {
    if (now() >= until) return { mails, deleted, left: due.length - at };
    const step = await deps.store.stepReadOnlyKeep(orgId, now());
    if (!step) continue;
    if (step.kind === "deleted") {
      deleted += 1;
      continue;
    }
    let ok = false;
    try {
      ok = await deps.send({ ...step.mail, link: deps.webAppUrl });
    } finally {
      if (!ok) await deps.store.releaseReadOnlyMail(orgId, step.mail.which).catch(() => deps.store.releaseReadOnlyMail(orgId, step.mail.which));
    }
    if (ok) mails += 1;
  }
  return { mails, deleted, left: 0 };
}
