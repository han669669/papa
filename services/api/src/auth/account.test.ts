import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { renderMfaMail, type MfaMail } from "../providers/mail.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { AccountDeletedError, MemoryPapaStore } from "../store/repository.js";
import { retryAccountRemovals } from "./account.js";
import { hashActCode } from "./mfa.js";

async function setup() {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const a = await store.createOrg("me", "old@example.test", { name: "Tea", slug: "tea" });
  const b = await store.createOrg("other", "other@example.test", { name: "Coffee", slug: "coffee" });
  const outside = await store.createOrg("other", "other@example.test", { name: "Juice", slug: "juice" });
  await store.addMembershipForTest({ orgId: a.id, userSub: "other", email: "other@example.test", role: "owner", status: "active" });
  await store.addMembershipForTest({ orgId: b.id, userSub: "me", email: "old@example.test", role: "member", status: "active" });
  const resolveVerifiedEmail = vi.fn(async (): Promise<string | null> => "new@example.test");
  const sendMfaMail = vi.fn(async (_mail: MfaMail) => true);
  const accountRemoval = {
    signOutEverywhere: vi.fn(async (_sub: string) => undefined),
    deleteUser: vi.fn(async (_sub: string) => undefined),
  };
  const app = createApp({
    stage: "test", region: "ap-southeast-2", store, webClientId: "web",
    verifyToken: async (token) => ({ sub: "me", scope: "papa/org", clientId: token }),
    resolveVerifiedEmail, sendMfaMail, accountRemoval,
  });
  const post = (body: unknown, path = "delete", client = "web") => app.request("/v1/account/" + path, {
    method: "POST", headers: { authorization: "Bearer " + client, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  async function proof() {
    expect(await (await post({ action: "send_code" })).json()).toEqual({ sent: true });
    const mail = sendMfaMail.mock.calls.at(-1)![0];
    if (mail.kind !== "delete_account") throw new Error("Missing deletion code");
    expect(mail.to).toBe("new@example.test");
    expect(renderMfaMail(mail).text).toContain("delete your own");
    return { action: "delete", confirmation: "DELETE", code: mail.code };
  }
  const events = async (id: string) => (await store.listAuditEvents(id)).filter((e) => e.action === "member.remove");
  return { store, a, b, outside, resolveVerifiedEmail, sendMfaMail, accountRemoval, app, post, proof, events };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Verified account email", () => {
  it("uses only the verified address for the caller across their workspaces", async () => {
    const f = await setup();
    const res = await f.post({ email: "other@example.test", userSub: "other" }, "email");
    expect(await res.json()).toEqual({ email: "new@example.test" });
    for (const org of [f.a, f.b]) {
      expect((await f.store.getMembership(org.id, "me"))?.email).toBe("new@example.test");
      expect((await f.store.getMembership(org.id, "other"))?.email).toBe("other@example.test");
    }
    expect(await f.store.getMembership(f.outside.id, "me")).toBeNull();
  });

  it("keeps the old address until verification and repairs an interrupted sync on next load", async () => {
    const f = await setup();
    f.resolveVerifiedEmail.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("unavailable"));
    expect((await f.post({}, "email")).status).toBe(409);
    expect((await f.post({}, "email")).status).toBe(503);
    expect((await f.store.getMembership(f.a.id, "me"))?.email).toBe("old@example.test");
    const res = await f.app.request("/v1/orgs", { headers: { authorization: "Bearer web" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ accountEmail: "new@example.test" });
    expect((await f.store.getMembership(f.a.id, "me"))?.email).toBe("new@example.test");
  });

  it("retries all memberships on next load if a workspace joins with a different address during lookup", async () => {
    const f = await setup();
    f.resolveVerifiedEmail.mockImplementationOnce(async () => {
      await f.store.addMembershipForTest({
        orgId: f.outside.id, userSub: "me", email: "old@example.test", role: "member", status: "active",
      });
      return "new@example.test";
    });
    expect((await f.post({}, "email")).status).toBe(503);
    for (const org of [f.a, f.b, f.outside]) {
      expect((await f.store.getMembership(org.id, "me"))?.email).toBe("old@example.test");
    }
    const res = await f.app.request("/v1/orgs", { headers: { authorization: "Bearer web" } });
    expect(res.status).toBe(200);
    for (const org of [f.a, f.b, f.outside]) {
      expect((await f.store.getMembership(org.id, "me"))?.email).toBe("new@example.test");
    }
  });

  it.each(["delete", "email"])("only allows signed-in web requests for %s", async (path) => {
    const f = await setup();
    expect((await f.app.request("/v1/account/" + path, { method: "POST" })).status).toBe(401);
    expect((await f.post({ action: "send_code" }, path, "agent")).status).toBe(401);
    expect(f.resolveVerifiedEmail).not.toHaveBeenCalled();
  });
});

describe("Delete own account", () => {
  it("commits both removals, Activity and personal cleanup before global sign-out and deletion", async () => {
    const f = await setup();
    for (const sub of ["me", "other"]) {
      await f.store.replaceMfaRecoveryCodes(sub, ["recovery"]);
      await f.store.addTrustedDevice(sub, "device", 60_000, 10);
      await f.store.addMfaUndoLink(sub, "link", 60_000);
    }
    const proof = await f.proof();
    let atSignOut;
    f.accountRemoval.signOutEverywhere.mockImplementationOnce(async () => {
      atSignOut = {
        pending: await f.store.pendingAccountDeletions(),
        orgs: await f.store.listUserOrgs("me"),
        codes: await f.store.countMfaRecoveryCodes("me"),
      };
    });
    const response = await f.post({ ...proof, userSub: "other" });
    expect(atSignOut).toEqual({ pending: ["me"], orgs: [], codes: 0 });
    expect(response.status).toBe(200);
    expect(f.accountRemoval.signOutEverywhere).toHaveBeenCalledWith("me");
    expect(f.accountRemoval.signOutEverywhere).toHaveBeenCalledBefore(f.accountRemoval.deleteUser);
    expect(f.accountRemoval.deleteUser).toHaveBeenCalledWith("me");
    for (const org of [f.a, f.b]) {
      expect(await f.events(org.id)).toEqual([expect.objectContaining({
        targetId: "me", metadata: expect.objectContaining({ actorSub: "me", accountDeleted: true }),
      })]);
      expect(JSON.stringify((await f.events(org.id))[0]!.metadata)).not.toContain(proof.code);
    }
    expect(await f.events(f.outside.id)).toHaveLength(0);
    expect(await f.store.listUserOrgs("other")).toHaveLength(3);
    expect(await f.store.countMfaRecoveryCodes("other")).toBe(1);
    expect(await f.store.hasTrustedDevice("other", "device")).toBe(true);
    expect(await f.store.claimMfaUndoLink("other", "link")).toBe(true);
    expect(await f.store.hasTrustedDevice("me", "device")).toBe(false);
    expect(await f.store.claimMfaUndoLink("me", "link")).toBe(false);
    expect(await f.store.pendingAccountDeletions()).toEqual([]);
    expect((await f.post(proof)).status).toBe(403);
    expect((await f.post({}, "email")).status).toBe(401);
    await expect(f.store.issueMfaInboxCode("me", "again")).rejects.toThrow(AccountDeletedError);
    await expect(f.store.createOrg("me", "x@example.test", { name: "More", slug: "more" })).rejects.toThrow(AccountDeletedError);
  });

  it("refuses a sole active Owner anywhere, spends the code and allows departure after closure", async () => {
    const f = await setup();
    const third = await f.store.createOrg("me", "old@example.test", { name: "More", slug: "more" });
    await f.store.addMembershipForTest({ orgId: third.id, userSub: "gone", email: "gone@example.test", role: "owner", status: "removed" });
    const proof = await f.proof();
    const res = await f.post(proof);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "sole_owner" });
    expect(await f.store.listUserOrgs("me")).toHaveLength(3);
    expect(await f.events(f.a.id)).toHaveLength(0);
    expect(await f.store.pendingAccountDeletions()).toEqual([]);
    expect(f.accountRemoval.signOutEverywhere).not.toHaveBeenCalled();
    await f.store.closeOrg(third.id, "me", "more");
    expect((await f.post(proof)).status).toBe(403);
    expect((await f.post(await f.proof())).status).toBe(200);
    expect(await f.store.listClosedOrgs("me")).toHaveLength(0);
  });

  it("requires typed confirmation and a fresh code tied to the current verified email and action", async () => {
    const f = await setup();
    const proof = await f.proof();
    expect((await f.post({ ...proof, confirmation: "no" })).status).toBe(400);
    expect((await f.post({ ...proof, code: proof.code === "111111" ? "222222" : "111111" })).status).toBe(403);
    f.resolveVerifiedEmail.mockResolvedValueOnce("another@example.test");
    expect((await f.post(proof)).status).toBe(403);
    await f.store.issueMfaInboxCode("me", hashActCode("me", proof.code));
    expect((await f.post(proof)).status).toBe(403);
    vi.useFakeTimers();
    const expired = await f.proof();
    vi.advanceTimersByTime(600_001);
    expect((await f.post(expired)).status).toBe(403);
    expect(f.accountRemoval.signOutEverywhere).not.toHaveBeenCalled();
  });

  it("handles unverified email, mail failure and the shared inbox limit", async () => {
    const f = await setup();
    f.resolveVerifiedEmail.mockResolvedValueOnce(null);
    expect((await f.post({ action: "send_code" })).status).toBe(403);
    expect(f.sendMfaMail).not.toHaveBeenCalled();
    f.sendMfaMail.mockResolvedValueOnce(false);
    expect((await f.post({ action: "send_code" })).status).toBe(502);
    for (let i = 0; i < 4; i++) await f.proof();
    expect((await f.post({ action: "send_code" })).status).toBe(429);
  });

  it("keeps Cognito intact when the transaction fails and never logs provider details", async () => {
    const f = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const proof = await f.proof();
    vi.spyOn(f.store, "beginAccountDeletion").mockRejectedValueOnce(new Error(proof.code));
    expect((await f.post(proof)).status).toBe(502);
    expect(log.mock.calls).toEqual([["account_removal_failed"]]);
    expect(f.accountRemoval.signOutEverywhere).not.toHaveBeenCalled();
    expect((await f.post(proof)).status).toBe(403);
  });

  it.each(["signOutEverywhere", "deleteUser"] as const)("retries %s without repeating removals", async (step) => {
    const f = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    f.accountRemoval[step].mockRejectedValueOnce(new Error("private detail"));
    const res = await f.post(await f.proof());
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, removalPending: true });
    expect(log.mock.calls).toEqual([["account_removal_pending"]]);
    if (step === "signOutEverywhere") expect(f.accountRemoval.deleteUser).not.toHaveBeenCalled();
    expect(await f.store.pendingAccountDeletions()).toEqual(["me"]);
    f.accountRemoval.deleteUser.mockRejectedValueOnce(Object.assign(new Error("private detail"), { name: "TooManyRequestsException" }));
    await expect(retryAccountRemovals(f.store, f.accountRemoval)).rejects.toThrow(
      /^account_removal_pending 1 \(TooManyRequestsException\) account_removals_finished 0$/,
    );
    f.accountRemoval.deleteUser.mockRejectedValueOnce(Object.assign(new Error(), { name: "UserNotFoundException" }));
    expect(await retryAccountRemovals(f.store, f.accountRemoval)).toBe(1);
    expect(await f.store.pendingAccountDeletions()).toEqual([]);
    expect(await f.events(f.a.id)).toHaveLength(1);
  });
});
