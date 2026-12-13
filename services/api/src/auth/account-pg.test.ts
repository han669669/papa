import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { expect, it } from "vitest";
import type { PapaDb } from "../db/rls.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { AccountDeletedError, PgPapaStore } from "../store/repository.js";

async function withStore(test: (store: PgPapaStore, pg: PGlite) => Promise<void>) {
  const pg = new PGlite();
  try {
    const db = new URL("../db/", import.meta.url);
    const read = (file: string) => readFileSync(new URL(file, db), "utf8");
    await pg.exec("CREATE ROLE papa_app");
    await pg.exec(read("rls-init.sql"));
    for (const file of readdirSync(new URL("migrations/", db)).sort()) {
      if (file.endsWith(".sql")) await pg.exec(read("migrations/" + file));
    }
    await pg.exec(read("migrations/0039_account_deletions.sql"));
    await pg.exec("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO papa_app; SET ROLE papa_app");
    const store = new PgPapaStore(drizzle(pg) as unknown as PapaDb, createTestEnvelopeVault());
    await test(store, pg);
  } finally {
    await pg.close();
  }
}

it("updates only the signed-in person's memberships and commits all removals or none under RLS", () =>
  withStore(async (store, pg) => {
    const shared = await store.createOrg("other", "other@example.test", { name: "Tea", slug: "tea" });
    const mine = await store.createOrg("me", "old@example.test", { name: "Coffee", slug: "coffee" });
    const invite = await store.createInvite(shared.id, "other", { email: "old@example.test", role: "member" });
    if (!invite || typeof invite === "string") throw new Error("Missing invite");
    await store.acceptInvite(invite.rawToken, "me", "old@example.test");
    const hash = "a".repeat(64);
    await store.replaceMfaRecoveryCodes("me", [hash]);
    await store.replaceMfaRecoveryCodes("other", [hash]);
    await store.addTrustedDevice("me", hash, 60_000, 10);
    await store.addMfaUndoLink("me", hash, 60_000);
    await store.issueMfaInboxCode("me", hash);

    expect(await store.syncAccountEmail("me", async () => null)).toBeNull();
    expect((await store.getMembership(shared.id, "me"))?.email).toBe("old@example.test");
    // Another tab verifies a new address before the first Cognito lookup returns.
    await expect(store.syncAccountEmail("me", async () => {
      await store.syncAccountEmail("me", async () => "new@example.test");
      return "old@example.test";
    })).rejects.toThrow("account_email_changed");
    for (const org of [shared, mine]) {
      expect((await store.getMembership(org.id, "me"))?.email).toBe("new@example.test");
    }
    expect((await store.getMembership(shared.id, "other"))?.email).toBe("other@example.test");
    expect(await store.beginAccountDeletion("me")).toBe(false);
    expect(await store.listUserOrgs("me")).toHaveLength(2);
    expect((await store.closeOrg(mine.id, "me", mine.slug)).ok).toBe(true);

    // Fail the last write, after both memberships and the recovery data have changed.
    await pg.exec("RESET ROLE; REVOKE INSERT ON account_deletions FROM papa_app; SET ROLE papa_app");
    await expect(store.beginAccountDeletion("me")).rejects.toMatchObject({
      code: "42501", message: "permission denied for table account_deletions",
    });
    expect(await store.getMembership(shared.id, "me")).toBeTruthy();
    expect(await store.listClosedOrgs("me")).toHaveLength(1);
    expect(await store.countMfaRecoveryCodes("me")).toBe(1);
    await pg.exec("RESET ROLE; GRANT INSERT ON account_deletions TO papa_app; SET ROLE papa_app");
    expect(await store.beginAccountDeletion("me")).toBe(true);
    for (const org of [shared, mine]) {
      expect((await store.listMembers(org.id)).some((m) => m.userSub === "me")).toBe(false);
      const events = (await store.listAuditEvents(org.id)).filter((e) => e.action === "member.remove");
      expect(events).toHaveLength(1);
      expect(events[0]?.metadata).toMatchObject({ actorSub: "me", accountDeleted: true });
    }
    expect(await store.countMfaRecoveryCodes("me")).toBe(0);
    expect(await store.countMfaRecoveryCodes("other")).toBe(1);
    expect(await store.hasTrustedDevice("me", hash)).toBe(false);
    expect(await store.claimMfaUndoLink("me", hash)).toBe(false);
    expect((await pg.query("SELECT * FROM org_memberships")).rows).toEqual([]);
    await pg.exec("BEGIN; SET LOCAL app.user_sub = 'other'");
    expect((await pg.query("SELECT * FROM account_deletions")).rows).toEqual([]);
    await pg.exec("ROLLBACK");
    expect(await store.pendingAccountDeletions()).toEqual(["me"]);
    await store.finishAccountDeletion("me");
    expect(await store.pendingAccountDeletions()).toEqual([]);
    await expect(store.addTrustedDevice("me", hash, 60_000, 10)).rejects.toThrow(AccountDeletedError);
    await expect(store.acceptInvite(invite.rawToken, "me", "old@example.test")).rejects.toThrow(AccountDeletedError);
    await pg.exec("RESET ROLE; UPDATE account_deletions SET completed_at = now() - interval '2 days'; SET ROLE papa_app");
    await store.pendingAccountDeletions();
    await pg.exec("RESET ROLE");
    expect((await pg.query("SELECT * FROM account_deletions")).rows).toEqual([]);
    expect((await pg.query("SELECT * FROM mfa_inbox_codes")).rows).toEqual([]);
  }), 30_000);

