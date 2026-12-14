import { expect, it, vi } from "vitest";
import { createApiApp } from "../app.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore } from "../store/repository.js";
import { hashRecoveryCode, newUndoToken, readUndoToken } from "./mfa.js";
import { createMfaRecoveryApp } from "./recovery-routes.js";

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

it("checks the web client and the workspace plan before mailing an Owner, without Stripe", async () => {
  const { recovery, store, sendMfaMail } = setup();
  const org = await store.createOrg("owner", "owner@example.test", { name: "Tea", slug: "tea" });
  await store.addMembershipForTest({
    orgId: org.id, userSub: "admin", email: "admin@example.test", role: "admin", status: "active",
  });
  const ask = (client: string) => recovery.request(`/v1/orgs/${org.id}/members/admin/reset-mfa`, {
    method: "POST", headers: { authorization: `Bearer ${client}` }, body: JSON.stringify({ action: "send_code" }),
  });
  expect((await ask("connector")).status).toBe(401);
  expect((await ask("web")).status).toBe(402);
  expect(sendMfaMail).not.toHaveBeenCalled();
  store.setHousePlanByHand(org.id, { plan: "team", brandLimit: null });
  expect((await ask("web")).status).toBe(200);
  expect(sendMfaMail).toHaveBeenCalledOnce();
});
