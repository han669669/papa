import { createHash, randomInt } from "node:crypto";
import {
  AdminGetUserCommand,
  AdminSetUserMFAPreferenceCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";

/** Answers whether the person has a second sign-in step switched on. Throws when the sign-in service cannot say. */
export type MfaChecker = ((userSub: string) => Promise<boolean>) & {
  /** Drops a kept "yes" of this person in this instance, so the next request reads the setting again. */
  forget?: (userSub: string) => void;
};

/** An Owner or Admin tries a sensitive act with no second sign-in step. The API answers 403 `mfa_required`. */
export class MfaRequiredError extends Error {
  constructor() {
    super("Add an authenticator app in the Papa. web app first. An Owner or Admin needs it for keys, AI apps and people.");
  }
}

/** The app is on but the person has no recovery code left. The API answers 403 `recovery_codes_required`. */
export class RecoveryCodesRequiredError extends Error {
  constructor() {
    super("Make new recovery codes in the Papa. web app before you use this workspace as an Owner or Admin.");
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
  const check: MfaChecker = async (userSub) => {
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
  check.forget = (userSub) => void yesUntil.delete(userSub);
  return check;
}

/** What the "lost your phone" form needs from the sign-in service. */
export interface MfaRecovery {
  /** The person's id for this sign-in address, or null when nobody has it. */
  findUserSub(email: string): Promise<string | null>;
  /** Switches the person's authenticator app off. Their password stays as it is. */
  switchOff(userSub: string): Promise<void>;
}

export function createCognitoMfaRecovery(opts: { region: string; userPoolId: string }): MfaRecovery {
  const client = new CognitoIdentityProviderClient({ region: opts.region });
  return {
    async findUserSub(email) {
      try {
        const user = await client.send(new AdminGetUserCommand({ UserPoolId: opts.userPoolId, Username: email }));
        return user.UserAttributes?.find((a) => a.Name === "sub")?.Value ?? null;
      } catch (err) {
        if (err instanceof Error && err.name === "UserNotFoundException") return null;
        throw err;
      }
    },
    async switchOff(userSub) {
      await client.send(
        new AdminSetUserMFAPreferenceCommand({
          UserPoolId: opts.userPoolId,
          Username: userSub,
          SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
        }),
      );
    },
  };
}

export const RECOVERY_CODE_COUNT = 10;
/** No 0, 1, I, L, O or U: a code is typed from paper. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Ten codes of 16 characters, shown as XXXX-XXXX-XXXX-XXXX. That is about 78 bits each, so the stored hashes
 * cannot be searched by a person who reads the table. A short code would need a secret key for that.
 */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    let code = "";
    for (let i = 0; i < 16; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    return code.match(/.{4}/g)!.join("-");
  });
}

/** The stored form of a code. A code of one person never matches the row of another. */
export function hashRecoveryCode(userSub: string, code: string): string {
  const typed = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return createHash("sha256").update(`${userSub}:${typed}`).digest("hex");
}
