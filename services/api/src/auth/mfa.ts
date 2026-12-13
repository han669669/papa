import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  AdminGetUserCommand,
  AdminResetUserPasswordCommand,
  AdminSetUserMFAPreferenceCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";

/** Answers whether the person has a second sign-in step switched on. Throws when the sign-in service cannot say. */
export type MfaChecker = ((userSub: string) => Promise<boolean>) & {
  /** Drops a kept "yes" of this person in this instance, so the next request reads the setting again. */
  forget?: (userSub: string) => void;
};

/** An Owner or Admin with no authenticator app must prove this device from their inbox first. */
export class EmailCodeRequiredError extends Error {
  constructor() {
    super("Type the code we sent to your email, then try again. If you are an AI app, ask the person to do this in Papa.");
    this.name = "EmailCodeRequiredError";
  }
}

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
  /** End all sign-ins without changing the person's password. */
  signOutEverywhere(userSub: string): Promise<void>;
  /** The person's sign-in address, or null when they have none. */
  findEmail(userSub: string, options?: { verifiedOnly: boolean }): Promise<string | null>;
  /**
   * For a person whose password a stranger may hold: ends every sign-in and makes the old password useless
   * until the person sets a new one with a code from their inbox. False when every sign-in is ended but the
   * sign-in service could not ask for a new password.
   */
  lockOutStrangers(userSub: string): Promise<boolean>;
}

export function createCognitoMfaRecovery(opts: { region: string; userPoolId: string }): MfaRecovery {
  const client = new CognitoIdentityProviderClient({ region: opts.region });
  async function signOutEverywhere(userSub: string) {
    await client.send(new AdminUserGlobalSignOutCommand({ UserPoolId: opts.userPoolId, Username: userSub }));
  }
  return {
    signOutEverywhere,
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
    async findEmail(userSub, options) {
      const user = await client.send(new AdminGetUserCommand({ UserPoolId: opts.userPoolId, Username: userSub }));
      if (options?.verifiedOnly && !user.UserAttributes?.some((a) => a.Name === "email_verified" && a.Value === "true")) return null;
      return user.UserAttributes?.find((a) => a.Name === "email")?.Value ?? null;
    },
    async lockOutStrangers(userSub) {
      // The password first: a sign-in made with the old one after the sign-out would stay.
      let asked = true;
      try {
        await client.send(new AdminResetUserPasswordCommand({ UserPoolId: opts.userPoolId, Username: userSub }));
      } catch (err) {
        // Only the fault that no retry repairs: the sign-in service has no confirmed address to send a code to.
        // Any other fault is thrown, so the link stays good and nothing is half done.
        if (!(err instanceof Error) || err.name !== "InvalidParameterException") throw err;
        console.error("mfa_password_reset_refused", err.name);
        asked = false;
      }
      await signOutEverywhere(userSub);
      return asked;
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

/** Six digits from the person's inbox. It lasts ten minutes and allows five tries, so it needs no more. */
export function newInboxCode(): string {
  return String(randomInt(1_000_000)).padStart(6, "0");
}

export function hashInboxCode(userSub: string, code: string): string {
  return createHash("sha256").update(`inbox:${userSub}:${code.replace(/\D/g, "")}`).digest("hex");
}

/** The stored form of a code for a sensitive act. It never matches the code of an authenticator set-up. */
export function hashActCode(userSub: string, code: string): string {
  return createHash("sha256").update(`act:${userSub}:${code.replace(/\D/g, "")}`).digest("hex");
}

/** One approval covers exactly one person in one workspace, even on an already trusted device. */
export function hashOwnerResetCode(ownerSub: string, orgId: string, targetSub: string, code: string): string {
  return createHash("sha256").update(JSON.stringify(["owner-reset", ownerSub, orgId, targetSub, code])).digest("hex");
}

export function hashTransferCode(ownerSub: string, orgId: string, targetSub: string, code: string): string {
  return createHash("sha256").update(JSON.stringify(["transfer-ownership", ownerSub, orgId, targetSub, code])).digest("hex");
}

/** A proved device is remembered this long, and a person keeps at most this many. */
export const TRUSTED_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const TRUSTED_DEVICE_MAX = 10;

/** The secret a proved device keeps: 32 random bytes. Only its hash is stored. */
export function newDeviceToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The stored form of a device's secret, or null when it is not one of ours. A secret of one person never matches the row of another. */
export function hashDeviceToken(userSub: string, token: string | undefined): string | null {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return createHash("sha256").update(`device:${userSub}:${token}`).digest("hex");
}

/** A "This was not me" link lasts this long after a set-up, and this long when asked for on the lost-phone page. */
export const UNDO_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const UNDO_LINK_ASKED_TTL_MS = 60 * 60 * 1000;
/** The lost-phone form answers no sooner than this, so the time it takes does not tell a known address from an unknown one. */
export const UNDO_LINK_ANSWER_MS = 1500;

/** The secret part of a link: the person's id, a dot, and 32 random bytes. Only its hash is stored. */
export function newUndoToken(userSub: string): string {
  return `${userSub}.${randomBytes(32).toString("base64url")}`;
}

/** The person a token names and its stored form, or null when the token is not one of ours. */
export function readUndoToken(token: string): { userSub: string; tokenHash: string } | null {
  const dot = token.indexOf(".");
  if (dot < 1 || token.length > 200 || !/^[A-Za-z0-9_-]{43}$/.test(token.slice(dot + 1))) return null;
  return { userSub: token.slice(0, dot), tokenHash: createHash("sha256").update(token).digest("hex") };
}

/** The stored form of a code. A code of one person never matches the row of another. */
export function hashRecoveryCode(userSub: string, code: string): string {
  const typed = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return createHash("sha256").update(`${userSub}:${typed}`).digest("hex");
}
