import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { ReviewMail, ReviewMailer } from "./providers/mail.js";
import type { PapaStore } from "./store/repository.js";

/** Only the reviewed brief and decision cross the queue. Look up the recipients when the mail goes out. */
export type ReviewNotice = Omit<ReviewMail, "to" | "link" | "workspaceName"> & { orgId: string; batchId?: string };

export function createReviewQueue(region: string, functionName: string) {
  const client = new LambdaClient({ region, maxAttempts: 1 });
  return async (reviewMail: ReviewNotice) => {
    const response = await client.send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: "Event",
        Payload: Buffer.from(JSON.stringify({ reviewMail })),
      }),
      { abortSignal: AbortSignal.timeout(1500) },
    );
    if (response.StatusCode !== 202) throw new Error("Review mail was not queued");
  };
}

export function reviewMailEvent(event: unknown): ReviewNotice | null {
  const e = event as { requestContext?: unknown; reviewMail?: ReviewNotice } | null;
  return e?.requestContext === undefined ? e?.reviewMail ?? null : null;
}

export function reviewMailFailure(reason: "unconfigured" | "queue" | "team" | "delivery" | "timeout") {
  console.error(JSON.stringify({ event: "review_mail_failed", reason }));
}

/** Do not retry the whole team when a single address fails. Leave time for the last SES call (8 seconds). */
export async function sendReviewMail(
  { orgId, batchId, ...decision }: ReviewNotice,
  store: Pick<PapaStore, "getReviewMailTeam">,
  send: ReviewMailer,
  link: string,
  remainingMs: () => number,
): Promise<void> {
  const team = await store.getReviewMailTeam(orgId, batchId).catch(() => {
    reviewMailFailure("team");
    return null;
  });
  if (!team) return;
  const batchSize = 5;
  for (let start = 0; start < team.recipients.length; start += batchSize) {
    if (remainingMs() < 9_000) {
      reviewMailFailure("timeout");
      return;
    }
    const results = await Promise.allSettled(
      team.recipients.slice(start, start + batchSize).map(async (to) =>
        send({ ...decision, workspaceName: team.workspaceName, to, link }),
      ),
    );
    if (results.some((r) => r.status === "rejected" || !r.value)) reviewMailFailure("delivery");
  }
}
