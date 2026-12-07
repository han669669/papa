import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { createDataApiDb } from "./db/rls.js";
import { createAwsKmsVault } from "./security/kms-vault.js";
import { PgPapaStore, type PapaStore } from "./store/repository.js";

/**
 * What follows a step of the sign-in service, and the daily clean-up of Activity. One function, three callers.
 *
 * 1. The sign-in service calls it right after "Forgot your password?" ends well (its post-confirmation step)
 *    and right after a sign-in (its post-authentication step). It has 5 seconds, and the database may be
 *    asleep, so that call only puts the person on a queue.
 * 2. The queue calls it again. That call forgets the person's remembered devices after a new password, or
 *    writes "Signed in" to Activity. A call that fails goes back on the queue; one that fails every time
 *    lands in the dead-letter queue, which raises an alarm.
 * 3. A daily schedule calls it with `{ prune: true }` to remove Activity entries older than 12 months.
 *
 * A sign-in that cannot be queued is still a sign-in: the fault is logged under SIGN_IN_NOT_QUEUED, which
 * raises an alarm, and the person gets in. A new password that cannot be queued fails loudly, as before.
 */

const NEW_PASSWORD = "PostConfirmation_ConfirmForgotPassword";
const SIGNED_IN = "PostAuthentication_Authentication";
const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The infrastructure counts log lines with this word (infra/lib/papa-stack.ts). */
export const SIGN_IN_NOT_QUEUED = "sign_in_not_queued";

export type QueuedKind = "new_password" | "sign_in";

export interface SignInServiceEvent {
  triggerSource?: string;
  request?: { userAttributes?: Record<string, string | undefined> };
}

export interface QueueEvent {
  Records: Array<{ body?: string }>;
}

export interface ScheduleEvent {
  prune: true;
}

export interface SignInEventDeps {
  enqueue(userSub: string, kind: QueuedKind): Promise<void>;
  store: Pick<PapaStore, "clearTrustedDevices" | "recordSignIn" | "pruneAuditEvents">;
  warn?: (line: string) => void;
  note?: (line: string) => void;
}

export function createSignInEventHandler(deps: SignInEventDeps) {
  return async <E extends SignInServiceEvent | QueueEvent | ScheduleEvent>(event: E): Promise<E> => {
    if ("prune" in event && event.prune === true) {
      const removed = await deps.store.pruneAuditEvents();
      (deps.note ?? console.log)(`activity_pruned ${removed}`);
      return event;
    }

    if ("Records" in event && Array.isArray(event.Records)) {
      for (const record of event.Records) {
        const body = JSON.parse(record.body ?? "{}") as { userSub?: unknown; kind?: unknown };
        // A body with no person in it can never succeed, so it is dropped, not tried again.
        if (typeof body.userSub !== "string" || !SUB.test(body.userSub)) continue;
        // A message from before sign-ins were recorded has no kind: it is a new password.
        if (body.kind === "sign_in") await deps.store.recordSignIn(body.userSub);
        else if (body.kind === undefined || body.kind === "new_password") await deps.store.clearTrustedDevices(body.userSub);
      }
      return event;
    }

    // The sign-in service wants its own event back. Sign-up ends in the post-confirmation step too, and has no
    // device to forget.
    const cognito = event as SignInServiceEvent;
    const userSub = cognito.request?.userAttributes?.sub;
    if (typeof userSub !== "string" || !SUB.test(userSub)) return event;
    if (cognito.triggerSource === NEW_PASSWORD) await deps.enqueue(userSub, "new_password");
    if (cognito.triggerSource === SIGNED_IN) {
      // An error here would refuse the sign-in. The line holds no person and no reason from the outside.
      await deps.enqueue(userSub, "sign_in").catch(() => (deps.warn ?? console.error)(SIGN_IN_NOT_QUEUED));
    }
    return event;
  };
}

let live: ReturnType<typeof createSignInEventHandler> | undefined;

export async function handler<E extends SignInServiceEvent | QueueEvent | ScheduleEvent>(event: E): Promise<E> {
  try {
    return await run(event);
  } catch (err) {
    // A fault in the set-up (a missing setting) must not refuse a sign-in either.
    if ((event as SignInServiceEvent).triggerSource !== SIGNED_IN) throw err;
    console.error(SIGN_IN_NOT_QUEUED);
    return event;
  }
}

async function run<E extends SignInServiceEvent | QueueEvent | ScheduleEvent>(event: E): Promise<E> {
  if (!live) {
    const region = process.env.AWS_REGION ?? "ap-southeast-2";
    const dbClusterArn = process.env.DB_CLUSTER_ARN;
    const dbSecretArn = process.env.DB_SECRET_ARN;
    const byokKmsKeyArn = process.env.BYOK_KMS_KEY_ARN;
    const queueUrl = process.env.PASSWORD_RESET_QUEUE_URL;
    if (!dbClusterArn || !dbSecretArn || !byokKmsKeyArn || !queueUrl) {
      throw new Error("Sign-in events environment is incomplete.");
    }
    const sqs = new SQSClient({ region });
    const store = new PgPapaStore(
      createDataApiDb({ resourceArn: dbClusterArn, secretArn: dbSecretArn, database: process.env.DB_NAME ?? "papa", region }),
      createAwsKmsVault({ keyArn: byokKmsKeyArn, region }),
    );
    live = createSignInEventHandler({
      store,
      enqueue: async (userSub, kind) => {
        await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify({ userSub, kind }) }));
      },
    });
  }
  return live(event);
}
