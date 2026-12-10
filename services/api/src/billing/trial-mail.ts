import type { FirstDraftsMailer } from "../providers/mail.js";
import type { PapaStore } from "../store/repository.js";

export interface TrialMailDeps {
  store: Pick<PapaStore, "listTrialsDueFirstDraftsMail" | "claimFirstDraftsMail" | "releaseFirstDraftsMail">;
  send: FirstDraftsMailer;
  /** The address of the web app. The email's one link opens it. */
  webAppUrl: string;
  /** The clock, for tests. */
  now?: () => number;
}

/** The daily schedule sends this event to the API function. A web request cannot have this shape. */
export function isTrialMailEvent(event: unknown): boolean {
  const e = event as { trialMail?: unknown; requestContext?: unknown } | null;
  return Boolean(e && e.trialMail === true && e.requestContext === undefined);
}

/**
 * The API function stops after 30 seconds, and one mail can take 16 (two tries of 8). So the step takes no new
 * workspace after 10 seconds: it is never cut between the mark and the mail. What is left waits for the next day.
 */
export const TRIAL_MAIL_BUDGET_MS = 10_000;

/**
 * Sends the day-3 email to the Owner of each workspace on day 3 to day 9 of its free trial that has made no
 * image. Each workspace is taken before its mail goes out, so two runs at once send one email. A mail the
 * mail service refused is given back, and the next day tries again. Answers how many were sent and how many
 * workspaces it left for the next day.
 */
export async function sendFirstDraftsMails(deps: TrialMailDeps): Promise<{ sent: number; left: number }> {
  const now = deps.now ?? Date.now;
  const until = now() + TRIAL_MAIL_BUDGET_MS;
  const due = await deps.store.listTrialsDueFirstDraftsMail();
  let sent = 0;
  for (const [at, orgId] of due.entries()) {
    if (now() >= until) return { sent, left: due.length - at };
    const claim = await deps.store.claimFirstDraftsMail(orgId);
    if (!claim) continue;
    let ok = false;
    try {
      ok = await deps.send({ ...claim, link: deps.webAppUrl });
    } finally {
      // Also when the send threw. One more try if the first could not write, so the mark does not stay.
      if (!ok) await deps.store.releaseFirstDraftsMail(orgId).catch(() => deps.store.releaseFirstDraftsMail(orgId));
    }
    if (ok) sent += 1;
  }
  return { sent, left: 0 };
}
