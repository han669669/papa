import { createHash } from "node:crypto";
import { AdminDeleteUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import type { PapaStore } from "../store/repository.js";

// An ordinary device proof cannot authorise deletion. Changing address invalidates the proof too.
export function deletionCodeHash(sub: string, email: string, code: string) {
  return createHash("sha256").update(JSON.stringify(["delete-account", sub, email, code])).digest("hex");
}

export function createAccountRemover(region: string, userPoolId: string) {
  const client = new CognitoIdentityProviderClient({ region });
  return async (sub: string) => {
    await client.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: sub }));
  };
}

export interface AccountRemoval {
  signOutEverywhere: (sub: string) => Promise<void>;
  deleteUser: (sub: string) => Promise<void>;
}

/** Only run for a committed removal. A lost reply after Cognito deleted the user is safe to retry. */
export async function finishAccountRemoval(store: PapaStore, provider: AccountRemoval, sub: string) {
  try {
    await provider.signOutEverywhere(sub);
    await provider.deleteUser(sub);
  } catch (err) {
    if (!(err instanceof Error && err.name === "UserNotFoundException")) {
      throw new Error("account_removal_pending", { cause: err });
    }
  }
  await store.finishAccountDeletion(sub);
}

// Only report known service error names. Provider messages and database errors may identify a person.
const serviceErrors = new Set([
  "AccessDeniedException", "NotAuthorizedException", "TooManyRequestsException", "ThrottlingException",
  "InternalErrorException", "ResourceNotFoundException", "InvalidParameterException", "TimeoutError",
]);

export async function retryAccountRemovals(store: PapaStore, provider: AccountRemoval) {
  let finished = 0;
  const failures: string[] = [];
  for (const sub of await store.pendingAccountDeletions()) {
    try {
      await finishAccountRemoval(store, provider, sub);
      finished++;
    } catch (err) {
      const cause = err instanceof Error ? err.cause : undefined;
      failures.push(cause instanceof Error && serviceErrors.has(cause.name) ? cause.name : "unknown");
    }
  }
  if (failures.length) {
    throw new Error(`account_removal_pending ${failures.length} (${[...new Set(failures)].join(", ")}) account_removals_finished ${finished}`);
  }
  return finished;
}
