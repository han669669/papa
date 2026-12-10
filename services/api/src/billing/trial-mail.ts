import type { FirstDraftsMailer } from "../providers/mail.js";
import type { PapaStore } from "../store/repository.js";

export interface TrialMailDeps {
  store: Pick<PapaStore, "listTrialsDueFirstDraftsMail" | "claimFirstDraftsMail" | "releaseFirstDraftsMail">;
  send: FirstDraftsMailer;
  /** The address of the web app. The email's one link opens it. */
  webAppUrl: string;
}

/** The daily schedule sends this event to the API function. A web request cannot have this shape. */
export function isTrialMailEvent(event: unknown): boolean {
  const e = event as { trialMail?: unknown; requestContext?: unknown } | null;
  return Boolean(e && e.trialMail === true && e.requestContext === undefined);
}

/**
 * Sends the day-3 email to the Owner of each workspace on day 3 to day 9 of its free trial that has made no
 * image. Each workspace is taken before its mail goes out, so two runs at once send one email. A mail the
 * mail service refused is given back, and the next day tries again. Answers how many were sent.
 */
export async function sendFirstDraftsMails(deps: TrialMailDeps): Promise<number> {
  let sent = 0;
  for (const orgId of await deps.store.listTrialsDueFirstDraftsMail()) {
    const claim = await deps.store.claimFirstDraftsMail(orgId);
    if (!claim) continue;
    if (await deps.send({ ...claim, link: deps.webAppUrl })) sent += 1;
    else await deps.store.releaseFirstDraftsMail(orgId);
  }
  return sent;
}