it("commits ownership and Activity together under RLS and serialises competing handovers", () =>
  withStore(async (store, pg) => {
    const org = await store.createOrg("old", "old@example.test", { name: "Tea", slug: "tea" });
    const other = await store.createOrg("old", "old@example.test", { name: "Coffee", slug: "coffee" });
    for (const sub of ["a", "b"]) {
      const email = `${sub}@example.test`;
      const invite = await store.createInvite(org.id, "old", { email, role: sub === "a" ? "member" : "admin" });
      if (!invite || typeof invite === "string") throw new Error("Missing invite");
      await store.acceptInvite(invite.rawToken, sub, email);
    }
    const role = async (sub: string) => (await store.getMembership(org.id, sub))?.role;
    const events = async () => (await store.listAuditEvents(org.id)).filter((e) => e.action === "member.ownership_transferred");
    expect(await store.transferOwnership(other.id, "old", "a")).toBeNull();
    expect(await store.transferOwnership(org.id, "a", "old")).toBeNull();
    expect(await store.transferOwnership(org.id, "old", "old")).toBeNull();
    expect(await store.setMemberRole(org.id, "old", "b", "owner")).toBe("forbidden");
    expect(await store.setMemberRole(org.id, "old", "old", "admin")).toBe("last_owner");
    await pg.exec("RESET ROLE; REVOKE INSERT ON audit_events FROM papa_app; SET ROLE papa_app");
    await expect(store.transferOwnership(org.id, "old", "a")).rejects.toMatchObject({
      code: "42501", message: "permission denied for table audit_events",
    });
    expect(await role("old")).toBe("owner");
    expect(await role("a")).toBe("member");
    expect(await events()).toEqual([]);
    await pg.exec("RESET ROLE; GRANT INSERT ON audit_events TO papa_app; SET ROLE papa_app");
    const results = await Promise.all(["a", "b"].map((sub) => store.transferOwnership(org.id, "old", sub)));
    expect(results.filter(Boolean)).toEqual(["Tea"]);
    const winner = results[0] ? "a" : "b";
    expect(await role("old")).toBe("admin");
    expect(await role(winner)).toBe("owner");
    expect(await events()).toEqual([expect.objectContaining({ targetId: winner, metadata: { actorSub: "old", from: winner === "a" ? "member" : "admin" } })]);
    expect(await store.removeMember(org.id, winner, winner)).toBe("last_owner");
    expect(await store.beginAccountDeletion(winner)).toBe(false);
    expect((await store.getMembership(other.id, "old"))?.role).toBe("owner");
    expect((await store.closeOrg(org.id, winner, org.slug)).ok).toBe(true);
    expect(await store.transferOwnership(org.id, winner, "old")).toBeNull();
    expect(await store.setMemberRole(org.id, winner, "old", "member")).toBe("forbidden");
    expect(await store.removeMember(org.id, winner, "old")).toBe("forbidden");
    expect(await events()).toHaveLength(1);
    expect((await pg.query("SELECT * FROM org_memberships")).rows).toEqual([]);
  }), 30_000);
