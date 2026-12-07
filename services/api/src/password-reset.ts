import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { createDataApiDb } from "./db/rls.js";
import { createAwsKmsVault } from "./security/kms-vault.js";
import { PgPapaStore, type PapaStore } from "./store/repository.js";

/**
 * A new password forgets the devices a person proved from their inbox.
 *
 * The sign-in service calls this function right after "Forgot your password?" ends well (its post-confirmation
 * step). It has 5 seconds, and the database may be asleep, so that call only puts the person on a queue. The
 * queue calls this function again, and that call forgets the devices. A call that fails goes back on the queue;
 * one that fails every time lands in the dead-letter queue, which raises an alarm.
 */

const NEW_PASSWORD = "PostConfirmation_ConfirmForgotPassword";
const SUB = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface SignInServiceEvent {
  triggerSource?: string;
  request?: { userAttributes?: Record<string, string | undefined> };
}

export interface QueueEvent {
  Records: Array<{ body?: string }>;
}

export interface PasswordResetDeps {
  enqueue(userSub: string): Promise<void>;
  store: Pick<PapaStore, "clearTrustedDevices">;
}

export function createPasswordResetHandler(deps: PasswordResetDeps) {
  return async <E extends SignInServiceEvent | QueueEvent>(event: E): Promise<E> => {
    if ("Records" in event && Array.isArray(event.Records)) {
      for (const record of event.Records) {
        const userSub = (JSON.parse(record.body ?? "{}") as { userSub?: unknown }).userSub;
        // A body with no person in it can never succeed, so it is dropped, not tried again.
        if (typeof userSub === "string" && SUB.test(userSub)) await deps.store.clearTrustedDevices(userSub);
      }
      return event;
    }

    // The sign-in service wants its own event back. Sign-up ends in this step too, and has no device to forget.
    const cognito = event as SignInServiceEvent;
    const userSub = cognito.request?.userAttributes?.sub;
    if (cognito.triggerSource === NEW_PASSWORD && typeof userSub === "string" && SUB.test(userSub)) {
      await deps.enqueue(userSub);
    }
    return event;
  };
}

let live: ReturnType<typeof createPasswordResetHandler> | undefined;

export async function handler<E extends SignInServiceEvent | QueueEvent>(event: E): Promise<E> {
  if (!live) {
    const region = process.env.AWS_REGION ?? "ap-southeast-2";
    const dbClusterArn = process.env.DB_CLUSTER_ARN;
    const dbSecretArn = process.env.DB_SECRET_ARN;
    const byokKmsKeyArn = process.env.BYOK_KMS_KEY_ARN;
    const queueUrl = process.env.PASSWORD_RESET_QUEUE_URL;
    if (!dbClusterArn || !dbSecretArn || !byokKmsKeyArn || !queueUrl) {
      throw new Error("Password reset environment is incomplete.");
    }
    const sqs = new SQSClient({ region });
    const store = new PgPapaStore(
      createDataApiDb({ resourceArn: dbClusterArn, secretArn: dbSecretArn, database: process.env.DB_NAME ?? "papa", region }),
      createAwsKmsVault({ keyArn: byokKmsKeyArn, region }),
    );
    live = createPasswordResetHandler({
      store,
      enqueue: async (userSub) => {
        await sqs.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify({ userSub }) }));
      },
    });
  }
  return live(event);
}
