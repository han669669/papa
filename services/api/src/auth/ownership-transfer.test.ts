import { createHash } from "node:crypto";
import { CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { renderMfaMail, type MfaMail } from "../providers/mail.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore } from "../store/repository.js";
import { createCognitoMfaRecovery, hashOwnerResetCode, hashTransferCode } from "./mfa.js";

async function setup() {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("old", "old@example.test", { name: "Tea <b>Club</b>", slug: "tea" });
  const other = await store.createOrg("old", "old@example.test", { name: "Coffee", slug: "coffee" });
  for (const [userSub, role] of [
    ["admin", "admin"], ["staff", "member"], ["second", "owner"], ["client", "client_reviewer"], ["gone", "admin"],
  ] as const) {
    await store.addMembershipForTest({ orgId: org.id, userSub, role, status: userSub === "gone" ? "removed" : "active", email: `${userSub}@example.test` });
  }
  for (const userSub of ["admin", "outside"]) {
    await store.addMembershipForTest({ orgId: other.id, userSub, role: "member", status: "active", email: `${userSub}@example.test` });
  }
  const sendMfaMail = vi.fn(async (_mail: MfaMail) => true);
  const findEmail = vi.fn(async (sub: string): Promise<string | null> => `${sub}@example.test`);
  const hasMfa = vi.fn(async () => false);
  const app = createApp({
    stage: "test", region: "ap-southeast-2", store, webClientId: "web",
    verifyToken: async (token) => ({ sub: token, clientId: "web" }),
    hasMfa, sendMfaMail,
    mfaRecovery: {
      findEmail, findUserSub: async () => null, signOutEverywhere: vi.fn(), switchOff: vi.fn(), lockOutStrangers: vi.fn(),
    },
  });
  const call = (targetUserSub: string, body: object, caller = "old", orgId = org.id) =>
    app.request(`/v1/orgs/${orgId}/transfer-ownership`, {
      method: "POST", headers: { authorization: `Bearer ${caller}`, "content-type": "application/json" },
      body: JSON.stringify({ targetUserSub, ...body }),
    });
  async function proof(target = "admin") {
    const res = await call(target, { action: "send_code" });
    expect(await res.json()).toEqual({ sent: true });
    const mail = sendMfaMail.mock.calls.at(-1)![0];
    if (mail.kind !== "transfer_code") throw new Error("Missing transfer code");
    expect(mail.to).toBe("old@example.test");
    expect(mail.code).toMatch(/^\d{6}$/);
    expect(renderMfaMail(mail).text).toContain(`${target}@example.test`);
    expect(renderMfaMail(mail).html).not.toContain("<b>");
    return { action: "transfer", confirmation: "TRANSFER", code: mail.code };
  }
  const events = async () => (await store.listAuditEvents(org.id)).filter((e) => e.action === "member.ownership_transferred");
  const role = async (sub: string) => (await store.getMembership(org.id, sub))?.role;
  return { store, org, other, call, proof, events, role, sendMfaMail, findEmail, hasMfa };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("Transfer ownership", () => {
  it("binds the approval to its purpose, both people and the workspace", () => {
    const hash = hashTransferCode("old", "tea", "new", "000123");
    expect(hash).toBe(createHash("sha256").update('["transfer-ownership","old","tea","new","000123"]').digest("hex"));
    expect(hash).not.toBe(hashOwnerResetCode("old", "tea", "new", "000123"));
    expect(hash).not.toBe(hashTransferCode("another", "tea", "new", "000123"));
  });

  it("requires a verified Cognito address for the code and notices", async () => {
    const send = vi.spyOn(CognitoIdentityProviderClient.prototype, "send");
    const recovery = createCognitoMfaRecovery({ region: "ap-southeast-2", userPoolId: "test" });
    for (const value of ["false", "true"]) {
      send.mockImplementationOnce(async () => ({
        UserAttributes: [{ Name: "email", Value: "old@example.test" }, { Name: "email_verified", Value: value }],
      }));
      expect(await recovery.findEmail("old", { verifiedOnly: true })).toBe(value === "true" ? "old@example.test" : null);
    }
  });

  it.each(["admin", "staff", "second"])("hands over to %s exactly once, with two notices after commit", async (target) => {
    const f = await setup();
    const from = await f.role(target);
    const body = await f.proof(target);
    const rolesAtNotice: string[] = [];
    f.sendMfaMail.mockImplementation(async () => {
      rolesAtNotice.push(`${await f.role("old")}/${await f.role(target)}`);
      return true;
    });
    const results = await Promise.all([f.call(target, body), f.call(target, body)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(await results.find((r) => r.ok)!.json()).toEqual({ ok: true, emailsSent: true });
    expect(rolesAtNotice).toEqual(["admin/owner", "admin/owner"]);
    expect(await f.events()).toEqual([expect.objectContaining({
      targetId: target, targetType: "member", metadata: { actorSub: "old", from }, outcome: "ok",
    })]);
    expect((await f.store.getMembership(f.other.id, "admin"))?.role).toBe("member");
    expect((await f.store.getMembership(f.other.id, "old"))?.role).toBe("owner");
    for (const sub of [target, "old"]) {
      expect(f.findEmail).toHaveBeenCalledWith(sub, { verifiedOnly: true });
      expect(f.sendMfaMail).toHaveBeenCalledWith({
        kind: "ownership_transferred", workspaceName: f.org.name, role: sub === "old" ? "admin" : "owner", to: `${sub}@example.test`,
      });
    }
    expect(await f.store.removeMember(f.org.id, "old", "old")).toMatchObject({ status: "removed" });
  });

  it.each([
    ["admin", "staff"], ["staff", "admin"], ["gone", "staff"], ["outside", "staff"],
    ["old", "old"], ["old", "client"], ["old", "gone"], ["old", "outside"],
  ])("refuses %s handing over to %s even with a matching proof", async (actor, target) => {
    const f = await setup();
    expect((await f.call(target, { action: "send_code" }, actor)).status).toBe(403);
    await f.store.issueMfaInboxCode(actor, hashTransferCode(actor, f.org.id, target, "000123"));
    expect((await f.call(target, { action: "transfer", confirmation: "TRANSFER", code: "000123" }, actor)).status).toBe(403);
    expect(f.sendMfaMail).not.toHaveBeenCalled();
    expect(await f.events()).toEqual([]);
  });

  it("requires the exact confirmation and a fresh transfer code for this colleague and workspace", async () => {
    const f = await setup();
    f.hasMfa.mockResolvedValue(true);
    expect((await f.call("admin", { action: "send_code" })).status).toBe(403);
    await f.store.replaceMfaRecoveryCodes("old", ["saved"]);
    await f.store.issueMfaInboxCode("old", hashOwnerResetCode("old", f.org.id, "admin", "123456"));
    expect((await f.call("admin", { action: "transfer", confirmation: "TRANSFER", code: "123456" })).status).toBe(403);
    const body = await f.proof();
    expect((await f.call("staff", body)).status).toBe(403);
    expect((await f.call("admin", body, "old", f.other.id)).status).toBe(403);
    expect((await f.call("admin", { ...body, confirmation: "transfer" })).status).toBe(400);
    expect((await f.call("admin", { ...body, code: body.code === "000000" ? "123456" : "000000" })).status).toBe(403);
    expect(await f.events()).toEqual([]);
    expect((await f.call("admin", body)).status).toBe(200);
  });

  it("limits sends, attempts and the lifetime of a code", async () => {
    const f = await setup();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const expired = await f.proof();
    clock.mockReturnValue(Date.now() + 600_000);
    expect((await f.call("admin", expired)).status).toBe(403);
    const proof = await f.proof();
    for (let i = 0; i < 5; i++) expect((await f.call("staff", proof)).status).toBe(403);
    expect((await f.call("admin", proof)).status).toBe(403);
    for (let i = 0; i < 3; i++) await f.proof();
    expect((await f.call("admin", { action: "send_code" })).status).toBe(429);
    expect(f.sendMfaMail).toHaveBeenCalledTimes(5);
  });

  it.each(["role", "removal", "closure"])("rechecks %s under lock and spends the code on refusal", async (change) => {
    const f = await setup();
    const body = await f.proof();
    const consume = f.store.useMfaInboxCode.bind(f.store);
    vi.spyOn(f.store, "useMfaInboxCode").mockImplementationOnce(async (sub, hash) => {
      if (change === "role") await f.store.transferOwnership(f.org.id, "old", "second");
      if (change === "removal") await f.store.removeMember(f.org.id, "second", "admin");
      if (change === "closure") await f.store.closeOrg(f.org.id, "second", f.org.slug);
      return consume(sub, hash);
    });
    expect((await f.call("admin", body)).status).toBe(403);
    expect(await consume("old", hashTransferCode("old", f.org.id, "admin", body.code))).toBe(false);
    expect((await f.events()).some((e) => e.targetId === "admin")).toBe(false);
    expect(f.sendMfaMail).toHaveBeenCalledTimes(1);
  });

  it("refuses role changes and removals once the workspace closes", async () => {
    const { store, org } = await setup();
    expect((await store.closeOrg(org.id, "old", org.slug)).ok).toBe(true);
    expect(await store.setMemberRole(org.id, "old", "admin", "member")).toBe("forbidden");
    expect(await store.removeMember(org.id, "old", "admin")).toBe("forbidden");
  });

  it("keeps Owner changes out of ordinary role edits", async () => {
    const f = await setup();
    expect(await f.store.setMemberRole(f.org.id, "old", "second", "admin")).toBe("forbidden");
    expect(await f.store.setMemberRole(f.org.id, "old", "old", "member")).toBe("forbidden");
    expect(await f.store.setMemberRole(f.org.id, "old", "staff", "owner")).toBe("forbidden");
    expect(await f.store.setMemberRole(f.org.id, "old", "staff", "admin")).toMatchObject({ role: "admin" });
  });

  it("refuses an unverified address or a failed code delivery", async () => {
    const f = await setup();
    f.findEmail.mockResolvedValueOnce(null);
    expect((await f.call("admin", { action: "send_code" })).status).toBe(403);
    expect(f.sendMfaMail).not.toHaveBeenCalled();
    f.sendMfaMail.mockResolvedValueOnce(false);
    expect((await f.call("admin", { action: "send_code" })).status).toBe(502);
    expect(await f.events()).toEqual([]);
  });

  it.each(["lookup", "delivery"])("keeps the handover and attempts the other notice after a failed %s", async (failure) => {
    const f = await setup();
    const body = await f.proof();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    if (failure === "lookup") f.findEmail.mockRejectedValueOnce(new Error("private"));
    else f.sendMfaMail.mockRejectedValueOnce(new Error("private"));
    expect(await (await f.call("admin", body)).json()).toEqual({ ok: true, emailsSent: false });
    expect(await f.role("old")).toBe("admin");
    expect(await f.role("admin")).toBe("owner");
    expect(f.sendMfaMail).toHaveBeenCalledWith(expect.objectContaining({ to: "old@example.test", kind: "ownership_transferred" }));
    expect(log.mock.calls).toEqual([["ownership_transfer_notice_failed"]]);
  });
});
