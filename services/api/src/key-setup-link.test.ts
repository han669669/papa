import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createApp } from "./app.js";
import { handleMcpMessage } from "./mcp/server.js";
import {
  KEY_SETUP_LINK_TTL_MS,
  KEY_SETUP_TOKEN_RE,
  MemoryPapaStore,
} from "./store/repository.js";
import { hashDeviceToken, newDeviceToken } from "./auth/mfa.js";
import { WORKSPACE_SCOPE } from "./auth/http.js";
import { withStore } from "./db/test-store.js";
import { createTestEnvelopeVault } from "./security/kms-vault.js";

const WEB_APP_URL = "https://app.example.test";
const CLIENT_URL = "https://claude.ai/oauth/client-metadata.json";

function makeVerifier(users: Record<string, { sub: string; email: string; clientId?: string }>) {
  return async (token: string) => {
    const u = users[token];
    if (!u) return null;
    return {
      sub: u.sub,
      email: u.email,
      scope: WORKSPACE_SCOPE,
      clientId: u.clientId ?? "web-client",
    };
  };
}

async function addMember(
  store: MemoryPapaStore,
  orgId: string,
  actorSub: string,
  userSub: string,
  email: string,
  role: "admin" | "member" | "client_reviewer",
) {
  const created = await store.createInvite(orgId, actorSub, { email, role });
  if (typeof created === "string") throw new Error(`invite failed: ${created}`);
  const accepted = await store.acceptInvite(created.rawToken, userSub, email);
  if (typeof accepted === "string") throw new Error(`accept failed: ${accepted}`);
}

async function seedWorkspace(store: MemoryPapaStore) {
  const orgA = await store.createOrg("owner-a", "owner@a.test", { name: "Brand A", slug: "brand-a" });
  const orgB = await store.createOrg("owner-b", "owner@b.test", { name: "Brand B", slug: "brand-b" });
  store.setHousePlanByHand(orgA.id, { plan: "team", brandLimit: null });
  store.setHousePlanByHand(orgB.id, { plan: "team", brandLimit: null });

  await addMember(store, orgA.id, "owner-a", "admin-a", "admin@a.test", "admin");
  await addMember(store, orgA.id, "owner-a", "member-a", "member@a.test", "member");
  await addMember(store, orgA.id, "owner-a", "reviewer-a", "reviewer@a.test", "client_reviewer");

  await store.createAgentGrant(orgA.id, "owner-a", { clientIdUrl: CLIENT_URL, scopeMode: "owner_equivalent" });
  await store.createAgentGrant(orgB.id, "owner-b", { clientIdUrl: CLIENT_URL, scopeMode: "owner_equivalent" });
  return { orgA, orgB };
}

