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
    if (!(err instanceof Error && err.name === "UserNotFoundException")) throw new Error("account_removal_pending");
  }
  await store.finishAccountDeletion(sub);
}

export async function retryAccountRemovals(store: PapaStore, provider: AccountRemoval) {
  let failed = 0;
  for (const sub of await store.pendingAccountDeletions()) {
    try {
      await finishAccountRemoval(store, provider, sub);
    } catch {
      failed++;
    }
  }
  if (failed) throw new Error(`account_removal_pending ${failed}`);
}
