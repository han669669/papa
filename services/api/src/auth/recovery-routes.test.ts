import {
  AdminResetUserPasswordCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { afterEach, expect, it, vi } from "vitest";
import { createApiApp } from "../app.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore } from "../store/repository.js";
import { createCognitoMfaRecovery } from "./cognito-recovery.js";
import { hashRecoveryCode, newUndoToken, readUndoToken } from "./mfa.js";
import { createMfaRecoveryApp } from "./recovery-routes.js";

afterEach(() => vi.restoreAllMocks());

function setup() {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const directory = {
    findUserSub: async () => "owner",
    findEmail: async () => "owner@example.test",
  };
  const mfaRecovery = {
    ...directory,
    signOutEverywhere: vi.fn(async () => undefined),
    switchOff: vi.fn(async () => undefined),
    lockOutStrangers: vi.fn(async () => true),
  };
  const sendMfaMail = vi.fn(async () => true);
  const common = {
    store, webClientId: "web", sendMfaMail,
    verifyToken: async (clientId: string) => ({ sub: "owner", clientId }),
    hasMfa: async (sub: string) => sub === "admin",
  };
  const api = createApiApp({ ...common, stage: "test", region: "ap-southeast-2", mfaDirectory: directory });
  const recovery = createMfaRecoveryApp({ ...common, billingLock: true, mfaRecovery });
  return { api, recovery, store, mfaRecovery, sendMfaMail };
}

it("serves only three POSTs on recovery and leaves issuing codes and undo links on the API", async () => {
  const { api, recovery } = setup();
  const paths = ["/v1/mfa/recover", "/v1/mfa/undo", "/v1/orgs/:orgId/members/:userSub/reset-mfa"];
  const endpoints = recovery.routes.filter((route) => route.method !== "ALL");
  expect(endpoints.map((route) => route.method + " " + route.path).sort()).toEqual(paths.map((path) => "POST " + path));
  for (const path of paths) {
    expect((await api.request(path, { method: "POST" })).status).toBe(404);
  }
  for (const path of ["/v1/mfa/recovery-codes", "/v1/mfa/undo-link"]) {
    expect((await recovery.request(path, { method: "POST" })).status).toBe(404);
    expect(api.routes.some((r) => r.path === path && r.method === "POST")).toBe(true);
  }
});

it("redeems each proof once and requests a password reset only for undo", async () => {
  const { recovery, store, mfaRecovery } = setup();
  const code = "AAAA-AAAA-AAAA-AAAA";
  await store.replaceMfaRecoveryCodes("owner", [hashRecoveryCode("owner", code)]);
  const redeem = () => recovery.request("/v1/mfa/recover", {
    method: "POST", body: JSON.stringify({ email: "owner@example.test", code }),
  });
  expect((await redeem()).status).toBe(200);
  expect((await redeem()).status).toBe(400);
  expect(mfaRecovery.lockOutStrangers).not.toHaveBeenCalled();
  const token = newUndoToken("owner");
  await store.addMfaUndoLink("owner", readUndoToken(token)!.tokenHash, 60_000);
  const undo = () => recovery.request("/v1/mfa/undo", { method: "POST", body: JSON.stringify({ token }) });
  expect((await undo()).status).toBe(200);
  expect((await undo()).status).toBe(400);
  expect(mfaRecovery.lockOutStrangers).toHaveBeenCalledExactlyOnceWith("owner");
  expect(mfaRecovery.switchOff).toHaveBeenCalledTimes(2);
});

it("keeps MFA and recovery codes after a refused password reset and allows the same link to retry", async () => {
  const { recovery, store, mfaRecovery } = setup();
  const token = newUndoToken("owner");
  await store.addMfaUndoLink("owner", readUndoToken(token)!.tokenHash, 60_000);
  await store.replaceMfaRecoveryCodes("owner", ["keep"]);
  await store.addTrustedDevice("owner", "device", 60_000, 10);
  const undo = () => recovery.request("/v1/mfa/undo", { method: "POST", body: JSON.stringify({ token }) });
  mfaRecovery.lockOutStrangers.mockResolvedValueOnce(false);
  const refused = await undo();
  expect(refused.status).toBe(502);
  expect(await refused.json()).toEqual({ error: "password_reset_refused" });
  expect(mfaRecovery.switchOff).not.toHaveBeenCalled();
  expect(await store.countMfaRecoveryCodes("owner")).toBe(1);
  expect(await store.hasTrustedDevice("owner", "device")).toBe(false);
  expect((await undo()).status).toBe(200);
  expect(mfaRecovery.switchOff).toHaveBeenCalledExactlyOnceWith("owner");
  expect((await undo()).status).toBe(400);
});

it("reports a Cognito reset refusal after global sign-out", async () => {
  const recovery = createCognitoMfaRecovery({ region: "ap-southeast-2", userPoolId: "test" });
  const error = Object.assign(new Error("refused"), { name: "InvalidParameterException" });
  vi.spyOn(console, "error").mockImplementation(() => {});
  const send = vi.spyOn(CognitoIdentityProviderClient.prototype, "send")
    .mockRejectedValueOnce(error)
    .mockImplementation(async () => ({}));
  await expect(recovery.lockOutStrangers("owner")).resolves.toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenNthCalledWith(1, expect.any(AdminResetUserPasswordCommand));
  expect(send).toHaveBeenNthCalledWith(2, expect.any(AdminUserGlobalSignOutCommand));
});

it("propagates other Cognito reset errors before global sign-out", async () => {
  const recovery = createCognitoMfaRecovery({ region: "ap-southeast-2", userPoolId: "test" });
  const error = new Error("unavailable");
  const send = vi.spyOn(CognitoIdentityProviderClient.prototype, "send").mockRejectedValue(error);
  await expect(recovery.lockOutStrangers("owner")).rejects.toBe(error);
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(AdminResetUserPasswordCommand));
});

it("checks the web client and the workspace plan before mailing an Owner, without Stripe", async () => {
  const { recovery, store, sendMfaMail } = setup();
  const org = await store.createOrg("owner", "owner@example.test", { name: "Tea", slug: "tea" });
  await store.addMembershipForTest({
    orgId: org.id, userSub: "admin", email: "admin@example.test", role: "admin", status: "active",
  });
  const ask = (client: string, id = org.id) => recovery.request(`/v1/orgs/${id}/members/admin/reset-mfa`, {
    method: "POST", headers: { authorization: `Bearer ${client}` }, body: JSON.stringify({ action: "send_code" }),
  });
  expect((await ask("connector")).status).toBe(401);
  expect((await ask("web")).status).toBe(402);
  expect((await ask("web", org.id.replace("-", "%2D"))).status).toBe(402);
  expect(sendMfaMail).not.toHaveBeenCalled();
  store.setHousePlanByHand(org.id, { plan: "team", brandLimit: null });
  expect((await ask("web")).status).toBe(200);
  expect(sendMfaMail).toHaveBeenCalledOnce();
});