async function callMcp(
  app: ReturnType<typeof createApp>,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

describe("key_setup_link MCP tool and REST flow", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("advertises key_setup_link in tools/list and documents it in initialize instructions without accepting keys", async () => {
    const listed = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = (listed.body as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } }).result.tools;
    const tool = tools.find((t) => t.name === "key_setup_link");
    expect(tool).toBeDefined();
    expect(tool!.inputSchema.properties).toHaveProperty("provider");
    expect(tool!.inputSchema.properties).toHaveProperty("orgId");
    expect(tool!.inputSchema.properties).not.toHaveProperty("apiKey");
    expect(tool!.inputSchema.properties).not.toHaveProperty("key");

    const init = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "initialize" });
    const instructions = (init.body as { result: { instructions: string } }).result.instructions;
    expect(instructions).toContain("key_setup_link");
    expect(instructions.toLowerCase()).toContain("never ask the person to paste");
  });

  it("issues a 10-minute single-use link for Owner and Admin, logs Activity without token, and refuses Member, client_reviewer, and read_only grant", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const { orgA } = await seedWorkspace(store);

    const app = createApp({
      store,
      stage: "test",
      region: "ap-southeast-2",
      webAppUrl: WEB_APP_URL,
      verifyToken: makeVerifier({
        "mcp-owner": { sub: "owner-a", email: "owner@a.test", clientId: CLIENT_URL },
        "mcp-admin": { sub: "admin-a", email: "admin@a.test", clientId: CLIENT_URL },
        "mcp-member": { sub: "member-a", email: "member@a.test", clientId: CLIENT_URL },
        "mcp-reviewer": { sub: "reviewer-a", email: "reviewer@a.test", clientId: CLIENT_URL },
      }),
    });

    // Owner succeeds
    const ownerRes = await callMcp(app, "mcp-owner", "tools/call", {
      name: "key_setup_link",
      arguments: { provider: "fal" },
    });
    expect(ownerRes.status).toBe(200);
    const ownerResult = ownerRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(ownerResult.isError).toBeUndefined();
    const payload = JSON.parse(ownerResult.content[0]!.text) as Record<string, unknown>;
    expect(payload.provider).toBe("fal");
    expect(payload.singleUse).toBe(true);
    expect(payload.token).toBeUndefined();
    expect(payload.apiKey).toBeUndefined();
    expect(typeof payload.url).toBe("string");
    const urlStr = payload.url as string;
    expect(urlStr.startsWith(`${WEB_APP_URL}/key-setup/papa_ks_`)).toBe(true);
    const rawToken = urlStr.slice(`${WEB_APP_URL}/key-setup/`.length);
    expect(KEY_SETUP_TOKEN_RE.test(rawToken)).toBe(true);
    const ttlMs = Date.parse(payload.expiresAt as string) - Date.now();
    expect(ttlMs).toBeGreaterThan(KEY_SETUP_LINK_TTL_MS - 15_000);
    expect(ttlMs).toBeLessThanOrEqual(KEY_SETUP_LINK_TTL_MS + 5_000);

    // Activity entry logged without raw token
    const audits = await store.listAuditEvents(orgA.id);
    const issued = audits.find((a) => a.action === "key.setup_link_issued");
    expect(issued).toBeDefined();
    expect(issued!.metadata).toMatchObject({ actorSub: "owner-a", provider: "fal", aiAppName: "claude.ai" });
    expect(JSON.stringify(audits)).not.toContain(rawToken);

    // Admin succeeds
    const adminRes = await callMcp(app, "mcp-admin", "tools/call", {
      name: "key_setup_link",
      arguments: { provider: "parallel" },
    });
    const adminResult = adminRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(adminResult.isError).toBeUndefined();
    expect(JSON.parse(adminResult.content[0]!.text).provider).toBe("parallel");

    // Member refused with forbidden
    const memberRes = await callMcp(app, "mcp-member", "tools/call", {
      name: "key_setup_link",
      arguments: { provider: "fal" },
    });
    const memberResult = memberRes.json.result as { isError?: boolean; structuredContent?: { error: string } };
    expect(memberResult.isError).toBe(true);
    expect(memberResult.structuredContent?.error).toBe("forbidden");

    // client_reviewer refused with forbidden
    const reviewerRes = await callMcp(app, "mcp-reviewer", "tools/call", {
      name: "key_setup_link",
      arguments: { provider: "fal" },
    });
    const reviewerResult = reviewerRes.json.result as { isError?: boolean; structuredContent?: { error: string } };
    expect(reviewerResult.isError).toBe(true);
    expect(reviewerResult.structuredContent?.error).toBe("forbidden");

    // Extra argument (e.g. accidental apiKey in MCP call) rejected without echoing secret
    const leakedSecret = "fal_live_super_secret_key_9999";
    const badArgsRes = await callMcp(app, "mcp-owner", "tools/call", {
      name: "key_setup_link",
      arguments: { provider: "fal", apiKey: leakedSecret },
    });
    const badArgsResult = badArgsRes.json.result as { isError?: boolean; structuredContent?: { error: string } };
    expect(badArgsResult.isError).toBe(true);
    expect(badArgsResult.structuredContent?.error).toBe("invalid_arguments");
    expect(JSON.stringify(badArgsRes.json)).not.toContain(leakedSecret);

    // read_only grant refused with forbidden even for Owner
    const roRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "key_setup_link", arguments: { provider: "fal" } } },
      {
        orgId: orgA.id,
        actorSub: "owner-a",
        actorRole: "owner",
        grantId: "g-ro",
        scopeMode: "read_only",
        store,
        webAppUrl: WEB_APP_URL,
      },
    );
    const roResult = (roRes.body as { result: { isError?: boolean; structuredContent?: { error: string } } }).result;
    expect(roResult.isError).toBe(true);
    expect(roResult.structuredContent?.error).toBe("forbidden");
  });

  it("rate-limits key_setup_link per workspace to prevent spam", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const { orgA } = await seedWorkspace(store);
    const ctx = {
      orgId: orgA.id,
      actorSub: "owner-a",
      actorRole: "owner" as const,
      grantId: "g-1",
      scopeMode: "owner_equivalent",
      store,
      webAppUrl: WEB_APP_URL,
    };
    for (let i = 0; i < 10; i++) {
      const r = await handleMcpMessage(
        { jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "key_setup_link", arguments: { provider: "fal" } } },
        ctx,
      );
      expect((r.body as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    }
    const eleventh = await handleMcpMessage(
      { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "key_setup_link", arguments: { provider: "fal" } } },
      ctx,
    );
    const eleventhRes = (eleventh.body as { result: { isError?: boolean; structuredContent?: { error: string } } }).result;
    expect(eleventhRes.isError).toBe(true);
    expect(eleventhRes.structuredContent?.error).toBe("refused");
  });

  it("enforces auth, Owner/Admin role, wrong-workspace refusal, second-step device check, single-use, and 10-minute expiry on REST endpoints", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T10:00:00Z"));

    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const { orgA } = await seedWorkspace(store);
    const deviceSecret = newDeviceToken();
    const deviceHash = hashDeviceToken("owner-a", deviceSecret)!;

    const app = createApp({
      store,
      stage: "test",
      region: "ap-southeast-2",
      webAppUrl: WEB_APP_URL,
      hasMfa: async () => false,
      verifyToken: makeVerifier({
        "web-owner-a": { sub: "owner-a", email: "owner@a.test" },
        "web-owner-b": { sub: "owner-b", email: "owner@b.test" },
        "web-member-a": { sub: "member-a", email: "member@a.test" },
        "web-reviewer-a": { sub: "reviewer-a", email: "reviewer@a.test" },
      }),
    });

    const created = await store.createKeySetupLink(orgA.id, "owner-a", "fal");
    expect(created).not.toBeNull();
    const token = created!.token;

    // Unauthenticated refused
    const unauth = await app.request("/v1/key-setup/resolve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(unauth.status).toBe(401);

    // Wrong-workspace Owner refused with 403
    const wrongOrg = await app.request("/v1/key-setup/resolve", {
      method: "POST",
      headers: { authorization: "Bearer web-owner-b", "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(wrongOrg.status).toBe(403);

    // Same-workspace Member and client_reviewer refused with 403
    const memberResolve = await app.request("/v1/key-setup/resolve", {
      method: "POST",
      headers: { authorization: "Bearer web-member-a", "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(memberResolve.status).toBe(403);
    const reviewerResolve = await app.request("/v1/key-setup/resolve", {
      method: "POST",
      headers: { authorization: "Bearer web-reviewer-a", "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(reviewerResolve.status).toBe(403);

    // Owner of orgA resolves cleanly
    const okResolve = await app.request("/v1/key-setup/resolve", {
      method: "POST",
      headers: { authorization: "Bearer web-owner-a", "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(okResolve.status).toBe(200);
    expect(okResolve.headers.get("cache-control")).toBe("no-store");
    const resolveBody = (await okResolve.json()) as Record<string, unknown>;
    expect(resolveBody.orgId).toBe(orgA.id);
    expect(resolveBody.provider).toBe("fal");
    expect(JSON.stringify(resolveBody)).not.toContain(token);

    // Provider mismatch refused without consuming link
    const mismatch = await app.request("/v1/key-setup/consume", {
      method: "POST",
      headers: { authorization: "Bearer web-owner-a", "content-type": "application/json" },
      body: JSON.stringify({ token, provider: "parallel", apiKey: "par_secret_key_12345678" }),
    });
    expect(mismatch.status).toBe(400);

    // Missing second-step inbox/device check returns 403 email_code_required and does NOT consume link
    const rawKey = "fal_live_very_secret_key_abcdef";
    const needCode = await app.request("/v1/key-setup/consume", {
      method: "POST",
      headers: { authorization: "Bearer web-owner-a", "content-type": "application/json" },
      body: JSON.stringify({ token, provider: "fal", apiKey: rawKey }),
    });
    expect(needCode.status).toBe(403);
    expect(((await needCode.json()) as { error?: string }).error).toBe("email_code_required");

    // Trust the device (simulating inbox code verification) and retry consume
    await store.addTrustedDevice("owner-a", deviceHash, 86_400_000, 10);
    const saved = await app.request("/v1/key-setup/consume", {
      method: "POST",
      headers: {
        authorization: "Bearer web-owner-a",
        "x-papa-device": deviceSecret,
        "content-type": "application/json",
      },
      body: JSON.stringify({ token, provider: "fal", apiKey: rawKey }),
    });
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as { credential: { provider: string; keyHint: string }; orgId: string };
    expect(savedBody.orgId).toBe(orgA.id);
    expect(savedBody.credential.provider).toBe("fal");
    expect(JSON.stringify(savedBody)).not.toContain(rawKey);
    expect(JSON.stringify(savedBody)).not.toContain(token);
    expect(await store.getDecryptedByokKey(orgA.id, "fal")).toBe(rawKey);

    // Second consume attempt refused with 410 (single-use)
    const replay = await app.request("/v1/key-setup/consume", {
      method: "POST",
      headers: {
        authorization: "Bearer web-owner-a",
        "x-papa-device": deviceSecret,
        "content-type": "application/json",
      },
      body: JSON.stringify({ token, provider: "fal", apiKey: "fal_live_second_key_99999" }),
    });
    expect(replay.status).toBe(410);
    expect(await store.getDecryptedByokKey(orgA.id, "fal")).toBe(rawKey);

    // Resolve after use returns 410 link_used
    const usedResolve = await app.request("/v1/key-setup/resolve", {
      method: "POST",
      headers: { authorization: "Bearer web-owner-a", "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(usedResolve.status).toBe(410);
    expect(((await usedResolve.json()) as { error?: string }).error).toBe("link_used");

    // 10-minute expiry enforced
    const link2 = await store.createKeySetupLink(orgA.id, "owner-a", "parallel");
    expect(link2).not.toBeNull();
    vi.advanceTimersByTime(KEY_SETUP_LINK_TTL_MS + 1_000);
    const expiredResolve = await app.request("/v1/key-setup/resolve", {
      method: "POST",
      headers: { authorization: "Bearer web-owner-a", "content-type": "application/json" },
      body: JSON.stringify({ token: link2!.token }),
    });
    expect(expiredResolve.status).toBe(410);
    expect(((await expiredResolve.json()) as { error?: string }).error).toBe("link_expired");

    const expiredConsume = await app.request("/v1/key-setup/consume", {
      method: "POST",
      headers: {
        authorization: "Bearer web-owner-a",
        "x-papa-device": deviceSecret,
        "content-type": "application/json",
      },
      body: JSON.stringify({ token: link2!.token, provider: "parallel", apiKey: "par_secret_key_98765432" }),
    });
    expect(expiredConsume.status).toBe(410);
    expect(await store.getDecryptedByokKey(orgA.id, "parallel")).toBeNull();
  });

  it("enforces RLS isolation, hashed-at-rest storage, and single-use conditional claim in Postgres (PGlite as papa_app)", async () => {
    await withStore(async (store, pg) => {
      // Idempotent migration retry check
      await pg.exec("RESET ROLE");
      const sql0044 = readFileSync(new URL("./db/migrations/0044_key_setup_links.sql", import.meta.url), "utf8");
      await pg.exec(sql0044);
      await pg.exec("SET ROLE papa_app");

      const orgA = await store.createOrg("owner-a", "owner@a.test", { name: "Pg Org A", slug: "pg-org-a" });
      const orgB = await store.createOrg("owner-b", "owner@b.test", { name: "Pg Org B", slug: "pg-org-b" });

      const created = await store.createKeySetupLink(orgA.id, "owner-a", "fal");
      expect(created).not.toBeNull();
      const rawToken = created!.token;

      // Without app.org_id or app.key_setup_token_hash, RLS hides all rows
      const rawRows = await pg.query<{ token_hash: string }>(
        "SELECT token_hash FROM key_setup_links WHERE id = $1",
        [created!.id],
      );
      expect(rawRows.rows).toHaveLength(0);

      // With orgB's app.org_id, RLS hides orgA's row; even with token hash set, orgB cannot mutate orgA's row
      await pg.exec("BEGIN");
      await pg.query("SELECT set_config('app.org_id', $1, true)", [orgB.id]);
      const crossOrgRead = await pg.query("SELECT id FROM key_setup_links");
      expect(crossOrgRead.rows).toHaveLength(0);
      const crossOrgUpdate = await pg.query("UPDATE key_setup_links SET used_at = now() WHERE id = $1 RETURNING id", [created!.id]);
      expect(crossOrgUpdate.rows).toHaveLength(0);
      await pg.exec("COMMIT");

      // resolveKeySetupLink works via app.key_setup_token_hash without setting app.org_id
      const resolved = await store.resolveKeySetupLink(rawToken);
      expect(resolved?.orgId).toBe(orgA.id);

      // Verify stored hash != rawToken under orgA context
      await pg.exec("BEGIN");
      await pg.query("SELECT set_config('app.org_id', $1, true)", [orgA.id]);
      const orgARow = await pg.query<{ token_hash: string }>("SELECT token_hash FROM key_setup_links WHERE id = $1", [created!.id]);
      expect(orgARow.rows).toHaveLength(1);
      expect(orgARow.rows[0]!.token_hash).not.toBe(rawToken);
      expect(orgARow.rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
      await pg.exec("COMMIT");

      // Atomic single-use: two concurrent consumes — exactly one wins
      const [first, second] = await Promise.all([
        store.storeByokKeyWithSetupLink(orgA.id, "owner-a", { provider: "fal", apiKey: "fal_pg_secret_key_one_111" }, rawToken),
        store.storeByokKeyWithSetupLink(orgA.id, "owner-a", { provider: "fal", apiKey: "fal_pg_secret_key_two_222" }, rawToken),
      ]);
      const winners = [first, second].filter(Boolean);
      expect(winners).toHaveLength(1);

      // Audit events contain no raw token and no raw API key
      const audits = await store.listAuditEvents(orgA.id);
      const serialized = JSON.stringify(audits);
      expect(serialized).toContain("key.setup_link_issued");
      expect(serialized).toContain("byok.store");
      expect(serialized).not.toContain(rawToken);
      expect(serialized).not.toContain("fal_pg_secret_key_one_111");
      expect(serialized).not.toContain("fal_pg_secret_key_two_222");

      // Expired link cannot be claimed in Postgres
      const link2 = await store.createKeySetupLink(orgA.id, "owner-a", "parallel");
      expect(link2).not.toBeNull();
      await pg.exec("BEGIN");
      await pg.query("SELECT set_config('app.org_id', $1, true)", [orgA.id]);
      await pg.query("UPDATE key_setup_links SET expires_at = now() - interval '1 second' WHERE id = $1", [link2!.id]);
      await pg.exec("COMMIT");
      const expiredClaim = await store.storeByokKeyWithSetupLink(
        orgA.id,
        "owner-a",
        { provider: "parallel", apiKey: "par_pg_secret_key_expired" },
        link2!.token,
      );
      expect(expiredClaim).toBeNull();
      expect(await store.getDecryptedByokKey(orgA.id, "parallel")).toBeNull();
    });
  });
});
