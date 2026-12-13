import { describe, expect, it, vi } from "vitest";
import { isUnconfirmedRemovalEvent, removeUnconfirmedAccounts, UNCONFIRMED_KEEP_MS, type UnconfirmedAccounts } from "./unconfirmed.js";

const NOW = Date.parse("2026-12-11T00:00:00Z");
const DAY = 86_400_000;

function pool(users: Array<{ username: string; days?: number; confirmed?: boolean }>, pageSize = 2) {
  const live = new Map(users.map((user) => [user.username, { ...user }]));
  const removed: string[] = [];
  const failing = new Set<string>();
  // As the sign-in service: the pages are of the list as it was at the first one.
  let all: Array<{ username: string; days?: number }> = [];
  const accounts: UnconfirmedAccounts = {
    async list(next) {
      if (!next) all = [...live.values()].filter((user) => !user.confirmed);
      const from = next ? Number(next) : 0;
      return {
        accounts: all.slice(from, from + pageSize).map((user) => ({ username: user.username, createdAt: user.days === undefined ? undefined : new Date(NOW - user.days * DAY) })),
        next: from + pageSize < all.length ? String(from + pageSize) : undefined,
      };
    },
    async stillUnconfirmed(username) {
      const user = live.get(username);
      return Boolean(user && !user.confirmed);
    },
    async remove(username) {
      if (failing.has(username)) throw new Error("down");
      live.delete(username);
      removed.push(username);
    },
  };
  return { accounts, removed, live, failing };
}

describe("the removal of accounts never confirmed", () => {
  it("removes an account of 7 days or more, and keeps a newer one, a confirmed one and one with no date", async () => {
    const p = pool([
      { username: "old", days: 8 },
      { username: "new", days: 6 },
      { username: "confirmed", days: 30, confirmed: true },
      { username: "no-date" },
      { username: "edge", days: 7 },
    ]);
    expect(await removeUnconfirmedAccounts({ accounts: p.accounts, now: () => NOW })).toEqual({ removed: 2, failed: 0, left: 0, more: false });
    expect(p.removed.sort()).toEqual(["edge", "old"]);
    expect(UNCONFIRMED_KEEP_MS).toBe(7 * DAY);
  });

  it("reads every page", async () => {
    const p = pool([{ username: "a", days: 1 }, { username: "b", days: 1 }, { username: "c", days: 9 }]);
    expect(await removeUnconfirmedAccounts({ accounts: p.accounts, now: () => NOW })).toMatchObject({ removed: 1 });
    expect(p.removed).toEqual(["c"]);
  });

  it("keeps an account that was confirmed after the list was read", async () => {
    const p = pool([{ username: "late", days: 9 }]);
    const accounts: UnconfirmedAccounts = {
      ...p.accounts,
      list: async (next) => {
        const page = await p.accounts.list(next);
        p.live.get("late")!.confirmed = true;
        return page;
      },
    };
    expect(await removeUnconfirmedAccounts({ accounts, now: () => NOW })).toEqual({ removed: 0, failed: 0, left: 0, more: false });
    expect(p.removed).toEqual([]);
  });

  it("goes on after an account it could not remove, and counts it", async () => {
    const p = pool([{ username: "stuck", days: 9 }, { username: "fine", days: 9 }]);
    p.failing.add("stuck");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await removeUnconfirmedAccounts({ accounts: p.accounts, now: () => NOW })).toEqual({ removed: 1, failed: 1, left: 0, more: false });
      // The account's name is an email address: the log has the fault's name only.
      expect(logged.mock.calls).toEqual([["unconfirmed_account_failed Error"]]);
    } finally {
      logged.mockRestore();
    }
    expect(p.removed).toEqual(["fine"]);
  });

  it("stops by the clock and leaves the rest", async () => {
    const p = pool([{ username: "a", days: 9 }, { username: "b", days: 9 }], 5);
    let clock = NOW;
    const count = await removeUnconfirmedAccounts({ accounts: p.accounts, budgetMs: 25, now: () => (clock += 10) });
    expect(count).toEqual({ removed: 1, failed: 0, left: 1, more: false });
  });

  it("reads no further page once the time is up, even when a page has nothing due", async () => {
    const p = pool([{ username: "a", days: 1 }, { username: "b", days: 1 }, { username: "c", days: 9 }], 2);
    let clock = NOW;
    const count = await removeUnconfirmedAccounts({ accounts: p.accounts, budgetMs: 15, now: () => (clock += 10) });
    expect(count).toEqual({ removed: 0, failed: 0, left: 0, more: true });
    expect(p.removed).toEqual([]);
  });

  it("removes one named account at once, only when it is not confirmed", async () => {
    const p = pool([{ username: "fresh", days: 0 }, { username: "confirmed", days: 0, confirmed: true }, { username: "old", days: 9 }]);
    expect(await removeUnconfirmedAccounts({ accounts: p.accounts, only: "fresh", now: () => NOW })).toMatchObject({ removed: 1 });
    expect(await removeUnconfirmedAccounts({ accounts: p.accounts, only: "confirmed", now: () => NOW })).toMatchObject({ removed: 0 });
    expect(await removeUnconfirmedAccounts({ accounts: p.accounts, only: "nobody", now: () => NOW })).toMatchObject({ removed: 0, failed: 0 });
    expect(p.removed).toEqual(["fresh"]);
  });

  it("knows the schedule's event from a web request", () => {
    expect(isUnconfirmedRemovalEvent({ removeUnconfirmed: true })).toBe(true);
    expect(isUnconfirmedRemovalEvent({ removeUnconfirmed: true, requestContext: {} })).toBe(false);
    expect(isUnconfirmedRemovalEvent({ removeUnconfirmed: "true" })).toBe(false);
    expect(isUnconfirmedRemovalEvent(null)).toBe(false);
  });
});
