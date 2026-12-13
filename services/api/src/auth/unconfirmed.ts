import { AdminDeleteUserCommand, AdminGetUserCommand, CognitoIdentityProviderClient, ListUsersCommand } from "@aws-sdk/client-cognito-identity-provider";

/** An account whose email address was never confirmed is kept this long. */
export const UNCONFIRMED_KEEP_MS = 7 * 86_400_000;
/** No new account after this long: the function has 30 seconds. */
export const UNCONFIRMED_BUDGET_MS = 18_000;

export interface UnconfirmedAccounts {
  /** One page of the accounts never confirmed, with the word for the next page. */
  list(next?: string): Promise<{ accounts: Array<{ username: string; createdAt: Date | undefined }>; next?: string }>;
  /** True when the account is still not confirmed at this moment. False when it is confirmed, or gone. */
  stillUnconfirmed(username: string): Promise<boolean>;
  remove(username: string): Promise<void>;
}

/** The daily schedule sends this event to the API function. A web request cannot have this shape. */
export function isUnconfirmedRemovalEvent(event: unknown): boolean {
  const e = event as { removeUnconfirmed?: unknown; requestContext?: unknown } | null;
  return Boolean(e && e.removeUnconfirmed === true && e.requestContext === undefined);
}

/**
 * Removes each account that was made 7 days ago or more and whose email address was never confirmed. Such an
 * account never signed in, so it has no workspace and no record in the database: only the sign-in service
 * knows it. The status is read once more just before the removal, so a person who confirms while the list is
 * read keeps the account. An account with no date is kept.
 * `only` is for the operator and the live test: that one account is removed at once, whatever its age, and
 * still only when it is not confirmed.
 */
export async function removeUnconfirmedAccounts(deps: {
  accounts: UnconfirmedAccounts;
  only?: string;
  now?: () => number;
  budgetMs?: number;
}): Promise<{ removed: number; failed: number; left: number }> {
  const now = deps.now ?? Date.now;
  const until = now() + (deps.budgetMs ?? UNCONFIRMED_BUDGET_MS);
  const count = { removed: 0, failed: 0, left: 0 };
  const remove = async (username: string) => {
    try {
      if (!(await deps.accounts.stillUnconfirmed(username))) return;
      await deps.accounts.remove(username);
      count.removed += 1;
    } catch (error) {
      count.failed += 1;
      // The name of the fault only: the account's name is an email address.
      console.error(`unconfirmed_account_failed ${error instanceof Error ? error.name : "unknown"}`);
    }
  };
  if (deps.only) {
    await remove(deps.only);
    return count;
  }
  const before = now() - UNCONFIRMED_KEEP_MS;
  let next: string | undefined;
  do {
    const page = await deps.accounts.list(next);
    const due = page.accounts.filter((account) => account.createdAt && account.createdAt.getTime() <= before);
    for (const [index, account] of due.entries()) {
      if (now() >= until) {
        // What is left of this page; the pages after it are not counted.
        count.left += due.length - index;
        return count;
      }
      await remove(account.username);
    }
    next = page.next;
  } while (next);
  return count;
}

/** The accounts of one user pool. */
export function createCognitoUnconfirmedAccounts(opts: { region: string; userPoolId: string }): UnconfirmedAccounts {
  const client = new CognitoIdentityProviderClient({ region: opts.region });
  return {
    async list(next) {
      const page = await client.send(
        new ListUsersCommand({ UserPoolId: opts.userPoolId, Filter: 'cognito:user_status = "UNCONFIRMED"', Limit: 60, PaginationToken: next }),
      );
      return {
        accounts: (page.Users ?? []).flatMap((user) => (user.Username && user.UserStatus === "UNCONFIRMED" ? [{ username: user.Username, createdAt: user.UserCreateDate }] : [])),
        next: page.PaginationToken,
      };
    },
    async stillUnconfirmed(username) {
      try {
        return (await client.send(new AdminGetUserCommand({ UserPoolId: opts.userPoolId, Username: username }))).UserStatus === "UNCONFIRMED";
      } catch (error) {
        if (error instanceof Error && error.name === "UserNotFoundException") return false;
        throw error;
      }
    },
    async remove(username) {
      await client.send(new AdminDeleteUserCommand({ UserPoolId: opts.userPoolId, Username: username }));
    },
  };
}
