import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { renderMfaMail, type MfaMail } from "../providers/mail.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore } from "../store/repository.js";
import { hashActCode, hashInboxCode } from "./mfa.js";

async function setup(mailConfigured = true) {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Tea <b>Club</b>", slug: "tea" });
  const other = await store.createOrg("owner", "owner@example.test", { name: "Coffee", slug: "coffee" });
  for (const [userSub, role] of [
    ["second", "owner"], ["admin", "admin"], ["staff", "member"], ["client", "client_reviewer"],
    ["former", "owner"], ["inactive", "admin"],
  ] as const) {
    const status = ["former", "inactive"].includes(userSub) ? "removed" : "active";
    await store.addMembershipForTest({ orgId: org.id, userSub, role, status, email: `${userSub}@example.test` });
  }
  for (const userSub of ["admin", "outside"]) {
    await store.addMembershipForTest({ orgId: other.id, userSub, role: "admin", status: "active", email: `${userSub}@example.test` });
  }
  const enabled = new Set(["admin", "second"]);
  const signOutEverywhere = vi.fn(async (_sub: string) => undefined);
  const switchOff = vi.fn(async (sub: string) => { enabled.delete(sub); });
  const lockOutStrangers = vi.fn(async () => true);
  const sendMfaMail = vi.fn(async (_mail: MfaMail) => true);
  const app = createApp({
    stage: "test", region: "ap-southeast-2", store, webClientId: "web",
    verifyToken: async (token) => ({ sub: token, scope: "papa/org", clientId: "web" }),
    hasMfa: async (sub) => enabled.has(sub),
    mfaRecovery: {
      findEmail: async (sub) => `${sub}@example.test`, findUserSub: async () => null,
      signOutEverywhere, switchOff, lockOutStrangers,
    },
    sendMfaMail: mailConfigured ? sendMfaMail : undefined,
  });
  const call = (target: string, body: unknown, actor = "owner", orgId = org.id) =>
    app.request(`/v1/orgs/${orgId}/members/${target}/reset-mfa`, {
      method: "POST",
      headers: { authorization: `Bearer ${actor}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  async function requestCode(target = "admin") {
    const res = await call(target, { action: "send_code" });
    expect(await res.json()).toEqual({ sent: true });
    const mail = sendMfaMail.mock.calls.at(-1)![0];
    if (mail.kind !== "owner_reset_code") throw new Error("Missing reset confirmation");
    expect(mail.to).toBe("owner@example.test");
    expect(renderMfaMail(mail).text).toContain(`${target}@example.test`);
    return { action: "reset", code: mail.code };
  }
  const events = async () => (await store.listAuditEvents(org.id)).filter((e) => e.action === "mfa.owner_reset");
  return { store, org, other, app, call, requestCode, events, enabled, signOutEverywhere, switchOff, lockOutStrangers, sendMfaMail };
}

describe("Owner sign-in app reset", () => {
  it.each(["second", "admin"])("signs out %s, clears only their recovery state, records both people and sends a notice", async (target) => {
    const f = await setup();
    await f.store.replaceMfaRecoveryCodes(target, ["old"]);
    await f.store.replaceMfaRecoveryCodes("owner", ["keep"]);
    await f.store.addTrustedDevice(target, "device", 60_000, 10);
    await f.store.addMfaUndoLink(target, "link", 60_000);
    await f.store.issueMfaInboxCode(target, "inbox");
    const proof = await f.requestCode(target);
    const res = await f.call(target, proof);
    expect(await res.json()).toEqual({ ok: true, emailSent: true });
    expect(f.signOutEverywhere).toHaveBeenCalledWith(target);
    expect(f.signOutEverywhere).toHaveBeenCalledBefore(f.switchOff);
    expect(f.switchOff).toHaveBeenCalledWith(target);
    expect(f.lockOutStrangers).not.toHaveBeenCalled();
    expect(await f.store.countMfaRecoveryCodes(target)).toBe(0);
    expect(await f.store.countMfaRecoveryCodes("owner")).toBe(1);
    expect(await f.store.hasTrustedDevice(target, "device")).toBe(false);
    expect(await f.store.claimMfaUndoLink(target, "link")).toBe(false);
    expect(await f.store.useMfaInboxCode(target, "inbox")).toBe(false);
    const audit = await f.app.request(`/v1/orgs/${f.org.id}/audit`, { headers: { authorization: "Bearer owner" } });
    const { events } = await audit.json() as { events: Array<{ action: string }> };
    const resets = events.filter((e) => e.action === "mfa.owner_reset");
    expect(resets).toEqual([expect.objectContaining({ targetType: "member", targetId: target, outcome: "ok", metadata: { actorSub: "owner" } })]);
    expect((await f.store.listAuditEvents(f.other.id)).some((e) => e.action === "mfa.owner_reset")).toBe(false);
    const notice = f.sendMfaMail.mock.calls[1]![0];
    expect(notice).toEqual({ kind: "owner_reset", to: `${target}@example.test`, ownerEmail: "owner@example.test", workspaceName: f.org.name });
    expect(renderMfaMail(notice).html).toContain("Tea &lt;b&gt;Club&lt;/b&gt;");
    expect(renderMfaMail(notice).text).toContain("owner@example.test");
    expect((await f.call(target, proof)).status).toBe(403);
    expect(f.switchOff).toHaveBeenCalledTimes(1);
    expect(f.sendMfaMail).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["owner", "owner"], ["admin", "second"], ["staff", "admin"], ["former", "admin"], ["outside", "admin"],
    ["owner", "outside"], ["owner", "inactive"], ["owner", "staff"], ["owner", "client"], ["owner", "missing"],
  ])("refuses %s acting on %s before any mail or change", async (actor, target) => {
    const f = await setup();
    for (const body of [{ action: "send_code" }, { action: "reset", code: "123456" }]) {
      expect((await f.call(target, body, actor)).status).toBe(403);
    }
    expect(f.sendMfaMail).not.toHaveBeenCalled();
    expect(f.signOutEverywhere).not.toHaveBeenCalled();
    expect(f.switchOff).not.toHaveBeenCalled();
    expect(await f.events()).toEqual([]);
  });

  it("requires a fresh code for this target, workspace and purpose even with an authenticator", async () => {
    const f = await setup();
    f.enabled.add("owner");
    await f.store.replaceMfaRecoveryCodes("owner", ["keep"]);
    const body = { action: "reset", code: "123456" };
    expect((await f.call("admin", { action: "reset" })).status).toBe(403);
    for (const hash of [hashActCode, hashInboxCode]) {
      await f.store.issueMfaInboxCode("owner", hash("owner", body.code));
      expect((await f.call("admin", body)).status).toBe(403);
    }
    const proof = await f.requestCode();
    expect((await f.call("second", proof)).status).toBe(403);
    expect((await f.call("admin", proof, "owner", f.other.id)).status).toBe(403);
    expect(f.signOutEverywhere).not.toHaveBeenCalled();
    const results = await Promise.all([f.call("admin", proof), f.call("admin", proof)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(f.switchOff).toHaveBeenCalledTimes(1);
  });

  it("rechecks membership during the change and refuses a closed workspace", async () => {
    const f = await setup();
    const proof = await f.requestCode();
    const consume = f.store.useMfaInboxCode.bind(f.store);
    vi.spyOn(f.store, "useMfaInboxCode").mockImplementationOnce(async (sub, hash) => {
      await f.store.setMemberRole(f.org.id, "owner", "admin", "member");
      return consume(sub, hash);
    });
    expect((await f.call("admin", proof)).status).toBe(403);
    await f.store.closeOrg(f.org.id, "owner", f.org.slug);
    expect((await f.call("second", { action: "send_code" })).status).toBe(403);
    expect(f.signOutEverywhere).not.toHaveBeenCalled();
    expect(await f.events()).toEqual([]);
  });

  it("refuses unauthenticated requests and cannot proceed without the mail service", async () => {
    const f = await setup(false);
    const path = `/v1/orgs/${f.org.id}/members/admin/reset-mfa`;
    expect((await f.app.request(path, { method: "POST" })).status).toBe(401);
    expect((await f.call("admin", { action: "send_code" })).status).toBe(503);
    expect((await f.call("admin", { action: "reset", code: "123456" })).status).toBe(503);
    expect(f.signOutEverywhere).not.toHaveBeenCalled();
  });

  it("expires the reset proof after ten minutes", async () => {
    const f = await setup();
    const proof = await f.requestCode();
    const later = Date.now() + 10 * 60 * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      expect((await f.call("admin", proof)).status).toBe(403);
      expect(f.switchOff).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves sessions alone if the target has already switched off the app", async () => {
    const f = await setup();
    const proof = await f.requestCode();
    f.enabled.delete("admin");
    expect((await f.call("admin", proof)).status).toBe(409);
    expect(f.signOutEverywhere).not.toHaveBeenCalled();
    expect(await f.events()).toEqual([]);
  });

  it("keeps the app and codes on a failed sign-out, with no success notice", async () => {
    const f = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await f.store.replaceMfaRecoveryCodes("admin", ["keep"]);
      f.signOutEverywhere.mockRejectedValueOnce(new Error("provider detail"));
      expect((await f.call("admin", await f.requestCode())).status).toBe(502);
      expect(f.switchOff).not.toHaveBeenCalled();
      expect(await f.store.countMfaRecoveryCodes("admin")).toBe(1);
      expect(await f.events()).toEqual([]);
      expect(f.sendMfaMail).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual([["owner_reset_failed"]]);
    } finally {
      log.mockRestore();
    }
  });

  it("reports a failed notification after commit without exposing mail details", async () => {
    const f = await setup();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      f.sendMfaMail.mockResolvedValueOnce(false);
      expect((await f.call("admin", { action: "send_code" })).status).toBe(502);
      expect(f.signOutEverywhere).not.toHaveBeenCalled();
      const proof = await f.requestCode();
      f.sendMfaMail.mockRejectedValueOnce(new Error("private provider detail " + proof.code));
      expect(await (await f.call("admin", proof)).json()).toEqual({ ok: true, emailSent: false });
      expect(log.mock.calls).toEqual([["owner_reset_notice_failed"]]);
      expect(await f.events()).toHaveLength(1);
    } finally {
      log.mockRestore();
    }
  });
});
