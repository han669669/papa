import { AdminGetUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";

/** Answers whether the person has a second sign-in step switched on. Throws when the sign-in service cannot say. */
export type MfaChecker = (userSub: string) => Promise<boolean>;

/** An Owner or Admin acts in a workspace with no second sign-in step. The API answers 403 `mfa_required`. */
export class MfaRequiredError extends Error {
  constructor() {
    super("Set up an authenticator app before you use this workspace as an Owner or Admin.");
  }
}

/** A "yes" is kept this long. A "no" is never kept, so a person who has just set it up gets in at once. */
const YES_TTL_MS = 60_000;
const YES_CACHE_MAX = 1000;

/**
 * Reads the person's own setting from the user pool. The pool keeps MFA optional so that a Member is not forced;
 * a person who has switched it on is asked for a code at every sign-in. The person can switch it off again with
 * their own token, so the answer is read again after a minute.
 */
export function createCognitoMfaChecker(opts: {
  region: string;
  userPoolId: string;
  /** For tests: stands in for the call to the user pool. */
  readSettings?: (userSub: string) => Promise<string[]>;
  now?: () => number;
}): MfaChecker {
  const client = opts.readSettings ? null : new CognitoIdentityProviderClient({ region: opts.region });
  const readSettings =
    opts.readSettings ??
    (async (userSub: string) =>
      (await client!.send(new AdminGetUserCommand({ UserPoolId: opts.userPoolId, Username: userSub }))).UserMFASettingList ?? []);
  const clock = opts.now ?? Date.now;
  const yesUntil = new Map<string, number>();
  return async (userSub) => {
    const now = clock();
    if ((yesUntil.get(userSub) ?? 0) > now) return true;
    yesUntil.delete(userSub);
    const on = (await readSettings(userSub)).length > 0;
    if (on) {
      if (yesUntil.size >= YES_CACHE_MAX) {
        for (const [sub, until] of yesUntil) if (until <= now) yesUntil.delete(sub);
        if (yesUntil.size >= YES_CACHE_MAX) yesUntil.clear();
      }
      yesUntil.set(userSub, now + YES_TTL_MS);
    }
    return on;
  };
}
