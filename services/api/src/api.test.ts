import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canPromoteToFinal, OUTPUT_TARGETS } from "@papa/domain";
import { createApp } from "./app.js";
import { withTenantTx, type PapaDb } from "./db/rls.js";
import { createTestEnvelopeVault, maskKeyHint } from "./security/kms-vault.js";
import { MemoryPapaStore } from "./store/repository.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Papa Phase 2 domain, KMS BYOK, REST, MCP, and RLS workflows", () => {
  it("enforces separate production, QA, and approval gates before final promotion", () => {
    expect(OUTPUT_TARGETS.draft).toEqual({ width: 1024, height: 1280, aspectRatio: "4:5" });
    expect(OUTPUT_TARGETS.final).toEqual({ width: 1536, height: 1920, aspectRatio: "4:5" });

    expect(
      canPromoteToFinal({ productionState: "review_ready", qaStatus: "pass", approvalState: "approved" }),
    ).toBe(true);
    expect(
      canPromoteToFinal({ productionState: "review_ready", qaStatus: "fail", approvalState: "approved" }),
    ).toBe(false);
    expect(
      canPromoteToFinal({ productionState: "review_ready", qaStatus: "pass", approvalState: "pending" }),
    ).toBe(false);
  });

  it("binds KMS envelope encryption to org_id and provider so cross-tenant decryption fails", async () => {
    const vault = createTestEnvelopeVault();
    const orgA = "11111111-1111-4111-8111-111111111111";
    const orgB = "22222222-2222-4222-8222-222222222222";
    const rawKey = "fal_live_example_secret_9876";

    expect(maskKeyHint(rawKey)).toBe("••••9876");
    const env = await vault.encrypt(orgA, "fal", rawKey);
    expect(env.keyHint).toBe("••••9876");
    expect(env.encryptedKeyB64).not.toContain(rawKey);
    expect(await vault.decrypt(orgA, "fal", env)).toBe(rawKey);
    await expect(vault.decrypt(orgB, "fal", env)).rejects.toThrow();
    await expect(vault.decrypt(orgA, "parallel", env)).rejects.toThrow();
  });

  it("fails closed on unverified bearer tokens and includes WWW-Authenticate challenge", async () => {
    const app = createApp({ stage: "test", region: "ap-southeast-2" });

    const unauth = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://api.example.test/.well-known/oauth-protected-resource"',
    );

    const forged = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer forged-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_ping" } }),
    });
    expect(forged.status).toBe(401);
    expect(forged.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("runs full org, brand, product, fact, write-only BYOK, RBAC, and revocable MCP grant flow", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const tokens: Record<string, { sub: string; email: string; scope: string; clientId?: string }> = {
      "owner-token": {
        sub: "user-owner",
        email: "owner@example.test",
        scope: "papa/org",
        clientId: "https://claude.ai/oauth/client.json",
      },
      "reviewer-token": {
        sub: "user-reviewer",
        email: "reviewer@example.test",
        scope: "papa/org",
      },
      "outsider-token": {
        sub: "user-outsider",
        email: "outsider@example.test",
        scope: "papa/org",
      },
    };

    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      verifyToken: async (token) => tokens[token] ?? null,
    });

    // 1. Create org
    const orgRes = await app.request("https://api.example.test/v1/orgs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token" },
      body: JSON.stringify({ name: "Acme Studio", slug: "acme-studio" }),
    });
    expect(orgRes.status).toBe(201);
    const { org } = (await orgRes.json()) as { org: { id: string } };

    const dupOrgRes = await app.request("https://api.example.test/v1/orgs", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token" },
      body: JSON.stringify({ name: "Acme Studio 2", slug: "acme-studio" }),
    });
    expect(dupOrgRes.status).toBe(409);

    // Add a client_reviewer member to verify RBAC
    await store.addMembershipForTest({
      orgId: org.id,
      userSub: "user-reviewer",
      email: "reviewer@example.test",
      role: "client_reviewer",
      status: "active",
    });

    // 2. Outsider blocked, client_reviewer cannot mutate or read BYOK
    const outsiderBrands = await app.request(`https://api.example.test/v1/orgs/${org.id}/brands`, {
      headers: { authorization: "Bearer outsider-token" },
    });
    expect(outsiderBrands.status).toBe(403);

    const reviewerByok = await app.request(`https://api.example.test/v1/orgs/${org.id}/byok`, {
      headers: { authorization: "Bearer reviewer-token" },
    });
    expect(reviewerByok.status).toBe(403);

    const reviewerCreateBrand = await app.request(`https://api.example.test/v1/orgs/${org.id}/brands`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer reviewer-token" },
      body: JSON.stringify({ name: "Blocked Brand", slug: "blocked-brand" }),
    });
    expect(reviewerCreateBrand.status).toBe(403);

    // 3. Owner stores write-only BYOK key; raw key never appears in responses
    const rawSecret = "parallel_secret_test_key_4321";
    const byokPut = await app.request(`https://api.example.test/v1/orgs/${org.id}/byok/parallel`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token" },
      body: JSON.stringify({ apiKey: rawSecret }),
    });
    expect(byokPut.status).toBe(200);
    const byokPutText = await byokPut.text();
    expect(byokPutText).toContain("••••4321");
    expect(byokPutText).not.toContain(rawSecret);

    // 4. MCP fails closed (403) until an active agent grant exists
    const mcpBeforeGrant = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "bearer owner-token",
        "x-papa-org-id": org.id,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(mcpBeforeGrant.status).toBe(403);

    // 5. Owner creates agent grant -> MCP works for brands/products/facts/byok_status
    const grantRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/agent-grants`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token" },
      body: JSON.stringify({ clientIdUrl: "https://claude.ai/oauth/client.json", scopeMode: "owner_equivalent" }),
    });
    expect(grantRes.status).toBe(201);
    const { grant } = (await grantRes.json()) as { grant: { id: string } };

    const getMcp = await app.request("https://api.example.test/mcp");
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get("allow")).toBe("POST");

    const nullBody = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-papa-org-id": org.id },
      body: "null",
    });
    expect(nullBody.status).toBe(400);

    const notify = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-papa-org-id": org.id },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notify.status).toBe(202);

    const mcpCreateBrand = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-papa-org-id": org.id },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "brand_create", arguments: { name: "Kopi Lab", slug: "kopi-lab" } },
      }),
    });
    expect(mcpCreateBrand.status).toBe(200);
    const brandRpc = (await mcpCreateBrand.json()) as { result: { content: Array<{ text: string }> } };
    const { brand } = JSON.parse(brandRpc.result.content[0]!.text) as { brand: { id: string } };
    expect(brand.id).toBeTruthy();

    const mcpByok = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-papa-org-id": org.id },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "byok_status", arguments: {} },
      }),
    });
    const mcpByokText = await mcpByok.text();
    expect(mcpByokText).toContain("••••4321");
    expect(mcpByokText).not.toContain(rawSecret);

    // 6. Revoking the grant immediately blocks subsequent MCP calls
    const revokeRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/agent-grants/${grant.id}/revoke`, {
      method: "POST",
      headers: { authorization: "Bearer owner-token" },
    });
    expect(revokeRes.status).toBe(200);

    const mcpAfterRevoke = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-papa-org-id": org.id },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    expect(mcpAfterRevoke.status).toBe(403);
  });

  it("binds app.org_id inside withTenantTx and validates rls-init.sql invariants", async () => {
    const executed: unknown[] = [];
    const fakeDb = {
      transaction: async (fn: (tx: { execute: (q: unknown) => Promise<void> }) => Promise<unknown>) =>
        fn({
          execute: async (q: unknown) => {
            executed.push(q);
          },
        }),
    } as unknown as PapaDb;

    await expect(withTenantTx(fakeDb, "not-a-uuid", async () => "bad")).rejects.toThrow(/Invalid orgId/);
    const out = await withTenantTx(fakeDb, "11111111-1111-4111-8111-111111111111", async () => "ok");
    expect(out).toBe("ok");
    expect(executed.length).toBe(1);

    const sqlText = readFileSync(path.join(__dirname, "db/rls-init.sql"), "utf8");
    expect(sqlText).toContain("BEGIN;");
    expect(sqlText).toContain("COMMIT;");
    expect(sqlText).not.toContain("DROP POLICY");
    expect(sqlText).toContain("FORCE ROW LEVEL SECURITY");
    expect(sqlText).toContain("idx_brands_org_id");
    expect(sqlText).toContain("idx_provider_credentials_org_id");
    expect(sqlText).toContain("idx_agent_grants_org_id");
    expect(sqlText).toContain("idx_audit_events_org_id");

    const phase3Sql = readFileSync(path.join(__dirname, "db/migrations/0002_phase3_creatives.sql"), "utf8");
    expect(phase3Sql).toContain("BEGIN;");
    expect(phase3Sql).toContain("COMMIT;");
    expect(phase3Sql).not.toContain("DROP POLICY");
    expect(phase3Sql).toContain("ALTER TABLE creative_batches FORCE ROW LEVEL SECURITY;");
    expect(phase3Sql).toContain("ALTER TABLE creatives FORCE ROW LEVEL SECURITY;");
    expect(phase3Sql).toContain("ALTER TABLE jobs FORCE ROW LEVEL SECURITY;");
  });

  it("enforces Phase 3 WILD/HEADLINE creative QA, independent approval, final promotion, and BYOK Parallel research", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const seenKeys: string[] = [];
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      webClientId: "web-client-1",
      store,
      parallelClient: {
        async search(apiKey, query) {
          seenKeys.push(apiKey);
          return {
            query,
            results: [
              {
                title: "Cold Brew Origin",
                url: "https://example.com/origin",
                excerpt: "Single-origin Arabica steeped 18 hours.",
                untrusted: true,
              },
            ],
          };
        },
      },
      verifyToken: async (token) => {
        if (token === "owner-web") return { sub: "sub-owner", email: "owner@example.test", scope: "papa/org", clientId: "web-client-1" };
        if (token === "reviewer-web") return { sub: "sub-rev", email: "rev@example.test", scope: "papa/org", clientId: "web-client-1" };
        if (token === "agent-tok") return { sub: "sub-owner", email: "owner@example.test", scope: "papa/org", clientId: "https://agent.example.test/client.json" };
        return null;
      },
    });

    // External agent token must be rejected on REST /v1/*
    const agentRestRes = await app.request("https://api.example.test/v1/orgs", {
      headers: { authorization: "Bearer agent-tok" },
    });
    expect(agentRestRes.status).toBe(401);

    const { org } = (await (
      await app.request("https://api.example.test/v1/orgs", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({ name: "Kopi Studio", slug: "kopi-studio" }),
      })
    ).json()) as { org: { id: string } };

    await store.addMembershipForTest({
      orgId: org.id,
      userSub: "sub-rev",
      email: "rev@example.test",
      role: "client_reviewer",
      status: "active",
    });

    const { brand } = (await (
      await app.request(`https://api.example.test/v1/orgs/${org.id}/brands`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({ name: "Kopi Lab", slug: "kopi-lab" }),
      })
    ).json()) as { brand: { id: string } };

    const { product } = (await (
      await app.request(`https://api.example.test/v1/orgs/${org.id}/products`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({ brandId: brand.id, name: "Cold Brew", slug: "cold-brew" }),
      })
    ).json()) as { product: { id: string } };

    // BYOK Parallel research fails cleanly before key is set, then works without leaking raw key
    const researchNoKey = await app.request(`https://api.example.test/v1/orgs/${org.id}/research`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ brandId: brand.id, query: "Kopi Lab Arabica" }),
    });
    expect(researchNoKey.status).toBe(400);

    const storeKeyRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/byok/parallel`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ apiKey: "par_live_secret_987654321" }),
    });
    expect(storeKeyRes.status).toBe(200);

    const researchOk = await app.request(`https://api.example.test/v1/orgs/${org.id}/research`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ brandId: brand.id, query: "Kopi Lab Arabica" }),
    });
    expect(researchOk.status).toBe(200);
    const researchText = await researchOk.text();
    expect(researchText).toContain('"untrusted":true');
    expect(researchText).not.toContain("par_live_secret_987654321");
    expect(seenKeys).toEqual(["par_live_secret_987654321"]);

    // Create HEADLINE batch + 1024x1280 draft
    const batchRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/batches`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({
        brandId: brand.id,
        productId: product.id,
        treatment: "headline",
        title: "Launch Hero",
        headline: "Steeped 18 hours.",
        prompt: "Minimal studio packshot on warm chalk stone with morning window light",
      }),
    });
    expect(batchRes.status).toBe(201);
    const { draft } = (await batchRes.json()) as { draft: { id: string; width: number; height: number } };
    expect(draft.width).toBe(1024);
    expect(draft.height).toBe(1280);

    // Client reviewer CAN approve a draft, but low APCA contrast (<40) still blocks final promotion
    const approveRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/approval`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer reviewer-web" },
      body: JSON.stringify({ approvalState: "approved", note: "Love the composition" }),
    });
    expect(approveRes.status).toBe(200);

    const lowContrastQa = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ defects: [], apcaLc: 28.5 }),
    });
    expect(lowContrastQa.status).toBe(200);
    const lowQaBody = (await lowContrastQa.json()) as { creative: { qaStatus: string } };
    expect(lowQaBody.creative.qaStatus).toBe("fail");

    const blockedPromote = await app.request(
      `https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/promote-final`,
      { method: "POST", headers: { authorization: "Bearer owner-web" } },
    );
    expect(blockedPromote.status).toBe(409);

    // Passing APCA QA (>=40) unblocks final promotion to 1536x1920
    const passQa = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ defects: [], apcaLc: 72.4 }),
    });
    expect(passQa.status).toBe(200);

    const okPromote = await app.request(
      `https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/promote-final`,
      { method: "POST", headers: { authorization: "Bearer owner-web" } },
    );
    expect(okPromote.status).toBe(201);
    const promoted = (await okPromote.json()) as { creative: { stage: string; width: number; height: number } };
    expect(promoted.creative.stage).toBe("final");
    expect(promoted.creative.width).toBe(1536);
    expect(promoted.creative.height).toBe(1920);

    // Repeated promotion of the same draft must be blocked (no duplicate finals)
    const dupPromote = await app.request(
      `https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/promote-final`,
      { method: "POST", headers: { authorization: "Bearer owner-web" } },
    );
    expect(dupPromote.status).toBe(409);

    // HEADLINE QA without apcaLc must fail (APCA_MISSING)
    const noApcaQa = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ defects: [] }),
    });
    expect(noApcaQa.status).toBe(200);
    const noApcaBody = (await noApcaQa.json()) as { creative: { qaStatus: string } };
    expect(noApcaBody.creative.qaStatus).toBe("fail");
  });
});
