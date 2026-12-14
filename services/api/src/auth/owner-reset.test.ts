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
  const findEmail = vi.fn(async (sub: string): Promise<string | null> => `${sub}@example.test`);
  const app = createApp({
    stage: "test", region: "ap-southeast-2", store, webClientId: "web",
    verifyToken: async (token) => ({ sub: token, scope: "papa/org", clientId: "web" }),
    hasMfa: async (sub) => enabled.has(sub),
    mfaRecovery: {
      findEmail, findUserSub: async () => null,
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
  return { store, org, other, app, call, requestCode, events, enabled, signOutEverywhere, switchOff, lockOutStrangers, sendMfaMail, findEmail };
}

describe("Owner sign-in app reset", () => {
  it("requires a verified Owner inbox before issuing or sending a reset code", async () => {
    const f = await setup();
    const issue = vi.spyOn(f.store, "issueMfaInboxCode");
    f.findEmail.mockResolvedValueOnce(null);
    const result = await f.call("admin", { action: "send_code" });
    expect(result.status).toBe(403);
    expect(await result.json()).toEqual({ error: "email_unverified" });
    expect(f.findEmail).toHaveBeenCalledExactlyOnceWith("owner", { verifiedOnly: true });
    expect(issue).not.toHaveBeenCalled();
    expect(f.sendMfaMail).not.toHaveBeenCalled();
  });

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

  it.each(["owner", "admin"])("rechecks the role of %s and spends the proof on refusal", async (person) => {
    const f = await setup();
    const proof = await f.requestCode();
    const consume = f.store.useMfaInboxCode.bind(f.store);
    vi.spyOn(f.store, "useMfaInboxCode").mockImplementationOnce(async (sub, hash) => {
      if (person === "owner") await f.store.transferOwnership(f.org.id, "owner", "staff");
      else await f.store.setMemberRole(f.org.id, "second", person, "member");
      return consume(sub, hash);
    });
    expect((await f.call("admin", proof)).status).toBe(403);
    if (person === "owner") await f.store.transferOwnership(f.org.id, "staff", "owner");
    else await f.store.setMemberRole(f.org.id, "second", person, "admin");
    expect((await f.call("admin", proof)).status).toBe(403);
    await f.store.closeOrg(f.org.id, "owner", f.org.slug);
    expect((await f.call("second", { action: "send_code" })).status).toBe(403);
    expect(f.signOutEverywhere).not.toHaveBeenCalled();
    expect(await f.events()).toEqual([]);
  });

  it("serialises closure with the provider call and audit", async () => {
    const f = await setup();
    const order: string[] = [];
    let close: Promise<void> | undefined;
    await f.store.resetMemberMfa(f.org.id, "owner", "admin", async () => {
      close = f.store.closeOrg(f.org.id, "owner", f.org.slug, async () => {
        order.push("close");
        return {};
      }).then((result) => { expect(result.ok).toBe(true); });
      await Promise.resolve();
      order.push("reset");
    });
    await close;
    expect(order).toEqual(["reset", "close"]);
    expect(await f.events()).toHaveLength(1);
  });

  it("refuses unauthenticated requests and cannot proceed without the mail service", async () => {
    const f = await setup(false);
    const path = `/v1/orgs/${f.org.id}/members/admin/reset-mfa`;
    expect((await f.app.request(path, { method: "POST" })).status).toBe(401);
    expect((await f.call("admin", { action: "send_code" })).status).toBe(503);
    expect((await f.call("admin", { action: "reset", code: "123456" })).status).toBe(503);
    expect(f.signOutEverywhere).not.toHaveBeenCalled();
  });

  it.each([[599_999, 200], [600_000, 403]])("checks the reset proof at %i ms", async (age, status) => {
    const f = await setup();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const proof = await f.requestCode();
      clock.mockReturnValue(start + age);
      expect((await f.call("admin", proof)).status).toBe(status);
      expect(f.switchOff).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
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
      const proof = await f.requestCode();
      expect((await f.call("admin", proof)).status).toBe(502);
      expect((await f.call("admin", proof)).status).toBe(403);
      expect(f.switchOff).not.toHaveBeenCalled();
      expect(await f.store.countMfaRecoveryCodes("admin")).toBe(1);
      expect(await f.events()).toEqual([]);
      expect(f.sendMfaMail).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual([["owner_reset_failed"]]);
      expect((await f.call("admin", await f.requestCode())).status).toBe(200);
    } finally {
      log.mockRestore();
    }
  });

  it.each(["missing", "error"])("keeps the committed reset when the target address lookup returns %s", async (reason) => {
    const f = await setup();
    const proof = await f.requestCode();
    f.findEmail.mockImplementation(async (sub) => {
      if (sub === "owner") return "owner@example.test";
      if (reason === "error") throw new Error("private lookup detail");
      return null;
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await (await f.call("admin", proof)).json()).toEqual({ ok: true, emailSent: false });
      expect(f.sendMfaMail).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual([["owner_reset_notice_failed"]]);
      expect(await f.events()).toHaveLength(1);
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
      expect(log.mock.calls).toEqual([["owner_reset_code_failed"]]);
      log.mockClear();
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
