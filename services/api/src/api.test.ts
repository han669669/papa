import { ChangeCategorySchema, copyForReview, copyIsExcluded, CreateBatchInputSchema } from "@papa/domain";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { canPromoteToFinal, OUTPUT_TARGETS, type QaDefect } from "@papa/domain";
import { createCognitoMfaChecker, hashDeviceToken, hashInboxCode, hashRecoveryCode, newUndoToken, readUndoToken } from "./auth/mfa.js";
import { createApp, type VerifiedToken } from "./app.js";
import { withTenantTx, type PapaDb } from "./db/rls.js";
import { withStore } from "./db/test-store.js";
import { handleMcpMessage } from "./mcp/server.js";
import { processRenderMessage } from "./render-worker.js";
import { FalContentRefusedError, FalKeyRefusedError } from "./providers/fal.js";
import { stripCopy } from "./recipe/house.js";
import { buildSearchDocId, processSearchOutboxForOrg, sanitizeSearchDocument } from "./search-indexer.js";
import { createTestEnvelopeVault, maskKeyHint } from "./security/kms-vault.js";
import { renderInviteMail, type InviteMail, type MfaMail } from "./providers/mail.js";
import type { ProductionDeps } from "./services/production.js";
import { ImportRefusedError } from "./services/image-import.js";
import { isRemovalEvent, removeExpiredDeletedItems, removeExpiredOrgs } from "./org-removal.js";
import { INVITES_PER_DAY, MemoryPapaStore, PgPapaStore, withMcpActor, ORG_KEEP_DAYS, withoutEarlierFinals, type CampaignRecord, type ChangeRequestRecord, type CreatedBatch, type CreativeRecord, type MembershipRecord, type RenderJobRecord } from "./store/repository.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

it("keeps PostgreSQL image checks across reviews and rejects QA for a replaced image", () =>
  withStore(async (store) => {
    const { id: orgId } = await store.createOrg("owner", "owner@example.test", { name: "Studio", slug: "studio" });
    const { id: brandId } = await store.createBrand(orgId, "owner", { name: "Tea", slug: "tea" });
    const product = await store.createProduct(orgId, "owner", { brandId, name: "Tea", slug: "tea", summary: "Tea" });
    const { draft } = await store.createBatch(orgId, "owner", {
      brandId, productId: product!.id, treatment: "wild", title: "Tea", prompt: "A carton", verifiedFactIds: [],
    }) as CreatedBatch;
    const render = async (key: string, defects: QaDefect[]) => {
      const job = await store.queueRenderJob(orgId, "owner", draft.id) as RenderJobRecord;
      expect(await store.claimRenderJob(orgId, job.id)).toBe(true);
      await store.completeRenderJob(orgId, job.id, draft.id, key, defects, defects.length ? "fail" : "pass");
    };
    const review = (reviewedMediaKey: string) => store.recordQaResult(orgId, "owner", draft.id, { reviewedMediaKey, defects: [] });
    const mismatch: QaDefect = { code: "LABEL_TEXT_MISMATCH", severity: "critical", message: "Wrong words." };
    await render("first.png", [mismatch]);
    expect(await review("first.png")).toMatchObject({ qaStatus: "fail", qaDefects: [mismatch] });
    await render("second.png", []);
    expect(await review("first.png")).toBe("stale");
    expect(await review("second.png")).toMatchObject({ qaStatus: "pass", qaDefects: [] });
  }), 20000);

/** Reads a tools/call answer: the data of a good call, or the refusal a tool gave as an `isError` result. */
function mcpAnswer<T>(body: unknown): { error?: { code: string; message: string }; rpcError?: { code: number; message: string }; data?: T } {
  const answer = body as {
    result?: { content: Array<{ text: string }>; isError?: boolean; structuredContent?: { error: string; message: string } };
    error?: { code: number; message: string };
  };
  if (answer.error) return { rpcError: answer.error };
  if (answer.result?.isError) {
    const refusal = answer.result.structuredContent!;
    expect(answer.result.content[0]!.text).toBe(refusal.message);
    return { error: { code: refusal.error, message: refusal.message } };
  }
  return { data: JSON.parse(answer.result!.content[0]!.text) as T };
}

describe("Papa Phase 2 domain, KMS BYOK, REST, MCP, and RLS workflows", () => {
  it("enforces separate production, QA, and approval gates before final promotion", () => {
    expect(OUTPUT_TARGETS.draft).toEqual({ width: 1817, height: 2272, aspectRatio: "4:5" });
    expect(OUTPUT_TARGETS.final).toEqual({ width: 1817, height: 2272, aspectRatio: "4:5" });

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

    const mcpFont = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-papa-org-id": org.id },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "brand_update", arguments: { brandId: brand.id, fontFamily: "Bebas Neue" } },
      }),
    });
    expect(await mcpFont.text()).toContain("Bebas Neue");

    // The house rules gate: a creative tool refuses a call until the client has read the current rules.
    const callTool = async (name: string, args: Record<string, unknown>) =>
      mcpAnswer<unknown>(await (
        await app.request("https://api.example.test/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer owner-token", "x-papa-org-id": org.id },
          body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name, arguments: args } }),
        })
      ).json());
    const ungated = await callTool("batch_create", { brandId: brand.id, productId: brand.id, treatment: "wild", title: "No rules", prompt: "A bottle" });
    expect(ungated.error?.message).toMatch(/needs rulesVersion/);
    const rules = (await callTool("rules_get", { role: "critic" })).data as { rulesVersion: string; rules: string };
    expect(rules.rules).toContain("## Role: critic");
    const stale = await callTool("creative_render", { creativeId: brand.id, rulesVersion: "00000000" });
    expect(stale.error?.message).toMatch(/changed since you read them/);
    // With the current version the call reaches the tool itself (here: no such product).
    const gated = await callTool("batch_create", { brandId: brand.id, productId: brand.id, treatment: "wild", title: "Rules read", prompt: "A bottle", rulesVersion: rules.rulesVersion });
    expect(gated.error?.message ?? "").not.toMatch(/rulesVersion/);
    expect((await callTool("rules_get", { role: "boss" })).error?.message).toMatch(/role must be one of/);

    // The label's printed lines: given at product_create or later with product_update, and kept as given.
    const made = (await callTool("product_create", { brandId: brand.id, name: "Cold Brew", slug: "cold-brew", labelText: "Kopi Lab\nCold Brew" })).data as { product: { id: string; labelText: string } };
    expect(made.product.labelText).toBe("Kopi Lab\nCold Brew");
    const relabelled = (await callTool("product_update", { productId: made.product.id, labelText: "Kopi Lab\nCold Brew 250 ml" })).data as { product: { labelText: string } };
    expect(relabelled.product.labelText).toBe("Kopi Lab\nCold Brew 250 ml");
    expect((await callTool("product_update", { productId: made.product.id, labelText: "x\n".repeat(31) })).error?.message).toMatch(/30 lines/);
    expect((await callTool("product_update", { productId: brand.id, labelText: null })).error?.message).toMatch(/Product not found/);
    const restLabel = await app.request(`https://api.example.test/v1/orgs/${org.id}/products/${made.product.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: "Bearer owner-token" },
      body: JSON.stringify({ labelText: null }),
    });
    expect(restLabel.status).toBe(200);
    expect(((await restLabel.json()) as { product: { labelText: string | null } }).product.labelText).toBeNull();
    // The audit keeps how many lines a label has, never the customer's words.
    const labelAudit = (await store.listAuditEvents(org.id)).filter((e) => e.action === "product.create" || e.action === "product.update");
    expect(labelAudit.map((e) => e.metadata.labelLines)).toEqual(expect.arrayContaining([2, 0]));
    expect(JSON.stringify(labelAudit)).not.toContain("Cold Brew 250 ml");
    expect(JSON.stringify(labelAudit)).not.toContain("Kopi Lab");
    expect(labelAudit.map((event) => event.metadata.aiAppName)).toEqual([undefined, "claude.ai", "claude.ai"]);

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

  it("writes the app to Postgres audit metadata for all events from one call only", async () => {
    const orgId = randomUUID();
    const exportId = randomUUID();
    const values = vi.fn();
    const result = { id: exportId, orgId, scope: "batch_pack", status: "failed", createdAt: new Date(), completedAt: new Date() };
    const completed = { ...result, id: randomUUID(), status: "completed", scope: "org_snapshot", artifactKey: "obj/private.json" };
    const returning = vi.fn().mockResolvedValueOnce([result]).mockResolvedValueOnce([]).mockResolvedValueOnce([completed]);
    const tx = {
      execute: vi.fn(),
      insert: () => ({ values }),
      update: () => ({ set: () => ({ where: () => ({ returning }) }) }),
    };
    const db = { transaction: (run: (transaction: typeof tx) => Promise<void>) => run(tx) } as unknown as PapaDb;
    const store = new PgPapaStore(db, createTestEnvelopeVault());
    const asked = { actorSub: "owner", via: "ai_app" as const };
    await withMcpActor("owner", "Claude", async () => {
      await store.finishExport(orgId, exportId, asked, "failed");
      // A second attempt to finish the same request finds no pending row.
      expect(await store.finishExport(orgId, exportId, asked, "ok")).toBeNull();
      const made = await store.finishExport(orgId, completed.id, asked, "ok");
      expect(made).toMatchObject({ id: completed.id, status: "completed" });
      expect(made).not.toHaveProperty("artifactKey");
      await store.recordExportDownload(orgId, completed.id, asked, "failed");
    });
    await store.recordExportDownload(orgId, completed.id, { actorSub: "owner", via: "workspace" }, "ok");
    expect(values.mock.calls.map(([row]) => [row.action, row.outcome, row.metadata])).toEqual([
      ["export.create", "failed", { ...asked, scope: "batch_pack", aiAppName: "Claude" }],
      ["export.create", "ok", { ...asked, scope: "org_snapshot", aiAppName: "Claude" }],
      ["export.download", "failed", { ...asked, aiAppName: "Claude" }],
      ["export.download", "ok", { actorSub: "owner", via: "workspace" }],
    ]);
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

    await store.createAgentGrant(org.id, "sub-owner", { clientIdUrl: "https://agent.example.test/client.json", scopeMode: "owner_equivalent" });
    const fromApp = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer agent-tok", "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "research_search", arguments: { brandId: brand.id, query: "Kopi Lab Arabica" } },
      }),
    });
    expect(await fromApp.text()).toContain("Cold Brew Origin");
    const requests = (await store.listAuditEvents(org.id)).filter((event) => event.action === "research.request");
    expect(requests.map((event) => event.metadata)).toEqual([
      { actorSub: "sub-owner", aiAppName: "agent.example.test" },
      { actorSub: "sub-owner" },
    ]);
    expect(JSON.stringify(requests)).not.toContain("Kopi Lab Arabica");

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
    expect(draft.width).toBe(1817);
    expect(draft.height).toBe(2272);

    // A draft with no image cannot become a final, whatever its states say.
    const imageless = await store.promoteToFinal(org.id, "owner-sub", draft.id);
    expect(imageless.ok).toBe(false);
    const firstJob = (await store.queueRenderJob(org.id, "owner-sub", draft.id)) as RenderJobRecord;
    await store.claimRenderJob(org.id, firstJob.id);
    await store.completeRenderJob(org.id, firstJob.id, draft.id, "media/launch-hero.png", [], "pass");

    // The team can approve a draft, but low APCA contrast (<40) still blocks final promotion
    const approveRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/approval`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ approvalState: "approved", note: "Love the composition", reviewedMediaKey: "media/launch-hero.png" }),
    });
    expect(approveRes.status).toBe(200);

    const reviewedMediaKey = "media/launch-hero.png";
    for (const [key, status] of [[undefined, 400], ["media/old.png", 409]] as const) {
      const unseen = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/qa`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({ reviewedMediaKey: key, defects: [], apcaLc: 75 }),
      });
      expect(unseen.status).toBe(status);
    }
    const automaticCode = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ reviewedMediaKey, defects: [{ code: "LABEL_TEXT_MISMATCH", severity: "warning", message: "Review again." }], apcaLc: 75 }),
    });
    expect(automaticCode.status).toBe(400);

    const lowContrastQa = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ reviewedMediaKey, defects: [], apcaLc: 28.5 }),
    });
    expect(lowContrastQa.status).toBe(200);
    const lowQaBody = (await lowContrastQa.json()) as { creative: { qaStatus: string } };
    expect(lowQaBody.creative.qaStatus).toBe("fail");

    const blockedPromote = await app.request(
      `https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/promote-final`,
      { method: "POST", headers: { authorization: "Bearer owner-web" } },
    );
    expect(blockedPromote.status).toBe(409);

    // Passing APCA QA (>=40) unblocks final promotion; the final keeps the draft's size
    const passQa = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/qa`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ reviewedMediaKey, defects: [], apcaLc: 72.4 }),
    });
    expect(passQa.status).toBe(200);

    const okPromote = await app.request(
      `https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/promote-final`,
      { method: "POST", headers: { authorization: "Bearer owner-web" } },
    );
    expect(okPromote.status).toBe(201);
    const promoted = (await okPromote.json()) as { creative: { stage: string; width: number; height: number } };
    expect(promoted.creative.stage).toBe("final");
    expect(promoted.creative.width).toBe(1817);
    expect(promoted.creative.height).toBe(2272);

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
      body: JSON.stringify({ reviewedMediaKey, defects: [] }),
    });
    expect(noApcaQa.status).toBe(200);
    const noApcaBody = (await noApcaQa.json()) as { creative: { qaStatus: string } };
    expect(noApcaBody.creative.qaStatus).toBe("fail");
  });

  describe("export Activity", () => {
    const workspace = { actorSub: "owner", via: "workspace" };
    const connected = { actorSub: "owner", via: "ai_app", aiAppName: "Claude Code" };

    async function exportsSetup() {
      const clientIdUrl = "https://claude.ai/oauth/claude-code-client-metadata";
      const store = new MemoryPapaStore(createTestEnvelopeVault());
      const { id: orgId } = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
      await store.createAgentGrant(orgId, "owner", { clientIdUrl, scopeMode: "owner_equivalent" });
      const storage = {
        writeArtifact: vi.fn(async (_key: string, _body: Uint8Array) => {}),
        presignDownload: vi.fn(async (_key: string, seconds?: number) => `https://example.test/file?life=${seconds}`),
        deleteMediaKeys: vi.fn(async (_keys: string[]) => {}),
      };
      const pack = vi.fn(async (_payload: Record<string, unknown>) => ({ ok: true }));
      const app = createApp({
        stage: "test",
        region: "ap-southeast-2",
        store,
        exportStorage: storage,
        invokePixels: pack,
        webClientId: "web",
        verifyToken: async (token) => ({ sub: "owner", scope: "papa/org", clientId: token === "ai" ? clientIdUrl : "web" }),
      });
      const web = (path = "", body?: object) => app.request(`https://api.example.test/v1/orgs/${orgId}/exports${path}`, {
        method: body ? "POST" : "GET",
        headers: { authorization: "Bearer web", "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const tool = async (name: string, args: object) => {
        const reply = await app.request("https://api.example.test/mcp", {
          method: "POST",
          headers: { authorization: "Bearer ai", "content-type": "application/json", "x-papa-org-id": orgId },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        return mcpAnswer<{ export: { id: string }; downloadUrl: string }>(await reply.json());
      };
      const events = async () => (await store.listAuditEvents(orgId))
        .filter((event) => event.targetType === "export_request")
        .map(({ action, outcome, targetId, metadata }) => ({ action, outcome, targetId, metadata }));
      return { orgId, store, storage, pack, web, tool, events };
    }

    it("keeps a snapshot private until signing, then records its first link once and each fresh link separately", async () => {
      const { orgId, store, storage, events, tool, web } = await exportsSetup();
      const begin = vi.spyOn(store, "beginExport");
      let duringSigning;
      storage.presignDownload.mockImplementationOnce(async () => {
        const pending = await begin.mock.results[0]!.value;
        duringSigning = [await events(), await store.listExports(orgId), await store.getExport(orgId, pending.id)];
        return "https://example.test/link";
      });
      const result = await tool("export_create", { scope: "org_snapshot", actorSub: "other", aiAppName: "other" });
      expect(storage.writeArtifact).toHaveBeenCalledOnce();
      expect(duringSigning).toEqual([[], [], null]);
      expect(result.data?.export).toMatchObject({ status: "completed", completedAt: expect.any(String) });
      const targetId = result.data!.export.id;
      const made = { action: "export.create", targetId, outcome: "ok", metadata: { ...connected, scope: "org_snapshot" } };
      expect(await events()).toEqual([made]);
      expect(JSON.stringify([result, await tool("exports_list", {}), await (await web()).json()])).not.toMatch(/artifactKey|obj\//);

      const download = { action: "export.download", targetId };
      expect((await tool("export_download_url", { exportId: targetId })).data?.downloadUrl).toContain("life=300");
      storage.presignDownload.mockRejectedValueOnce(new Error("obj/private"));
      const failed = await web(`/${targetId}/download`);
      expect(failed.status).toBe(502);
      expect(await failed.text()).not.toContain("obj/private");
      storage.presignDownload.mockRejectedValueOnce(new Error("obj/private"));
      expect((await tool("export_download_url", { exportId: targetId })).error?.code).toBe("unavailable");
      expect((await web(`/${targetId}/download`)).status).toBe(200);
      expect(storage.deleteMediaKeys).not.toHaveBeenCalled();
      expect(await events()).toEqual([
        { ...download, outcome: "ok", metadata: workspace },
        { ...download, outcome: "failed", metadata: connected },
        { ...download, outcome: "failed", metadata: workspace },
        { ...download, outcome: "ok", metadata: connected },
        made,
      ]);
    });

    it("withholds a signed link when Activity cannot record the request", async () => {
      const { store, events, web } = await exportsSetup();
      const response = await web("", { scope: "org_snapshot" });
      const made = await response.json() as { export: { id: string } };
      const before = await events();
      vi.spyOn(store, "recordExportDownload").mockRejectedValueOnce(new Error("database unavailable"));
      const download = await web(`/${made.export.id}/download`);
      expect(download.status).toBe(503);
      expect(await download.json()).toEqual({ error: "export_audit_failed", message: "The link request could not be recorded. Try again." });
      expect(await events()).toEqual(before);
    });

    it("does not delete a committed export or double count it if the database reply is lost", async () => {
      const { store, storage, orgId, events, web } = await exportsSetup();
      const finish = store.finishExport.bind(store);
      vi.spyOn(store, "finishExport").mockImplementationOnce(async (...args) => {
        await finish(...args);
        throw new Error("connection lost");
      });
      expect((await web("", { scope: "org_snapshot" })).status).toBe(502);
      const [saved] = await store.listExports(orgId);
      expect(saved?.status).toBe("completed");
      expect(storage.deleteMediaKeys).not.toHaveBeenCalled();
      expect(await events()).toEqual([{
        action: "export.create", targetId: saved!.id, outcome: "ok", metadata: { ...workspace, scope: "org_snapshot" },
      }]);
    });

    it.each(["manifest", "upload", "signing", "commit"])("records one failed web snapshot after a %s fault", async (stage) => {
      const { orgId, store, storage, events, web } = await exportsSetup();
      const fault = new Error("obj/private");
      if (stage === "manifest") vi.spyOn(store, "buildExportBundle").mockRejectedValueOnce(fault);
      if (stage === "upload") storage.writeArtifact.mockRejectedValueOnce(fault);
      if (stage === "signing") storage.presignDownload.mockRejectedValueOnce(fault);
      if (stage === "commit") vi.spyOn(store, "finishExport").mockRejectedValueOnce(fault);
      const result = await web("", { scope: "org_snapshot" });
      expect(result.status).toBe(502);
      expect(await result.text()).not.toContain("obj/private");
      const logged = await events();
      expect(logged).toEqual([{
        action: "export.create", targetId: expect.any(String), outcome: "failed", metadata: { ...workspace, scope: "org_snapshot" },
      }]);
      expect(await store.listExports(orgId)).toEqual([]);
      expect((await web(`/${logged[0]!.targetId}/download`)).status).toBe(404);
      expect(await store.collectOrgMediaKeys(orgId)).toEqual([]);
      if (stage !== "manifest") expect(storage.deleteMediaKeys).toHaveBeenCalledWith([storage.writeArtifact.mock.calls[0]![0]]);
      expect(await events()).toEqual(logged);
    });

    it("hides a failed MCP upload even when storage cannot delete the file", async () => {
      const { orgId, store, storage, events, tool } = await exportsSetup();
      storage.writeArtifact.mockRejectedValueOnce(new Error("obj/private"));
      storage.deleteMediaKeys.mockRejectedValueOnce(new Error("obj/private"));
      const result = await tool("export_create", { scope: "org_snapshot" });
      expect(result.error?.code).toBe("unavailable");
      expect(JSON.stringify(result)).not.toContain("obj/private");
      const logged = await events();
      expect(logged).toEqual([{
        action: "export.create", targetId: expect.any(String), outcome: "failed", metadata: { ...connected, scope: "org_snapshot" },
      }]);
      expect(await store.getExport(orgId, logged[0]!.targetId)).toBeNull();
      expect(await store.listExports(orgId)).toEqual([]);
      expect(await store.collectOrgMediaKeys(orgId)).toEqual([storage.writeArtifact.mock.calls[0]![0]]);
    });

    it("removes a refused ZIP, then records a successful ZIP with a private manifest", async () => {
      const { orgId, store, storage, pack, events, tool, web } = await exportsSetup();
      const brand = await store.createBrand(orgId, "owner", { name: "Fizz", slug: "fizz" });
      const product = await store.createProduct(orgId, "owner", { brandId: brand.id, name: "Cola", slug: "cola", summary: "" });
      const { batch, draft } = await store.createBatch(orgId, "owner", {
        brandId: brand.id, productId: product!.id, treatment: "wild", title: "Cola", prompt: "A cold can of cola", verifiedFactIds: [],
      }) as CreatedBatch;
      const approve = async (id: string) => {
        const key = `obj/${id}.png`;
        const job = await store.queueRenderJob(orgId, "owner", id) as RenderJobRecord;
        await store.claimRenderJob(orgId, job.id);
        await store.completeRenderJob(orgId, job.id, id, key, [], "pass");
        await store.setCreativeApproval(orgId, "owner", id, { approvalState: "approved", reviewedMediaKey: key });
      };
      await approve(draft.id);
      const final = await store.promoteToFinal(orgId, "owner", draft.id);
      if (!final.ok) throw new Error(final.reason);
      await approve(final.finalCreative.id);
      const input = { scope: "batch_pack", batchId: batch.id };
      pack.mockResolvedValueOnce({ ok: false });
      expect((await tool("export_create", input)).error?.code).toBe("unavailable");
      expect(storage.deleteMediaKeys).toHaveBeenCalledWith([pack.mock.calls[0]![0].output_key]);
      expect(await store.listExports(orgId)).toEqual([]);
      const result = await web("", input);
      expect(result.status).toBe(201);
      const made = await result.json() as { export: { id: string }; downloadUrl: string };
      expect(made.downloadUrl).toContain("life=60");
      expect(pack.mock.calls[1]![0].manifest).not.toMatch(/mediaKey|obj\//i);
      expect(await events()).toEqual([
        { action: "export.create", targetId: made.export.id, outcome: "ok", metadata: { ...workspace, scope: "batch_pack" } },
        { action: "export.create", targetId: expect.any(String), outcome: "failed", metadata: { ...connected, scope: "batch_pack" } },
      ]);
    });
  });

  it("keeps an early removal on the daily list through a partial storage failure and refuses restoration", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("owner", "owner@example.test", { name: "Tea", slug: "tea" });
    const first = await store.beginExport(org.id, { scope: "org_snapshot" });
    const second = await store.beginExport(org.id, { scope: "org_snapshot" });
    const keys = [first!.artifactKey, second!.artifactKey].sort();
    const deleteMediaKeys = vi.fn(async (_keys: string[]) => {});
    const app = createApp({
      stage: "test", region: "ap-southeast-2", webClientId: "web", store,
      verifyToken: async () => ({ sub: "owner", scope: "papa/org", clientId: "web" }),
      exportStorage: { writeArtifact: async () => {}, presignDownload: async () => "", deleteMediaKeys },
    });
    await store.closeOrg(org.id, "owner", org.slug);
    const remove = (confirmSlug: string) => app.request(`/v1/orgs/${org.id}/closed`, {
      method: "DELETE", headers: { authorization: "Bearer owner" }, body: JSON.stringify({ confirmSlug }),
    });
    expect((await remove("wrong")).status).toBe(400);
    expect(deleteMediaKeys).not.toHaveBeenCalled();
    expect(await store.listOrgsPastKeep()).toEqual([]);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let restoredDuringRemoval: boolean | undefined;
    try {
      deleteMediaKeys.mockImplementationOnce(async () => {
        restoredDuringRemoval = await store.restoreOrg(org.id, "owner");
        throw new Error(`Failed on ${keys[1]}`);
      });
      const pending = await remove(org.slug);
      expect(pending.status).toBe(202);
      expect(await pending.json()).toEqual({ ok: true, removalPending: true });
      expect(log.mock.calls).toEqual([["workspace_removal_pending"]]);
    } finally {
      log.mockRestore();
    }
    expect(restoredDuringRemoval).toBe(false);
    expect(await store.listClosedOrgs("owner")).toEqual([]);
    expect(await store.restoreOrg(org.id, "owner")).toBe(false);
    expect(await store.listOrgsPastKeep()).toEqual([org.id]);
    await expect(removeExpiredOrgs({ store })).rejects.toThrow("media_storage_unavailable");
    expect(await removeExpiredOrgs({ store, deleteMediaKeys })).toBe(1);
    expect(deleteMediaKeys.mock.calls.map(([batch]) => [...batch].sort())).toEqual([keys, keys]);
    expect(await store.collectOrgMediaKeys(org.id)).toEqual([]);
    expect(await removeExpiredOrgs({ store, deleteMediaKeys })).toBe(0);
  });

  it("runs Phase 4 async render pipeline, revocable client review links, exports, org deletion, and migration invariants", async () => {
    const linkLives: Array<number | undefined> = [];
    const phase4Sql = readFileSync(path.join(__dirname, "db/migrations/0003_phase4_shares_exports.sql"), "utf8");
    expect(phase4Sql).toContain("BEGIN;");
    expect(phase4Sql).toContain("COMMIT;");
    expect(phase4Sql).not.toContain("DROP POLICY");
    expect(phase4Sql).toContain("ALTER TABLE share_links FORCE ROW LEVEL SECURITY;");
    expect(phase4Sql).toContain("ALTER TABLE export_requests FORCE ROW LEVEL SECURITY;");

    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const enqueued: Array<{ orgId: string; jobId: string; creativeId: string }> = [];
    const writtenArtifacts = new Map<string, string>();
    const deletedMedia: string[] = [];
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      webClientId: "web-client-1",
      store,
      enqueueRender: async (msg) => {
        enqueued.push(msg);
      },
      invokePixels: async () => ({ ok: true, placeable: true }),
      exportStorage: {
        async writeArtifact(key, body) {
          writtenArtifacts.set(key, new TextDecoder().decode(body));
        },
        async presignDownload(key, seconds) {
          linkLives.push(seconds);
          return `https://s3.example.test/${key}?sig=presigned`;
        },
        async deleteMediaKeys(keys) {
          deletedMedia.push(...keys);
        },
      },
      verifyToken: async (token) => {
        if (token === "owner-web") return { sub: "sub-owner", email: "owner@example.test", scope: "papa/org", clientId: "web-client-1" };
        if (token === "editor-web") return { sub: "sub-ed", email: "ed@example.test", scope: "papa/org", clientId: "web-client-1" };
        if (token === "reviewer-web") return { sub: "sub-rev", email: "rev@example.test", scope: "papa/org", clientId: "web-client-1" };
        return null;
      },
    });

    const { org } = (await (
      await app.request("https://api.example.test/v1/orgs", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({ name: "Roast Co", slug: "roast-co" }),
      })
    ).json()) as { org: { id: string } };

    await store.addMembershipForTest({
      orgId: org.id,
      userSub: "sub-ed",
      email: "ed@example.test",
      role: "member",
      status: "active",
    });

    const { brand } = (await (
      await app.request(`https://api.example.test/v1/orgs/${org.id}/brands`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({ name: "Roast", slug: "roast" }),
      })
    ).json()) as { brand: { id: string } };

    // The brand font: a Google Fonts name only (it goes into a font URL in the pixel step).
    const patchFont = (brandId: string, fontFamily: unknown) =>
      app.request(`https://api.example.test/v1/orgs/${org.id}/brands/${brandId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({ fontFamily }),
      });
    expect((await patchFont(brand.id, "DM Sans&text=x")).status).toBe(400);
    expect((await patchFont("00000000-0000-4000-8000-000000000000", "DM Sans")).status).toBe(404);
    const fontRes = await patchFont(brand.id, "DM Sans");
    expect(fontRes.status).toBe(200);
    expect(((await fontRes.json()) as { brand: { fontFamily: string } }).brand.fontFamily).toBe("DM Sans");

    const { product } = (await (
      await app.request(`https://api.example.test/v1/orgs/${org.id}/products`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({ brandId: brand.id, name: "Espresso", slug: "espresso" }),
      })
    ).json()) as { product: { id: string } };

    const { batch, draft } = (await (
      await app.request(`https://api.example.test/v1/orgs/${org.id}/batches`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        body: JSON.stringify({
          brandId: brand.id,
          productId: product.id,
          treatment: "headline",
          title: "Morning Crema",
          headline: "Freshly roasted.",
          prompt: "INTERNAL_SECRET_PROMPT warm stoneware espresso cup on linen table",
        }),
      })
    ).json()) as { batch: { id: string }; draft: { id: string } };

    // Queue render fails without fal BYOK key, then succeeds after saving key
    const noFalRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/render`, {
      method: "POST",
      headers: { authorization: "Bearer owner-web" },
    });
    expect(noFalRes.status).toBe(400);

    await app.request(`https://api.example.test/v1/orgs/${org.id}/byok/fal`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ apiKey: "fal_live_secret_12345678" }),
    });

    // No verified product photo: the render is refused before any paid call.
    const noPhotoRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/render`, {
      method: "POST",
      headers: { authorization: "Bearer owner-web" },
    });
    expect(noPhotoRes.status).toBe(409);
    const packRef = (await store.createVisualReference(org.id, "user-owner", {
      brandId: brand.id,
      productId: product.id,
      kind: "product_lock",
      label: "Espresso pack",
      contentType: "image/png",
    }))!;
    await store.verifyVisualReference(org.id, "user-owner", packRef.id, {
      width: 1024,
      height: 1280,
      aspectRatio: "4:5",
      status: "verified",
    });
    const queueRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft.id}/render`, {
      method: "POST",
      headers: { authorization: "Bearer owner-web" },
    });
    expect(queueRes.status).toBe(202);
    expect(enqueued).toHaveLength(1);

    // Run render worker end-to-end with mocked fal, S3, and Python pixels (and verify redelivery is idempotent)
    const uploadedKeys: string[] = [];
    const pixelActions: string[] = [];
    let falCalls = 0;
    const composeInputs: Record<string, unknown>[] = [];
    const baseDeps = {
      store,
      falClient: {
        async renderFourByFive(apiKey: string, req: { prompt: string; stage: "draft" | "final"; productImage: string }) {
          falCalls += 1;
          expect(apiKey).toBe("fal_live_secret_12345678");
          expect(req.stage).toBe("draft");
          // The model gets the real product photo and never the ad copy.
          expect(req.productImage.startsWith("data:image/png;base64,")).toBe(true);
          expect(req.prompt).not.toContain("Freshly roasted.");
          // The house recipe: the product name, the brief's scene and the fixed rules.
          expect(req.prompt).toContain("Image 1 is the product photo: Espresso");
          expect(req.prompt).toContain("warm stoneware espresso cup on linen table");
          expect(req.prompt).toContain("No words, letters or numbers anywhere in the picture");
          return { imageUrl: "https://cdn.example.test/draft.png", width: 1024, height: 1280, stage: req.stage };
        },
      },
      fetchImageBytes: async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" }),
      uploadMedia: async (key: string) => {
        uploadedKeys.push(key);
      },
      readMedia: async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" }),
      invokePixels: async (payload: Record<string, unknown>) => {
        pixelActions.push(String(payload.action));
        if (payload.action === "compose_s3") {
          composeInputs.push(payload);
          return { ok: true, apca_lc: 81.2, copy_exact: true };
        }
        return { ok: true, passes_product_lock: true, placeable: true };
      },
    };
    const workerDeps = baseDeps;

    await processRenderMessage(workerDeps, enqueued[0]!);
    // Redelivery of the same message is a no-op.
    await processRenderMessage(workerDeps, enqueued[0]!);
    expect(composeInputs[0]?.headline).toBe("Freshly roasted.");
    expect(composeInputs[0]?.font_family).toBe("DM Sans");
    expect(falCalls).toBe(1);
    // The raw render only: the pixel steps write the rest.
    expect(uploadedKeys).toHaveLength(1);
    expect(pixelActions).toEqual(["check_copy", "verify_s3_4x5", "photo_finish_s3", "compose_s3", "check_product_lock_s3"]);
    const updatedCreatives = await store.listCreatives(org.id, batch.id);
    expect(updatedCreatives[0]?.mediaKey).toMatch(/^obj\/[a-f0-9-]+\.png$/);
    expect(updatedCreatives[0]?.qaStatus).toBe("pass");
    expect(updatedCreatives[0]?.approvalState).toBe("pending");

    // Revocable client-safe share link exposes batch title/headline/creatives but NEVER internal prompt or secrets
    const shareRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/shares`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ batchId: batch.id, label: "Client Review Round 1" }),
    });
    expect(shareRes.status).toBe(201);
    const { share, token } = (await shareRes.json()) as { share: { id: string }; token: string };
    expect(token).toMatch(/^papa_sh_/);

    const publicRes = await app.request(`https://api.example.test/r/${token}`);
    expect(publicRes.status).toBe(200);
    const publicText = await publicRes.text();
    expect(publicText).toContain("Morning Crema");
    expect(publicText).toContain("Freshly roasted.");
    expect(publicText).not.toContain("INTERNAL_SECRET_PROMPT");
    expect(publicText).not.toContain("fal_live_secret");

    // A view-only link shows the same ads and refuses every decision.
    const viewOnlyRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/shares`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ batchId: batch.id, label: "View only", canApprove: false }),
    });
    expect(viewOnlyRes.status).toBe(201);
    const viewOnly = (await viewOnlyRes.json()) as { share: { canApprove: boolean }; token: string };
    expect(viewOnly.share.canApprove).toBe(false);
    const viewOnlyView = (await (await app.request(`https://api.example.test/r/${viewOnly.token}`)).json()) as {
      canApprove: boolean;
      creatives: Array<{ id: string }>;
    };
    expect(viewOnlyView.canApprove).toBe(false);
    const viewOnlyDecision = await app.request(
      `https://api.example.test/r/${viewOnly.token}/creatives/${viewOnlyView.creatives[0]!.id}/decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved", imageVersion: "0".repeat(32) }),
      },
    );
    expect(viewOnlyDecision.status).toBe(403);
    expect((await ((await app.request(`https://api.example.test/r/${token}`)).json() as Promise<{ canApprove: boolean }>)).canApprove).toBe(true);

    // The link can be copied again: Papa. keeps it encrypted, gives it to a person who may make links, logs it,
    // and never puts the envelope in a list.
    const copyOf = (id: string, bearer = "owner-web") =>
      app.request(`https://api.example.test/v1/orgs/${org.id}/shares/${id}/link`, { headers: { authorization: `Bearer ${bearer}` } });
    const copied = await copyOf(share.id);
    expect(copied.status).toBe(200);
    expect(copied.headers.get("cache-control")).toBe("no-store");
    expect(await copied.json()).toEqual({ token, reviewPath: `/r/${token}` });
    const sharesText = await (await app.request(`https://api.example.test/v1/orgs/${org.id}/shares`, { headers: { authorization: "Bearer owner-web" } })).text();
    expect(sharesText).toContain('"copyable":true');
    expect(sharesText).not.toContain(token);
    expect(sharesText).not.toContain("encryptedKeyB64");
    expect((await store.listAuditEvents(org.id)).some((e) => e.action === "share.copy")).toBe(true);
    expect((await copyOf("00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await copyOf("not-a-uuid")).status).toBe(400);
    expect((await copyOf(share.id, "nobody")).status).toBe(401);
    // A client reviewer may not make links, so may not copy one.
    await store.addMembershipForTest({ orgId: org.id, userSub: "sub-rev", email: "rev@example.test", role: "client_reviewer", status: "active" });
    expect((await copyOf(share.id, "reviewer-web")).status).toBe(403);
    // A link that has run out, and one made before links were kept, are refused with their own reason.
    const kept = (store as unknown as { sharesList: Array<{ id: string; expiresAt: string; tokenEnvelope: unknown }> }).sharesList.find(
      (s) => s.id === share.id,
    )!;
    const keptExpiry = kept.expiresAt;
    kept.expiresAt = new Date(Date.now() - 1000).toISOString();
    const expired = await copyOf(share.id);
    expect(expired.status).toBe(409);
    expect(((await expired.json()) as { error: string }).error).toBe("share_inactive");
    kept.expiresAt = keptExpiry;
    const keptEnvelope = kept.tokenEnvelope;
    kept.tokenEnvelope = null;
    const notKept = await copyOf(share.id);
    expect(notKept.status).toBe(409);
    expect(((await notKept.json()) as { error: string }).error).toBe("link_not_kept");
    kept.tokenEnvelope = keptEnvelope;

    // Revoking share link immediately invalidates /r/:token
    const revokeShare = await app.request(`https://api.example.test/v1/orgs/${org.id}/shares/${share.id}/revoke`, {
      method: "POST",
      headers: { authorization: "Bearer owner-web" },
    });
    expect(revokeShare.status).toBe(200);
    const afterRevoke = await app.request(`https://api.example.test/r/${token}`);
    expect(afterRevoke.status).toBe(404);
    // A link that is switched off is not given again.
    const copyAfterRevoke = await copyOf(share.id);
    expect(copyAfterRevoke.status).toBe(409);
    expect(((await copyAfterRevoke.json()) as { error: string }).error).toBe("share_inactive");

    // Owner/admin export works; editor is forbidden from exports and org deletion
    const edExport = await app.request(`https://api.example.test/v1/orgs/${org.id}/exports`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer editor-web" },
      body: JSON.stringify({ scope: "org_snapshot" }),
    });
    expect(edExport.status).toBe(403);

    // A pack needs a finished final image. Drafts alone are refused and no record is made.
    const earlyPack = await app.request(`https://api.example.test/v1/orgs/${org.id}/exports`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ scope: "batch_pack", batchId: batch.id }),
    });
    expect(earlyPack.status).toBe(409);
    expect(((await earlyPack.json()) as { error: string }).error).toBe("no_finals_ready");
    expect(await store.listExports(org.id)).toHaveLength(0);

    const okExport = await app.request(`https://api.example.test/v1/orgs/${org.id}/exports`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ scope: "org_snapshot" }),
    });
    expect(okExport.status).toBe(201);
    const exportBody = (await okExport.json()) as {
      export: { id: string };
      downloadUrl: string;
    };
    expect(exportBody.export).not.toHaveProperty("artifactKey");
    const artifactKey = (await store.getExport(org.id, exportBody.export.id))!.artifactKey!;
    expect(exportBody.downloadUrl).toContain(artifactKey);
    const writtenJson = writtenArtifacts.get(artifactKey) ?? "";
    expect(writtenJson).not.toMatch(/mediaKey|obj\//i);
    expect(writtenJson).toContain("Morning Crema");
    expect(writtenJson).not.toContain("fal_live_secret");

    // Presigned download endpoint returns fresh URL for owner/admin and 403 for member
    const dlRes = await app.request(`https://api.example.test/v1/orgs/${org.id}/exports/${exportBody.export.id}/download`, {
      headers: { authorization: "Bearer owner-web" },
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("cache-control")).toBe("no-store");
    // Every link a browser gets, for an image, a review page or a download, lasts 60 seconds.
    expect(((await dlRes.json()) as { expiresInSeconds: number }).expiresInSeconds).toBe(60);
    expect(linkLives.length).toBeGreaterThan(0);
    expect(new Set(linkLives)).toEqual(new Set([60]));

    // Activity names each download link handed out, and who asked for it.
    const activity = (await (
      await app.request(`https://api.example.test/v1/orgs/${org.id}/audit`, { headers: { authorization: "Bearer owner-web" } })
    ).json()) as { events: Array<{ action: string; targetId: string; metadata: Record<string, unknown> }> };
    const downloads = activity.events.filter((ev) => ev.action === "export.download");
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toMatchObject({ targetId: exportBody.export.id, metadata: { via: "workspace" } });
    expect(typeof downloads[0]?.metadata.actorSub).toBe("string");

    // The same over MCP: the link an AI app asks for is on record as asked by an AI app.
    const mcpCtx = {
      orgId: org.id,
      actorSub: "sub-owner",
      actorRole: "owner" as const,
      grantId: "grant-1",
      scopeMode: "owner_equivalent",
      store,
      production: { store, exportStorage: { presignDownload: async (key: string) => `https://s3.example.test/${key}` } } as unknown as ProductionDeps,
    };
    const viaAi = await handleMcpMessage(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "export_download_url", arguments: { exportId: exportBody.export.id } } },
      mcpCtx,
    );
    expect(mcpAnswer<{ expiresInSeconds: number }>(viaAi.body).data?.expiresInSeconds).toBe(300);
    const aiDownloads = (await store.listAuditEvents(org.id)).filter((ev) => ev.action === "export.download" && ev.metadata.via === "ai_app");
    expect(aiDownloads).toHaveLength(1);
    expect(aiDownloads[0]).toMatchObject({ targetId: exportBody.export.id, metadata: { actorSub: "sub-owner" } });

    // Org deletion requires owner role + exact confirmSlug and sweeps S3 media + export keys
    const badDel = await app.request(`https://api.example.test/v1/orgs/${org.id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ confirmSlug: "wrong-slug" }),
    });
    expect(badDel.status).toBe(400);

    const okDel = await app.request(`https://api.example.test/v1/orgs/${org.id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
      body: JSON.stringify({ confirmSlug: "roast-co" }),
    });
    expect(okDel.status).toBe(200);

    // Deleted means closed and kept for 30 days: nothing opens, the provider keys are gone, no file is removed.
    const asOwner = (method: string, path: string, body?: unknown) =>
      app.request(`https://api.example.test${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: "Bearer owner-web" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    type Listed = { orgs: Array<{ id: string }>; closed: Array<{ id: string; closedAt: string; removeAfter: string }> };
    const listed = async () => (await (await asOwner("GET", "/v1/orgs")).json()) as Listed;
    const one = `/v1/orgs/${org.id}`;
    const closedNow = await listed();
    expect(closedNow.orgs).toEqual([]);
    expect(closedNow.closed.map((o) => o.id)).toEqual([org.id]);
    expect(Date.parse(closedNow.closed[0]!.removeAfter) - Date.parse(closedNow.closed[0]!.closedAt)).toBe(ORG_KEEP_DAYS * 24 * 3600_000);
    expect((await asOwner("GET", `${one}/brands`)).status).toBe(403);
    expect((await asOwner("DELETE", one, { confirmSlug: "roast-co" })).status).toBe(403);
    expect((await app.request(`https://api.example.test/r/${viewOnly.token}`)).status).toBe(404);
    expect(await store.listByokKeys(org.id)).toEqual([]);
    expect(deletedMedia).toEqual([]);
    const removal = { store, deleteMediaKeys: async (keys: string[]) => void deletedMedia.push(...keys) };
    expect(await removeExpiredOrgs(removal)).toBe(0);

    // Only an Owner of that closed workspace opens it again; then all is as it was, with both acts in Activity.
    expect((await app.request(`https://api.example.test${one}/restore`, { method: "POST", headers: { authorization: "Bearer stranger" } })).status).toBe(401);
    expect(await store.restoreOrg(org.id, "sub-stranger")).toBe(false);
    expect((await asOwner("POST", `${one}/restore`)).status).toBe(200);
    expect((await asOwner("POST", `${one}/restore`)).status).toBe(403);
    expect((await listed()).orgs.map((o) => o.id)).toEqual([org.id]);
    expect((await asOwner("GET", `${one}/brands`)).status).toBe(200);
    expect((await app.request(`https://api.example.test/r/${viewOnly.token}`)).status).toBe(200);
    const acts = (await store.listAuditEvents(org.id)).map((ev) => ev.action);
    expect(acts.slice(0, 2)).toEqual(["org.restore", "org.close"]);
    // An open workspace cannot be removed for good in one step.
    expect((await asOwner("DELETE", `${one}/closed`, { confirmSlug: "roast-co" })).status).toBe(403);

    // The daily removal takes a workspace only after its 30 days, with its files.
    expect((await asOwner("DELETE", one, { confirmSlug: "roast-co" })).status).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + ORG_KEEP_DAYS * 24 * 3600_000 - 60_000);
      expect(await removeExpiredOrgs(removal)).toBe(0);
      expect(await store.removeExpiredOrg(org.id)).toBe(false);
      expect(deletedMedia).toEqual([]);
      vi.setSystemTime(Date.now() + 120_000);
      // Past its 30 days it cannot be restored. A fault with the files leaves it for the next day.
      expect((await asOwner("POST", `${one}/restore`)).status).toBe(403);
      await expect(removeExpiredOrgs({ store, deleteMediaKeys: async () => Promise.reject(new Error("storage")) })).rejects.toThrow("storage");
      expect(await store.listOrgsPastKeep()).toEqual([org.id]);
      expect(await removeExpiredOrgs(removal)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect(deletedMedia).toContain(artifactKey);
    expect(deletedMedia).toContain(updatedCreatives[0]?.mediaKey);
    expect(await listed()).toEqual({ orgs: [], closed: [] });
    expect((await asOwner("POST", `${one}/restore`)).status).toBe(403);

    // An Owner can skip the wait: a closed workspace is removed for good at once, with the slug.
    const second = ((await (await asOwner("POST", "/v1/orgs", { name: "Second", slug: "second-co" })).json()) as { org: { id: string } }).org;
    const gone = `/v1/orgs/${second.id}`;
    expect((await asOwner("DELETE", gone, { confirmSlug: "second-co" })).status).toBe(200);
    expect((await asOwner("DELETE", `${gone}/closed`, { confirmSlug: "wrong-slug" })).status).toBe(400);
    expect((await asOwner("DELETE", `${gone}/closed`, { confirmSlug: "second-co" })).status).toBe(200);
    expect(await listed()).toEqual({ orgs: [], closed: [] });

    // The database file: one figure for the days, and a rule that only reads.
    const recoverySql = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "db/migrations/0016_workspace_recovery.sql"), "utf8");
    expect(recoverySql).toContain(`closed_at < now() - interval '${ORG_KEEP_DAYS} days'`);
    expect(recoverySql.match(/CREATE POLICY[^;]*/g)).toEqual([expect.stringContaining("FOR SELECT")]);
    expect(isRemovalEvent({ removeClosedOrgs: true })).toBe(true);
    expect(isRemovalEvent({ removeClosedOrgs: true, requestContext: {} })).toBe(false);
    expect(isRemovalEvent({ body: '{"removeClosedOrgs":true}', requestContext: {} })).toBe(false);
  });

  it("hides a deleted brand, product or ad at once, keeps it 30 days, restores it, and removes it for good after", async () => {
    // Ways this can fail, written before the code:
    // 1. A deleted item, or something that hangs on it, still shows in a list, a search, a review link or a download.
    // 2. A Member deletes or restores a brand or a product; an outsider or another workspace deletes or restores anything.
    // 3. A restore brings back less than the delete took, or brings back an ad deleted by itself before its brand.
    // 4. A product comes back under a deleted brand, an ad under a deleted brief, or a second final into one brief.
    // 5. An item is restored after its 30 days, when the daily removal may have taken its files.
    // 6. The removal for good takes an item inside its 30 days, leaves its files, or takes the records before the files.
    // 7. An ad that is being made is deleted, and its image arrives for nothing.
    // 8. The files of a deleted item stay when the whole workspace is removed.
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const people: Record<string, string> = { owner: "owner@example.test", member: "member@example.test", outsider: "outsider@example.test" };
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      verifyToken: async (token) => (people[token] ? { sub: `user-${token}`, scope: "papa/org" } : null),
      resolveVerifiedEmail: async (token) => people[token] ?? null,
    });
    type Entry = { id: string; kind: string; itemId: string; label: string; deletedAt: string; removeAfter: string };
    type Body = { org: { id: string }; error: string; deleted: Entry & Entry[]; brands: Array<{ id: string }>; hits: Array<{ id: string }> };
    const call = async (method: string, path: string, token: string, body?: unknown) => {
      const res = await app.request(`https://api.example.test${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Body };
    };
    const org = (await call("POST", "/v1/orgs", "owner", { name: "Bin Studio", slug: "bin-studio" })).body.org;
    await call("POST", "/v1/orgs", "outsider", { name: "Other Bin", slug: "other-bin" });
    const invited = await store.createInvite(org.id, "user-owner", { email: people.member!, role: "member" });
    if (typeof invited === "string") throw new Error(invited);
    await store.acceptInvite(invited.rawToken, "user-member", people.member!);
    const base = `/v1/orgs/${org.id}`;
    const sub = "user-owner";

    const brand = await store.createBrand(org.id, sub, { name: "Cold Brew", slug: "cold-brew" });
    const keptBrand = await store.createBrand(org.id, sub, { name: "Oat Bar", slug: "oat-bar" });
    const product = (await store.createProduct(org.id, sub, { brandId: brand.id, name: "Bottle", slug: "bottle", summary: "" }))!;
    const product2 = (await store.createProduct(org.id, sub, { brandId: brand.id, name: "Can", slug: "can", summary: "" }))!;
    await store.createCampaign(org.id, sub, { brandId: brand.id, productId: product.id, name: "Summer", targetMarket: "SG" });
    const brief = { brandId: brand.id, productId: product.id, treatment: "wild" as const, title: "Bottle brief", prompt: "A bottle on stone", verifiedFactIds: [] };
    const { batch, draft } = (await store.createBatch(org.id, sub, brief)) as CreatedBatch;
    const canBrief = (await store.createBatch(org.id, sub, { ...brief, productId: product2.id, title: "Can brief" })) as CreatedBatch;
    const image = async (creativeId: string, key: string) => {
      const job = (await store.queueRenderJob(org.id, sub, creativeId)) as RenderJobRecord;
      await store.claimRenderJob(org.id, job.id);
      await store.completeRenderJob(org.id, job.id, creativeId, key, [], "pass");
    };
    await image(draft.id, "media/bottle.png");
    await image(canBrief.draft.id, "media/can.png");
    const link = (await store.createShareLink(org.id, sub, { batchId: batch.id, label: "Client", expiresInHours: 24, canApprove: true }))!;
    const seen = async () => ({
      brands: (await store.listBrands(org.id)).map((b) => b.name).sort(),
      products: (await store.listProducts(org.id)).map((p) => p.name).sort(),
      campaigns: (await store.listCampaigns(org.id)).length,
      briefs: (await store.listBatches(org.id)).map((b) => b.title).sort(),
      ads: (await store.listCreatives(org.id)).length,
      link: (await store.getPublicShareView(link.rawToken)) !== null,
      found: (await store.searchWorkspace(org.id, { q: "Bottle", limit: 20 } as Parameters<typeof store.searchWorkspace>[1])).length > 0,
      download: ((await store.buildExportBundle(org.id, "org_snapshot", null)).creatives as unknown[]).length,
    });
    const whole = await seen();
    expect(whole).toMatchObject({ brands: ["Cold Brew", "Oat Bar"], products: ["Bottle", "Can"], campaigns: 1, ads: 4, link: true, found: true, download: 4 });
    const bin = async () => (await call("GET", `${base}/deleted`, "owner")).body.deleted.map((d) => `${d.kind}:${d.label}`).sort();

    // 2. Who may delete.
    expect((await call("DELETE", `${base}/brands/${brand.id}`, "member")).status).toBe(403);
    expect((await call("DELETE", `${base}/products/${product.id}`, "member")).status).toBe(403);
    expect((await call("DELETE", `${base}/creatives/${draft.id}`, "outsider")).status).toBe(403);
    expect((await call("GET", `${base}/deleted`, "outsider")).status).toBe(403);
    expect((await call("DELETE", `${base}/brands/${randomUUID()}`, "owner")).status).toBe(404);
    expect((await call("DELETE", `${base}/brands/not-an-id`, "owner")).status).toBe(404);
    expect(await seen()).toEqual(whole);

    // 7. An ad that is being made stays, and so does the product it belongs to.
    const running = (await store.queueRenderJob(org.id, sub, canBrief.draft.id)) as RenderJobRecord;
    expect((await call("DELETE", `${base}/creatives/${canBrief.draft.id}`, "owner")).body.error).toBe("busy");
    const busy = await call("DELETE", `${base}/products/${product2.id}`, "owner");
    expect([busy.status, busy.body.error]).toEqual([409, "busy"]);
    await store.claimRenderJob(org.id, running.id);
    await store.completeRenderJob(org.id, running.id, canBrief.draft.id, "media/can-2.png", [], "pass");

    // 1 and 3. A Member deletes one ad. It is gone from every read, and comes back whole.
    const adGone = await call("DELETE", `${base}/creatives/${canBrief.draft.id}`, "member");
    expect(adGone.status).toBe(200);
    expect(Date.parse(adGone.body.deleted.removeAfter) - Date.parse(adGone.body.deleted.deletedAt)).toBe(ORG_KEEP_DAYS * 24 * 3600_000);
    expect(await seen()).toMatchObject({ ads: 3, download: 3, briefs: ["Bottle brief", "Can brief"] });
    expect(await bin()).toEqual(["creative:Can brief"]);
    expect((await call("DELETE", `${base}/creatives/${canBrief.draft.id}`, "member")).status).toBe(404);
    expect(await store.queueRenderJob(org.id, sub, canBrief.draft.id)).toBeNull();
    expect((await call("POST", `${base}/deleted/${adGone.body.deleted.id}/restore`, "outsider")).status).toBe(403);
    expect((await call("POST", `${base}/deleted/${adGone.body.deleted.id}/restore`, "member")).status).toBe(200);
    expect(await seen()).toEqual(whole);
    expect(await bin()).toEqual([]);

    // 3 and 4. An ad deleted by itself, then its product, then the brand: each restore brings back its own part.
    const ad2 = (await call("DELETE", `${base}/creatives/${canBrief.draft.id}`, "member")).body.deleted;
    const productGone = (await call("DELETE", `${base}/products/${product2.id}`, "owner")).body.deleted;
    expect(await seen()).toMatchObject({ products: ["Bottle"], briefs: ["Bottle brief"], ads: 2, link: true });
    const brandGone = (await call("DELETE", `${base}/brands/${brand.id}`, "owner")).body.deleted;
    expect(await seen()).toEqual({ brands: ["Oat Bar"], products: [], campaigns: 0, briefs: [], ads: 0, link: false, found: false, download: 0 });
    expect(await bin()).toEqual(["brand:Cold Brew", "creative:Can brief", "product:Can"]);
    expect((await store.listBrands(org.id)).map((b) => b.id)).toEqual([keptBrand.id]);
    const restore = async (id: string, token = "owner") => {
      const res = await call("POST", `${base}/deleted/${id}/restore`, token);
      return res.status === 200 ? "ok" : `${res.status} ${res.body.error}`;
    };
    expect(await restore(productGone.id, "member")).toBe("403 forbidden");
    expect(await restore(productGone.id)).toBe("409 parent_deleted");
    expect(await restore(ad2.id)).toBe("409 parent_deleted");
    expect(await restore(brandGone.id, "member")).toBe("403 forbidden");
    expect(await restore(brandGone.id)).toBe("ok");
    expect(await seen()).toMatchObject({ brands: ["Cold Brew", "Oat Bar"], products: ["Bottle"], campaigns: 1, briefs: ["Bottle brief"], ads: 2, link: true, found: true });
    expect(await restore(ad2.id)).toBe("409 parent_deleted");
    expect(await restore(productGone.id)).toBe("ok");
    expect(await seen()).toMatchObject({ products: ["Bottle", "Can"], briefs: ["Bottle brief", "Can brief"], ads: 3 });
    expect(await restore(ad2.id)).toBe("ok");
    expect(await restore(ad2.id)).toBe("404 not_found");
    expect(await seen()).toEqual(whole);

    // 4. A deleted final does not block a new final, and then cannot come back beside it.
    await store.setCreativeApproval(org.id, sub, draft.id, { approvalState: "approved", reviewedMediaKey: "media/bottle.png" });
    const final1 = await store.promoteToFinal(org.id, sub, draft.id);
    if (!final1.ok) throw new Error(final1.reason);
    const finalGone = (await call("DELETE", `${base}/creatives/${final1.finalCreative.id}`, "owner")).body.deleted;
    const final2 = await store.promoteToFinal(org.id, sub, draft.id);
    expect(final2.ok).toBe(true);
    expect(await restore(finalGone.id)).toBe("409 final_exists");
    expect(await bin()).toEqual(["creative:Bottle brief"]);

    // 5 and 6. The 30 days. Files go before records; a fault keeps the item for the next day.
    const adLate = (await call("DELETE", `${base}/creatives/${canBrief.draft.id}`, "owner")).body.deleted;
    const removed: string[] = [];
    const deps = { store, deleteMediaKeys: async (keys: string[]) => void removed.push(...keys) };
    expect(await removeExpiredDeletedItems(deps)).toBe(0);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + ORG_KEEP_DAYS * 24 * 3600_000 - 60_000);
      expect(await removeExpiredDeletedItems(deps)).toBe(0);
      expect(await restore(adLate.id)).toBe("ok");
      const again = (await call("DELETE", `${base}/creatives/${canBrief.draft.id}`, "owner")).body.deleted;
      vi.setSystemTime(Date.now() + ORG_KEEP_DAYS * 24 * 3600_000 + 60_000);
      expect(await bin()).toEqual([]);
      expect(await restore(again.id)).toBe("404 not_found");
      await expect(removeExpiredDeletedItems({ store })).rejects.toThrow("media_storage_unavailable");
      await expect(removeExpiredDeletedItems({ store, deleteMediaKeys: async () => Promise.reject(new Error("storage down")) })).rejects.toThrow("storage down");
      expect(await store.collectDeletedItemMediaKeys(org.id, again.id)).toEqual(["media/can-2.png"]);
      // The final had no image yet, so the run with the fault took it before it reached the ad with a file.
      expect(await bin()).toEqual([]);
      expect(await removeExpiredDeletedItems(deps)).toBe(1);
      expect(removed).toContain("media/can-2.png");
      expect(await removeExpiredDeletedItems(deps)).toBe(0);
    } finally {
      vi.useRealTimers();
    }

    const actions = (await store.listAuditEvents(org.id, 200)).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["brand.delete", "brand.restore", "product.delete", "product.restore", "creative.delete", "creative.restore"]));

    // The list holds the newest 200 and says when there are more.
    expect(((await call("GET", `${base}/deleted`, "owner")).body as unknown as { truncated: boolean }).truncated).toBe(false);
    for (let n = 0; n <= 200; n += 1) {
      const extra = await store.createBrand(org.id, sub, { name: `Extra ${n}`, slug: `extra-${n}` });
      await store.deleteItem(org.id, sub, "brand", extra.id);
    }
    const full = (await call("GET", `${base}/deleted`, "owner")).body as unknown as { deleted: Entry[]; truncated: boolean };
    expect(full.deleted).toHaveLength(200);
    expect(full.truncated).toBe(true);

    // 8. The files of a deleted item go with the workspace.
    await call("DELETE", `${base}/brands/${brand.id}`, "owner");
    expect(await seen()).toMatchObject({ brands: ["Oat Bar"], ads: 0 });
    expect((await call("DELETE", base, "owner", { confirmSlug: "bin-studio" })).status).toBe(200);
    const withOrg: string[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + ORG_KEEP_DAYS * 24 * 3600_000 + 60_000);
      expect(await removeExpiredOrgs({ store, deleteMediaKeys: async (keys) => void withOrg.push(...keys) })).toBe(1);
    } finally {
      vi.useRealTimers();
    }
    expect(withOrg).toContain("media/bottle.png");

    // The database file: one figure for the days, a rule that hides, and a removal rule that only reads.
    const sqlFile = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "db/migrations/0017_item_recovery.sql"), "utf8");
    expect(sqlFile).toContain(`deleted_at < now() - interval '${ORG_KEEP_DAYS} days'`);
    expect(sqlFile).toContain("AS RESTRICTIVE FOR SELECT USING (bin_id IS NULL OR current_setting(''app.show_binned'', true) = ''on'')");
    expect(sqlFile).toMatch(/CREATE POLICY deleted_items_purge_read ON deleted_items\s+FOR SELECT/);
    expect(sqlFile).toContain("ALTER TABLE deleted_items FORCE ROW LEVEL SECURITY");
  });

  it("supports visual references with product-lock QA, transactional search outbox, and cross-tenant search isolation", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const deletedKeys: string[] = [];
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      verifyToken: async (token) => {
        if (token === "org-a") return { sub: "user-a", email: "a@example.com", scope: "papa/org" };
        if (token === "org-b") return { sub: "user-b", email: "b@example.com", scope: "papa/org" };
        return null;
      },
      invokePixels: async (payload) => {
        if (payload.action === "verify_reference_s3") {
          return { ok: true, width: 1200, height: 1500, aspect_ratio: "0.8000", format: "PNG" };
        }
        return { ok: true, placeable: true };
      },
      exportStorage: {
        async writeArtifact() {},
        async presignDownload(key) {
          return `https://s3.example.test/${key}`;
        },
        async presignUpload(key) {
          return `https://s3.example.test/upload/${key}`;
        },
        async sealUpload() {
          return true;
        },
        async deleteMediaKeys(keys) {
          deletedKeys.push(...keys);
        },
      },
    });

    // Provision Org A and Org B
    const orgA = (
      (await (
        await app.request("https://api.example.test/v1/orgs", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer org-a" },
          body: JSON.stringify({ name: "Tenant A", slug: "tenant-a" }),
        })
      ).json()) as { org: { id: string } }
    ).org;
    const orgB = (
      (await (
        await app.request("https://api.example.test/v1/orgs", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer org-b" },
          body: JSON.stringify({ name: "Tenant B", slug: "tenant-b" }),
        })
      ).json()) as { org: { id: string } }
    ).org;

    const brandA = await store.createBrand(orgA.id, "user-a", { name: "Kopi Lab", slug: "kopi-lab" });
    const prodA = (await store.createProduct(orgA.id, "user-a", {
      brandId: brandA.id,
      name: "Cold Brew Can",
      slug: "cold-brew-can",
      summary: "Steeped 18 hours.",
    }))!;
    await store.addFact(orgA.id, "user-a", {
      brandId: brandA.id,
      productId: prodA.id,
      claim: "Zero refined sugar secret formula",
      sourceUrl: "https://example.com/spec",
      verified: true,
    });

    // Create + verify product_lock visual reference
    const createRefRes = await app.request(
      `https://api.example.test/v1/orgs/${orgA.id}/brands/${brandA.id}/references`,
      {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer org-a" },
        body: JSON.stringify({
          productId: prodA.id,
          kind: "product_lock",
          label: "Cold Brew Front Packshot",
          contentType: "image/png",
        }),
      },
    );
    expect(createRefRes.status).toBe(201);
    const { reference, uploadUrl } = (await createRefRes.json()) as {
      reference: { id: string; mediaKey: string; status: string };
      uploadUrl: string;
    };
    expect(uploadUrl).toContain(reference.mediaKey);
    expect(reference.status).toBe("pending_upload");

    const verifyRes = await app.request(
      `https://api.example.test/v1/orgs/${orgA.id}/brands/${brandA.id}/references/${reference.id}/verify`,
      {
        method: "POST",
        headers: { authorization: "Bearer org-a" },
      },
    );
    expect(verifyRes.status).toBe(200);
    const verifiedBody = (await verifyRes.json()) as {
      reference: { status: string; width: number; height: number; aspectRatio: string };
    };
    expect(verifiedBody.reference.status).toBe("verified");
    expect(verifiedBody.reference.width).toBe(1200);

    // Search works for Org A, and Org B receives ZERO results for Org A's private terms
    const searchA = await app.request(
      `https://api.example.test/v1/orgs/${orgA.id}/search?q=Cold%20Brew`,
      { headers: { authorization: "Bearer org-a" } },
    );
    expect(searchA.status).toBe(200);
    const hitsA = ((await searchA.json()) as { hits: Array<{ entityType: string }> }).hits;
    expect(hitsA.length).toBeGreaterThanOrEqual(2);

    const searchB = await app.request(
      `https://api.example.test/v1/orgs/${orgB.id}/search?q=Cold%20Brew`,
      { headers: { authorization: "Bearer org-b" } },
    );
    expect(searchB.status).toBe(200);
    const hitsB = ((await searchB.json()) as { hits: unknown[] }).hits;
    expect(hitsB).toHaveLength(0);

    // Transactional outbox indexing drains idempotently & never leaks credentials
    const indexedDocs = new Map<string, Record<string, unknown>>();
    const outboxResult = await processSearchOutboxForOrg(
      {
        store,
        sink: {
          async upsertDocument(_idx, docId, body) {
            indexedDocs.set(docId, body);
          },
          async deleteDocument(_idx, docId) {
            indexedDocs.delete(docId);
          },
        },
      },
      orgA.id,
    );
    expect(outboxResult.indexed).toBeGreaterThanOrEqual(4);
    expect(indexedDocs.has(buildSearchDocId({ orgId: orgA.id, entityType: "visual_reference", entityId: reference.id }))).toBe(true);

    // Privacy-minimised sanitizer strips any secret-like keys
    const sanitized = sanitizeSearchDocument({
      id: "x",
      orgId: orgA.id,
      entityType: "brand",
      entityId: brandA.id,
      operation: "upsert",
      payload: { name: "Kopi Lab", apiKey: "secret_123", token: "bad" },
      status: "pending",
      attempts: 0,
      lastError: null,
      createdAt: new Date().toISOString(),
      processedAt: null,
    });
    expect(sanitized.name).toBe("Kopi Lab");
    expect(sanitized.apiKey).toBeUndefined();
    expect(sanitized.token).toBeUndefined();

    // Product-lock QA check runs automatically inside render worker
    await store.storeByokKey(orgA.id, "user-a", { provider: "fal", apiKey: "fal_key_1234567890" });
    const createdBatch = (await store.createBatch(orgA.id, "user-a", {
      brandId: brandA.id,
      productId: prodA.id,
      treatment: "wild",
      title: "Product Lock Test",
      look: "real_surface",
      prompt: "Cold brew can on limestone pedestal",
      verifiedFactIds: [],
    })) as CreatedBatch;
    const job = (await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id)) as RenderJobRecord;
    let productLockChecked = false;
    await processRenderMessage(
      {
        store,
        falClient: {
          async renderFourByFive() {
            return { imageUrl: "https://cdn.example.test/draft.png", stage: "draft", width: 1024, height: 1280 };
          },
        },
        async uploadMedia() {},
        async readMedia() {
          return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
        },
        async fetchImageBytes() {
          return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
        },
        async invokePixels(payload) {
          if (payload.action === "check_product_lock_s3") {
            productLockChecked = true;
            return { ok: true, passes_product_lock: false };
          }
          return { ok: true, placeable: true };
        },
      },
      { orgId: orgA.id, jobId: job.id, creativeId: createdBatch.draft.id },
    );
    expect(productLockChecked).toBe(true);
    const postCreatives = await store.listCreatives(orgA.id, createdBatch.batch.id);
    expect(postCreatives[0]?.qaStatus).toBe("fail");
    expect(postCreatives[0]?.qaDefects.map((d) => d.code)).toContain("PRODUCT_LOCK_MISMATCH");
    const reviewDraft = async (defects: QaDefect[]) => {
      const reviewedMediaKey = (await store.listCreatives(orgA.id, createdBatch.batch.id))[0]!.mediaKey!;
      const result = await store.recordQaResult(orgA.id, "user-a", createdBatch.draft.id, { reviewedMediaKey, defects, apcaLc: 75 });
      if (!result || result === "stale") throw new Error("Expected a review on the current image");
      return result;
    };
    const reviewedShape = await reviewDraft([]);
    expect(reviewedShape?.qaStatus).toBe("fail");
    expect(reviewedShape?.qaDefects.map((d) => d.code)).toContain("PRODUCT_LOCK_MISMATCH");

    // A staged scene that code cannot measure gives a warning to check by eye, not a critical mismatch.
    const sceneJob = (await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id)) as RenderJobRecord;
    await processRenderMessage(
      {
        store,
        falClient: {
          async renderFourByFive() {
            return { imageUrl: "https://cdn.example.test/draft.png", stage: "draft", width: 1024, height: 1280 };
          },
        },
        async uploadMedia() {},
        async readMedia() {
          return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
        },
        async fetchImageBytes() {
          return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
        },
        async invokePixels(payload) {
          if (payload.action === "check_product_lock_s3") return { ok: true, passes_product_lock: false, measured: false };
          return { ok: true, placeable: true };
        },
      },
      { orgId: orgA.id, jobId: sceneJob.id, creativeId: createdBatch.draft.id },
    );
    const sceneCreative = (await store.listCreatives(orgA.id, createdBatch.batch.id))[0];
    const sceneDefects = sceneCreative?.qaDefects ?? [];
    expect(sceneCreative?.qaStatus).toBe("pass");
    expect(sceneDefects.map((d) => d.code)).toContain("PRODUCT_LOCK_UNMEASURED");
    expect(sceneDefects.map((d) => d.code)).not.toContain("PRODUCT_LOCK_MISMATCH");
    expect(sceneDefects.find((d) => d.code === "PRODUCT_LOCK_UNMEASURED")?.severity).toBe("warning");

    // The model draws the product and Papa never repairs it (owner, 12-12-2026): one render, no label lock, the
    // finish reads the raw render, and until the label is read by code every draft says so in a warning.
    let labelRenders = 0;
    const finishedFrom: unknown[] = [];
    const rawUploads: string[] = [];
    const labelActions: string[] = [];
    const labelJob = (await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id)) as RenderJobRecord;
    await processRenderMessage(
      {
        store,
        falClient: {
          async renderFourByFive() {
            labelRenders += 1;
            return { imageUrl: "https://cdn.example.test/draft.png", stage: "draft", width: 1817, height: 2272 };
          },
        },
        async uploadMedia(key) {
          rawUploads.push(key);
        },
        async readMedia() {
          return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
        },
        async fetchImageBytes() {
          return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
        },
        async invokePixels(payload) {
          labelActions.push(String(payload.action));
          if (payload.action === "photo_finish_s3") finishedFrom.push([payload.key, payload.look]);
          if (payload.action === "check_product_lock_s3") return {
            ok: true, passes_product_lock: true,
            defects: [{ code: "BACKDROP_MARK", severity: "warning", message: "Check the upper backdrop." }],
          };
          return { ok: true, placeable: true };
        },
      },
      { orgId: orgA.id, jobId: labelJob.id, creativeId: createdBatch.draft.id },
    );
    expect(labelRenders).toBe(1);
    expect(labelActions).not.toContain("label_lock_s3");
    expect(finishedFrom).toEqual([[rawUploads[0], "real_surface"]]);
    const labelCreative = (await store.listCreatives(orgA.id, createdBatch.batch.id))[0];
    expect(labelCreative?.qaStatus).toBe("pass");
    expect(labelCreative?.qaDefects.find((d) => d.code === "BACKDROP_MARK")?.severity).toBe("warning");
    const withReview = await reviewDraft([{ code: "D11", severity: "critical", message: "Check the label." }]);
    expect(withReview?.qaStatus).toBe("fail");
    const revised = await reviewDraft([]);
    expect(revised?.qaStatus).toBe("pass");
    expect(revised?.qaDefects.filter((d) => d.code === "BACKDROP_MARK")).toHaveLength(1);
    expect(revised?.qaDefects.some((d) => d.code === "D11")).toBe(false);
    expect(labelCreative?.qaDefects.find((d) => d.code === "LABEL_UNCHECKED")?.severity).toBe("warning");
    expect(labelCreative?.qaDefects.find((d) => d.code === "LABEL_UNCHECKED")?.message).toContain("No label words are saved");
    expect(labelActions).not.toContain("read_label_s3");

    // Saved words are checked after Pass 2. A mismatch blocks the draft without another paid call.
    await store.updateProduct(orgA.id, "user-a", prodA.id, { labelText: "Cold Brew Coffee\nSmooth and Bold\nSingle Origin Beans" });
    const runWithLabel = async (verdict: Record<string, unknown>) => {
      let renders = 0;
      const reads: Array<Record<string, unknown>> = [];
      const job = (await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id)) as RenderJobRecord;
      await processRenderMessage(
        {
          store,
          falClient: {
            async renderFourByFive() {
              renders += 1;
              return { imageUrl: "https://cdn.example.test/draft.png", stage: "draft", width: 1817, height: 2272 };
            },
          },
          async uploadMedia() {},
          async readMedia() {
            return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
          },
          async fetchImageBytes() {
            return { bytes: new Uint8Array([1, 2, 3]), contentType: "image/png" };
          },
          async invokePixels(payload) {
            if (payload.action === "read_label_s3") {
              reads.push(payload);
              return verdict;
            }
            if (payload.action === "check_product_lock_s3") return { ok: true, passes_product_lock: true };
            return { ok: true, placeable: true };
          },
        },
        { orgId: orgA.id, jobId: job.id, creativeId: createdBatch.draft.id },
      );
      const creative = (await store.listCreatives(orgA.id, createdBatch.batch.id))[0];
      return { renders, reads, creative };
    };
    const mismatch = { ok: true, verdict: "mismatch", read: 2, total: 8, respelled: [["coffee", "cofee"], ["smooth", "smoth"]], at_end: [] };
    const passing = { ok: true, verdict: "pass", read: 8, total: 8, respelled: [], at_end: [] };

    const fixed = await runWithLabel(passing);
    expect(fixed.renders).toBe(1);
    expect(fixed.reads).toHaveLength(1);
    expect(fixed.reads[0]?.label_text).toBe("Cold Brew Coffee\nSmooth and Bold\nSingle Origin Beans");
    expect(fixed.creative?.qaStatus).toBe("pass");
    expect(fixed.creative?.qaDefects.map((d) => d.code)).not.toContain("LABEL_TEXT_MISMATCH");
    expect(fixed.creative?.qaDefects.map((d) => d.code)).not.toContain("LABEL_UNCHECKED");

    const failed = await runWithLabel(mismatch);
    expect(failed.renders).toBe(1);
    expect(failed.reads).toHaveLength(1);
    expect(failed.creative?.qaStatus).toBe("fail");
    const wrongWords = failed.creative?.qaDefects.find((d) => d.code === "LABEL_TEXT_MISMATCH");
    expect(wrongWords?.severity).toBe("critical");
    expect(wrongWords?.message).toContain('"cofee" for "coffee"');
    const reviewedLabel = await reviewDraft([]);
    expect(reviewedLabel?.qaStatus).toBe("fail");
    expect(reviewedLabel?.qaDefects).toContainEqual(wrongWords);

    const partly = await runWithLabel({ ok: true, verdict: "partial", read: 5, total: 8, respelled: [], at_end: [] });
    expect(partly.renders).toBe(1);
    expect(partly.creative?.qaStatus).toBe("pass");
    expect(partly.creative?.qaDefects.find((d) => d.code === "LABEL_PARTLY_READ")?.message).toContain("5 of 8");
    await store.updateProduct(orgA.id, "user-a", prodA.id, { labelText: "" });

    // A read that throws after the claim must fail the job, not leave it "running".
    const brokenJob = (await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id)) as RenderJobRecord;
    const brokenStore = Object.create(store) as typeof store;
    brokenStore.getProductLockReference = async () => {
      throw new Error("database unavailable");
    };
    await expect(
      processRenderMessage(
        {
          store: brokenStore,
          falClient: {
            async renderFourByFive() {
              throw new Error("the paid call must not run");
            },
          },
          async uploadMedia() {},
          async readMedia() {
            return { bytes: new Uint8Array(), contentType: "image/png" };
          },
          async fetchImageBytes() {
            return { bytes: new Uint8Array(), contentType: "image/png" };
          },
          async invokePixels() {
            return {};
          },
        },
        { orgId: orgA.id, jobId: brokenJob.id, creativeId: createdBatch.draft.id },
        { rethrowOnError: true },
      ),
    ).rejects.toThrow("database unavailable");
    expect((await store.listCreatives(orgA.id, createdBatch.batch.id))[0]?.productionState).toBe("failed");
    // A second delivery finds nothing to claim, so the job is settled.
    expect(await store.claimRenderJob(orgA.id, brokenJob.id)).toBe(false);

    // A key that fal.ai refuses fails the job and not the run: no alarm calls the operator for a workspace's key.
    let refusals = 0;
    const refusedJob = (await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id)) as RenderJobRecord;
    await expect(
      processRenderMessage(
        {
          store,
          falClient: {
            async renderFourByFive() {
              refusals += 1;
              throw new FalKeyRefusedError(401);
            },
          },
          async uploadMedia() {},
          async readMedia() {
            return { bytes: new Uint8Array([1]), contentType: "image/png" };
          },
          async fetchImageBytes() {
            return { bytes: new Uint8Array(), contentType: "image/png" };
          },
          async invokePixels() {
            return {};
          },
        },
        { orgId: orgA.id, jobId: refusedJob.id, creativeId: createdBatch.draft.id },
        { rethrowOnError: true },
      ),
    ).resolves.toBeUndefined();
    expect(refusals).toBe(1);
    expect(await store.claimRenderJob(orgA.id, refusedJob.id)).toBe(false);
    expect((await store.listCreatives(orgA.id, createdBatch.batch.id))[0]?.productionState).toBe("failed");

    // A brief that fal.ai's content check refuses also fails the job and not the run, with a reason the writer can act on.
    const moderatedJob = (await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id)) as RenderJobRecord;
    await expect(
      processRenderMessage(
        {
          store,
          falClient: {
            async renderFourByFive() {
              throw new FalContentRefusedError();
            },
          },
          async uploadMedia() {},
          async readMedia() {
            return { bytes: new Uint8Array([1]), contentType: "image/png" };
          },
          async fetchImageBytes() {
            return { bytes: new Uint8Array(), contentType: "image/png" };
          },
          async invokePixels() {
            return {};
          },
        },
        { orgId: orgA.id, jobId: moderatedJob.id, creativeId: createdBatch.draft.id },
        { rethrowOnError: true },
      ),
    ).resolves.toBeUndefined();
    expect((await store.listCreatives(orgA.id, createdBatch.batch.id))[0]?.productionState).toBe("failed");
    const refusedAudit = (await store.listAuditEvents(orgA.id, 500)).find(
      (e) => e.action === "creative.render_failed" && (e.metadata as { jobId?: string }).jobId === moderatedJob.id,
    );
    expect((refusedAudit?.metadata as { reason?: string }).reason).toContain("content check refused this render");
    // The ad itself carries the reason, through the API the app reads, and a new render clears it.
    const listedRes = await app.request(`https://api.example.test/v1/orgs/${orgA.id}/creatives?batchId=${createdBatch.batch.id}`, {
      headers: { authorization: "Bearer org-a" },
    });
    const listed = (await listedRes.json()) as { creatives: Array<{ id: string; failureReason?: string | null }> };
    expect(listed.creatives.find((c) => c.id === createdBatch.draft.id)?.failureReason).toContain("content check refused this render");
    await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id);
    expect((await store.listCreatives(orgA.id, createdBatch.batch.id)).find((c) => c.id === createdBatch.draft.id)?.failureReason).toBeNull();
    // A render that ends well after an overlapping attempt failed clears the reason too.
    const overlapJob = (await store.queueRenderJob(orgA.id, "user-a", createdBatch.draft.id)) as RenderJobRecord;
    await store.failRenderJob(orgA.id, overlapJob.id, createdBatch.draft.id, "The image model's content check refused this render.");
    await store.completeRenderJob(orgA.id, overlapJob.id, createdBatch.draft.id, "media/overlap.png", [], "pass");
    const afterOverlap = (await store.listCreatives(orgA.id, createdBatch.batch.id)).find((c) => c.id === createdBatch.draft.id);
    expect(afterOverlap?.productionState).toBe("review_ready");
    expect(afterOverlap?.failureReason).toBeNull();

    // Deletion propagates to S3 and search_outbox delete
    const delRefRes = await app.request(
      `https://api.example.test/v1/orgs/${orgA.id}/brands/${brandA.id}/references/${reference.id}`,
      { method: "DELETE", headers: { authorization: "Bearer org-a" } },
    );
    expect(delRefRes.status).toBe(200);
    expect(deletedKeys).toContain(reference.mediaKey);

    await processSearchOutboxForOrg(
      {
        store,
        sink: {
          async upsertDocument(_idx, docId, body) {
            indexedDocs.set(docId, body);
          },
          async deleteDocument(_idx, docId) {
            indexedDocs.delete(docId);
          },
        },
      },
      orgA.id,
    );
    expect(indexedDocs.has(buildSearchDocId({ orgId: orgA.id, entityType: "visual_reference", entityId: reference.id }))).toBe(false);
  });

  it("verifies Phase 10 migration SQL defines RLS, status index, and prerequisites", () => {
    const sqlText = readFileSync(
      path.resolve(__dirname, "db/migrations/0004_phase10_refs_and_outbox.sql"),
      "utf8",
    );
    expect(sqlText).toContain("Prerequisites:");
    expect(sqlText).toContain("ALTER TABLE visual_references FORCE ROW LEVEL SECURITY;");
    expect(sqlText).toContain("ALTER TABLE search_outbox FORCE ROW LEVEL SECURITY;");
    expect(sqlText).toContain("idx_visual_references_org_status");
    expect(sqlText).toContain("GRANT SELECT, INSERT, UPDATE, DELETE ON visual_references, search_outbox TO papa_app;");
  });

  // Ways this can fail, written before the code: a link used by another email; a link used twice; a link used after it
  // ends or is switched off; an Admin who makes an Owner or removes one; a Member who invites; a person of another
  // workspace who lists, invites or removes; the last Owner who leaves or is demoted; a removed person who still gets in, or who comes back with an older open link; a role that changes between the check and the write;
  // a token or its hash returned by a list; an unverified email accepted.
  // Ways an upload by an AI can fail: a read-only grant uploads; the check runs with no file sent; the file is not
  // an image, or not of the declared type; the pixel service or the storage is down or absent; the reference is in
  // another workspace; a storage fault is reported as "no file"; the upload address is used again after the check; an image is checked twice; a rejected
  // file stays in storage; a record stays when its upload address could not be made.
  it("lets an AI upload a product photo or a logo over MCP, and verifies the real bytes", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("sub-owner", "owner@example.test", { name: "Upload Studio", slug: "upload-studio" });
    const other = await store.createOrg("sub-other", "other@example.test", { name: "Other Studio", slug: "other-studio" });
    const brand = await store.createBrand(org.id, "sub-owner", { name: "Cold Brew", slug: "cold-brew" });
    const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const objects = new Map<string, Uint8Array>();
    let pixelsDown = false;
    let presignDown = false;
    let storageDown = false;
    const storage = {
      presignDownload: async (key: string) => `https://media.example.test/get/${key}`,
      presignUpload: async (key: string) => {
        if (presignDown) throw new Error("down");
        return `https://media.example.test/put/${key}`;
      },
      sealUpload: async (from: string, to: string) => {
        if (storageDown) throw new Error("AccessDenied");
        const bytes = objects.get(from);
        if (bytes) objects.set(to, bytes);
        return Boolean(bytes);
      },
      deleteMediaKeys: async (keys: string[]) => keys.forEach((k) => objects.delete(k)),
    };
    // What a client does with the upload address.
    const put = (uploadUrl: string, bytes: Uint8Array) => objects.set(uploadUrl.replace("https://media.example.test/put/", ""), bytes);
    const production = {
      store,
      parallelClient: { search: async () => ({ query: "", results: [] }) },
      exportStorage: storage,
      // Like the real service, it reads the stored bytes of the key it is given.
      invokePixels: async (payload: Record<string, unknown>) => {
        if (pixelsDown) throw new Error("down");
        const bytes = objects.get(String(payload.key));
        return bytes && bytes[0] === 0x89 && bytes[1] === 0x50 ? { ok: true, width: 800, height: 1000, format: "PNG" } : { ok: false };
      },
    } as unknown as ProductionDeps;
    const ctx = (orgId: string, scopeMode: string, deps: ProductionDeps = production) => ({
      orgId,
      actorSub: orgId === org.id ? "sub-owner" : "sub-other",
      grantId: "grant-1",
      scopeMode,
      store,
      production: deps,
    });
    type Ref = { id: string; status: string; mediaKey: string; width?: number; height?: number };
    const tool = async (name: string, args: Record<string, unknown>, c = ctx(org.id, "owner_equivalent")) => {
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, c);
      return mcpAnswer<{ reference: Ref; uploadUrl?: string; expiresInSeconds?: number }>(res.body);
    };
    const logo = { brandId: brand.id, kind: "logo", label: "Logo, light", contentType: "image/png" };
    const count = async () => (await store.listVisualReferences(org.id, brand.id)).length;

    // No record is made when the caller may not write, or when no upload address can be given.
    expect((await tool("visual_reference_create", logo, ctx(org.id, "read_only"))).error?.code).toBe("forbidden");
    const noStorage = { ...production, exportStorage: undefined } as unknown as ProductionDeps;
    expect((await tool("visual_reference_create", logo, ctx(org.id, "owner_equivalent", noStorage))).error?.code).toBe("unavailable");
    presignDown = true;
    expect((await tool("visual_reference_create", logo)).error?.code).toBe("unavailable");
    presignDown = false;
    expect(await count()).toBe(0);

    const made = await tool("visual_reference_create", logo);
    expect(made.data?.reference.status).toBe("pending_upload");
    expect(made.data?.expiresInSeconds).toBe(300);
    const refId = made.data!.reference.id;
    const uploadKey = made.data!.reference.mediaKey;

    // The check needs a file, a writer of this workspace, and the pixel service.
    const early = await tool("visual_reference_verify", { refId });
    expect(early.error?.code).toBe("refused");
    expect(early.error?.message).toMatch(/No file was found/);
    put(made.data!.uploadUrl!, PNG);
    expect((await tool("visual_reference_verify", { refId }, ctx(org.id, "read_only"))).error?.code).toBe("forbidden");
    expect((await tool("visual_reference_verify", { refId }, ctx(other.id, "owner_equivalent"))).error?.code).toBe("invalid_arguments");
    const noPixels = { ...production, invokePixels: undefined } as unknown as ProductionDeps;
    expect((await tool("visual_reference_verify", { refId }, ctx(org.id, "owner_equivalent", noPixels))).error?.code).toBe("unavailable");
    pixelsDown = true;
    expect((await tool("visual_reference_verify", { refId })).error?.code).toBe("unavailable");
    pixelsDown = false;
    // A storage fault is not "no file": the caller must retry, not upload again.
    storageDown = true;
    expect((await tool("visual_reference_verify", { refId })).error?.message).toMatch(/please retry/);
    storageDown = false;
    expect((await store.getVisualReference(org.id, refId))?.status).toBe("pending_upload");
    expect([...objects.keys()]).toEqual([uploadKey]);

    const ok = await tool("visual_reference_verify", { refId });
    expect(ok.data?.reference).toMatchObject({ status: "verified", width: 800, height: 1000 });
    // The verified image has a new key. The upload address cannot reach it, and the uploaded copy is gone.
    const sealedKey = ok.data!.reference.mediaKey;
    expect(sealedKey).not.toBe(uploadKey);
    expect([...objects.keys()]).toEqual([sealedKey]);
    put(made.data!.uploadUrl!, new TextEncoder().encode("swapped after the check"));
    expect(objects.get(sealedKey)).toEqual(PNG);
    // An image is checked once: a second check cannot bring the swapped file in.
    expect((await tool("visual_reference_verify", { refId })).error?.message).toMatch(/checked before/);
    expect((await store.getVisualReference(org.id, refId))?.mediaKey).toBe(sealedKey);

    // A file that is not an image is rejected, and no copy of it stays.
    objects.clear();
    const second = await tool("visual_reference_create", { ...logo, label: "Logo, dark" });
    put(second.data!.uploadUrl!, new TextEncoder().encode("<script>alert(1)</script>"));
    expect((await tool("visual_reference_verify", { refId: second.data!.reference.id })).data?.reference.status).toBe("rejected");
    expect(objects.size).toBe(0);

    // A real PNG that was declared as a JPEG is rejected: the declared type is what the image model is told.
    const third = await tool("visual_reference_create", { ...logo, label: "Logo, wrong type", contentType: "image/jpeg" });
    put(third.data!.uploadUrl!, PNG);
    expect((await tool("visual_reference_verify", { refId: third.data!.reference.id })).data?.reference.status).toBe("rejected");
    expect(objects.size).toBe(0);
  });

  // Ways an import can fail: a read-only grant imports; the address is refused or cannot be fetched; the file is not
  // an image; a product photo is too small for a true pack; the storage is down; a failed import leaves a record.
  it("lets an AI import a product photo or a logo from the brand's page over MCP, and checks it as an upload", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("sub-owner", "owner@example.test", { name: "Import Studio", slug: "import-studio" });
    const brand = await store.createBrand(org.id, "sub-owner", { name: "Cold Brew", slug: "cold-brew" });
    const product = (await store.createProduct(org.id, "sub-owner", { brandId: brand.id, name: "Can", slug: "can", summary: "" }))!;
    const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const objects = new Map<string, Uint8Array>();
    let size = { width: 1200, height: 1500 };
    let writeDown = false;
    const storage = {
      presignDownload: async (key: string) => `https://media.example.test/get/${key}`,
      writeArtifact: async (key: string, body: Uint8Array) => {
        if (writeDown) throw new Error("down");
        objects.set(key, body);
      },
      sealUpload: async (from: string, to: string) => {
        const bytes = objects.get(from);
        if (bytes) objects.set(to, bytes);
        return Boolean(bytes);
      },
      deleteMediaKeys: async (keys: string[]) => keys.forEach((k) => objects.delete(k)),
    };
    const production = {
      store,
      parallelClient: { search: async () => ({ query: "", results: [] }) },
      exportStorage: storage,
      invokePixels: async (payload: Record<string, unknown>) => {
        const bytes = objects.get(String(payload.key));
        return bytes && bytes[0] === 0x89 && bytes[1] === 0x50 ? { ok: true, ...size, format: "PNG" } : { ok: false };
      },
    } as unknown as ProductionDeps;
    let served: { bytes: Uint8Array; contentType: "image/png" } | Error = { bytes: PNG, contentType: "image/png" };
    const fetched: string[] = [];
    const fetchImage = async (url: string) => {
      fetched.push(url);
      if (served instanceof Error) throw served;
      return { ...served, finalUrl: url };
    };
    const ctx = (scopeMode: string) => ({ orgId: org.id, actorSub: "sub-owner", grantId: "grant-1", scopeMode, store, production, fetchImage });
    type Ref = { id: string; status: string; kind: string; mediaKey: string; width?: number; height?: number };
    const tool = async (args: Record<string, unknown>, c = ctx("owner_equivalent")) => {
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "visual_reference_import", arguments: args } }, c);
      return mcpAnswer<{ reference: Ref; sourceUrl: string }>(res.body);
    };
    const count = async () => (await store.listVisualReferences(org.id, brand.id)).length;
    const packshot = { brandId: brand.id, productId: product.id, kind: "product_lock", label: "Can packshot (brand site)", sourceUrl: "https://brand.example/can.png" };

    expect((await tool(packshot, ctx("read_only"))).error?.code).toBe("forbidden");
    expect((await tool({ ...packshot, sourceUrl: "not an address" })).error?.code).toBe("invalid_arguments");
    // A product photo must name its product, or it could serve no product.
    expect((await tool({ ...packshot, productId: undefined })).error?.code).toBe("invalid_arguments");
    expect(fetched).toEqual([]);

    // A good image becomes a verified product photo in one call, with no upload address and no second step.
    const ok = await tool(packshot);
    expect(ok.data?.reference).toMatchObject({ status: "verified", kind: "product_lock", width: 1200, height: 1500 });
    expect(ok.data?.sourceUrl).toBe("https://brand.example/can.png");
    expect([...objects.keys()]).toEqual([ok.data!.reference.mediaKey]);
    expect(await count()).toBe(1);

    // Every refusal leaves no record and no file behind.
    served = new ImportRefusedError("not_public", "sourceUrl points to a private address.");
    const refused = await tool(packshot);
    expect(refused.error?.code).toBe("refused");
    expect(refused.error?.message).toMatch(/private address/);
    served = { bytes: new TextEncoder().encode("<html>"), contentType: "image/png" };
    expect((await tool(packshot)).error?.message).toMatch(/not a sound PNG, JPEG or WebP/);
    served = { bytes: PNG, contentType: "image/png" };
    size = { width: 600, height: 900 };
    const small = await tool(packshot);
    expect(small.error?.message).toMatch(/600 x 900; a product photo needs at least 800 pixels/);
    // A logo may be smaller than a product photo.
    const logo = await tool({ brandId: brand.id, kind: "logo", label: "Logo (brand site)", sourceUrl: "https://brand.example/logo.png" });
    expect(logo.data?.reference.status).toBe("verified");
    writeDown = true;
    expect((await tool(packshot)).error?.code).toBe("unavailable");
    writeDown = false;
    expect(await count()).toBe(2);
    expect(objects.size).toBe(2);
  });

  // Ways the invite email can fail: the mail service is down (the link must still work); a workspace is used to send
  // bulk mail; a workspace name carries markup or a line break into the mail; a Member triggers mail; the link in the
  // mail points at another host.
  // Ways a campaign can go wrong, written before the code:
  // 1. a campaign for a product of another brand, or of another workspace;
  // 2. a brief put in a campaign of another product, another workspace, or an archived campaign;
  // 3. a brief with a campaign that does not fit is half made (a brief row with no campaign);
  // 4. a person outside the workspace reads or changes a campaign;
  // 5. an update with nothing in it, or with a market Papa. does not know;
  // 6. an archived campaign loses its briefs; 7. the workspace export leaves campaigns out.
  it("keeps campaigns to one product and one market, and briefs to an active campaign", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      verifyToken: async (token) => ({ sub: `user-${token}`, scope: "papa/org" }),
      resolveVerifiedEmail: async (token) => `${token}@example.test`,
    });
    const call = async (method: string, path: string, token: string, body?: unknown) => {
      const res = await app.request(`https://api.example.test${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      // Each answer carries only some of these; a test reads the ones its request returns.
      type Body = { org: { id: string }; campaign: CampaignRecord; campaigns: CampaignRecord[]; batch: { campaignId: string | null }; error: string };
      return { status: res.status, body: (await res.json()) as Body };
    };
    const org = (await call("POST", "/v1/orgs", "a", { name: "Campaign Studio", slug: "campaign-studio" })).body.org;
    const other = (await call("POST", "/v1/orgs", "b", { name: "Other Studio", slug: "other-studio" })).body.org;
    const brand = await store.createBrand(org.id, "user-a", { name: "Cold Brew", slug: "cold-brew" });
    const brand2 = await store.createBrand(org.id, "user-a", { name: "Oat Bar", slug: "oat-bar" });
    const product = (await store.createProduct(org.id, "user-a", { brandId: brand.id, name: "Bottle", slug: "bottle", summary: "" }))!;
    const product2 = (await store.createProduct(org.id, "user-a", { brandId: brand.id, name: "Can", slug: "can", summary: "" }))!;
    const otherBrand = await store.createBrand(other.id, "user-b", { name: "Tea", slug: "tea" });
    const otherProduct = (await store.createProduct(other.id, "user-b", { brandId: otherBrand.id, name: "Tin", slug: "tin", summary: "" }))!;
    const base = `/v1/orgs/${org.id}`;
    const input = { brandId: brand.id, productId: product.id, name: "Summer launch", targetMarket: "SG" };

    // 1.
    expect((await call("POST", `${base}/campaigns`, "a", { ...input, brandId: brand2.id })).status).toBe(404);
    expect((await call("POST", `${base}/campaigns`, "a", { ...input, productId: otherProduct.id })).status).toBe(404);
    expect((await call("POST", `${base}/campaigns`, "a", { ...input, targetMarket: "FR" })).status).toBe(400);
    const made = await call("POST", `${base}/campaigns`, "a", input);
    expect(made.status).toBe(201);
    const campaign = made.body.campaign;
    expect(campaign).toMatchObject({ name: "Summer launch", targetMarket: "SG", status: "active", productId: product.id });
    const otherCampaign = (await store.createCampaign(other.id, "user-b", {
      brandId: otherBrand.id,
      productId: otherProduct.id,
      name: "Tea time",
      targetMarket: "GB",
    })) as CampaignRecord;

    // 4.
    expect((await call("GET", `${base}/campaigns`, "b")).status).toBe(403);
    expect((await call("POST", `${base}/campaigns`, "b", input)).status).toBe(403);
    expect((await call("PATCH", `${base}/campaigns/${campaign.id}`, "b", { name: "Taken" })).status).toBe(403);
    expect((await call("PATCH", `${base}/campaigns/${otherCampaign.id}`, "a", { name: "Taken" })).status).toBe(404);
    expect((await call("GET", `${base}/campaigns`, "a")).body.campaigns.map((c: { id: string }) => c.id)).toEqual([campaign.id]);
    expect((await call("GET", `${base}/campaigns?brandId=${brand2.id}`, "a")).body.campaigns).toEqual([]);

    // A request sent again with the same id makes one campaign. Another workspace's id is not answered.
    const twiceId = "11111111-1111-4111-8111-111111111111";
    const once = await call("POST", `${base}/campaigns`, "a", { ...input, id: twiceId, name: "Sent twice" });
    const twice = await call("POST", `${base}/campaigns`, "a", { ...input, id: twiceId, name: "Sent twice" });
    expect([once.status, twice.status, twice.body.campaign.id]).toEqual([201, 201, twiceId]);
    expect((await store.listCampaigns(org.id)).filter((c) => c.name === "Sent twice").length).toBe(1);
    const taken = await call("POST", `${base}/campaigns`, "a", { ...input, id: otherCampaign.id });
    expect([taken.status, taken.body.error]).toEqual([409, "campaign_id_taken"]);
    expect((await store.listCampaigns(other.id)).map((c) => c.name)).toEqual(["Tea time"]);

    // 2 and 3.
    const brief = { brandId: brand.id, productId: product.id, treatment: "wild", title: "Ice", prompt: "A bottle on wet stone with ice" };
    const inCampaign = await call("POST", `${base}/batches`, "a", { ...brief, campaignId: campaign.id });
    expect(inCampaign.status).toBe(201);
    expect(inCampaign.body.batch.campaignId).toBe(campaign.id);
    expect((await call("POST", `${base}/batches`, "a", brief)).body.batch.campaignId).toBeNull();
    for (const wrong of [
      { ...brief, productId: product2.id, campaignId: campaign.id },
      { ...brief, campaignId: otherCampaign.id },
      { ...brief, campaignId: "not-a-uuid" },
    ]) {
      const res = await call("POST", `${base}/batches`, "a", wrong);
      expect([res.status, res.body.error]).toEqual(wrong.campaignId === "not-a-uuid" ? [400, "invalid_request"] : [404, "campaign_not_found"]);
    }
    expect((await store.listBatches(org.id)).length).toBe(2);

    // 5.
    expect((await call("PATCH", `${base}/campaigns/${campaign.id}`, "a", {})).status).toBe(400);
    expect((await call("PATCH", `${base}/campaigns/${campaign.id}`, "a", { targetMarket: "FR" })).status).toBe(400);
    const renamed = await call("PATCH", `${base}/campaigns/${campaign.id}`, "a", { name: "Summer launch 2", targetMarket: "AU" });
    expect(renamed.body.campaign).toMatchObject({ name: "Summer launch 2", targetMarket: "AU", status: "active" });

    // 6. Archived: no new brief, the old brief stays, and it can be made active again.
    expect((await call("PATCH", `${base}/campaigns/${campaign.id}`, "a", { status: "archived" })).body.campaign.status).toBe("archived");
    expect((await call("POST", `${base}/batches`, "a", { ...brief, campaignId: campaign.id })).body.error).toBe("campaign_not_found");
    expect((await store.listBatches(org.id)).filter((b) => b.campaignId === campaign.id).length).toBe(1);
    await call("PATCH", `${base}/campaigns/${campaign.id}`, "a", { status: "active" });
    expect((await call("POST", `${base}/batches`, "a", { ...brief, campaignId: campaign.id })).status).toBe(201);

    // The same rules over MCP: a read-only grant cannot write, and a brief takes only a fitting campaign.
    const tool = async (name: string, args: Record<string, unknown>, scopeMode = "owner_equivalent") => {
      const ctx = { orgId: org.id, actorSub: "user-a", grantId: "grant-1", scopeMode, store, production: { store } as unknown as ProductionDeps };
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx);
      type Data = { campaign: CampaignRecord; campaigns: CampaignRecord[]; batch: { campaignId: string | null }; rulesVersion: string };
      return mcpAnswer<Data>(res.body);
    };
    const mcpInput = { ...input, name: "From an AI", targetMarket: "GB" };
    expect((await tool("campaign_create", mcpInput, "read_only")).error?.code).toBe("forbidden");
    expect((await tool("campaign_update", { campaignId: campaign.id, name: "Taken" }, "read_only")).error?.code).toBe("forbidden");
    expect((await tool("campaign_create", { ...mcpInput, productId: otherProduct.id })).error?.code).toBe("invalid_arguments");
    expect((await tool("campaign_update", { campaignId: otherCampaign.id, name: "Taken" })).error?.code).toBe("invalid_arguments");
    expect((await tool("campaign_update", { campaignId: campaign.id })).error?.code).toBe("invalid_arguments");
    const viaMcp = (await tool("campaign_create", mcpInput)).data!.campaign;
    expect(viaMcp).toMatchObject({ name: "From an AI", targetMarket: "GB", status: "active" });
    expect((await tool("campaign_list", {}, "read_only")).data!.campaigns.map((c) => c.id).sort()).toEqual([campaign.id, twiceId, viaMcp.id].sort());
    const { rulesVersion } = (await tool("rules_get", {})).data!;
    const mcpBrief = { ...brief, rulesVersion };
    expect((await tool("batch_create", { ...mcpBrief, campaignId: viaMcp.id })).data!.batch.campaignId).toBe(viaMcp.id);
    expect((await tool("batch_create", { ...mcpBrief, campaignId: otherCampaign.id })).error?.message).toMatch(/Campaign not found/);
    expect((await tool("campaign_update", { campaignId: viaMcp.id, status: "archived" })).data!.campaign.status).toBe("archived");
    expect((await tool("batch_create", { ...mcpBrief, campaignId: viaMcp.id })).error?.message).toMatch(/Campaign not found/);

    // 7.
    const snapshot = (await store.buildExportBundle(org.id, "org_snapshot", null)) as unknown as { campaigns: Array<{ id: string }> };
    expect(snapshot.campaigns.map((c) => c.id).sort()).toEqual([campaign.id, twiceId, viaMcp.id].sort());
    expect((await store.listAuditEvents(org.id)).filter((e) => e.action.startsWith("campaign.")).length).toBe(7);

    const migration = readFileSync(path.join(__dirname, "db/migrations/0009_campaigns.sql"), "utf8");
    expect(migration).toContain("ALTER TABLE campaigns FORCE ROW LEVEL SECURITY");
    expect(migration).toContain("FOREIGN KEY (org_id, brand_id, product_id, campaign_id) REFERENCES campaigns (org_id, brand_id, product_id, id)");
    expect(migration).toContain("FOREIGN KEY (org_id, brand_id, product_id) REFERENCES brand_products (org_id, brand_id, id)");
  });

  it("saves each point of an ask for changes, for the workspace, a review link and an AI", async () => {
    // Ways this can fail, written before the code:
    // 1. Points arrive with an approval, so "approved" carries a list of faults.
    // 2. A kind that does not exist, the same kind twice, or more than 8 points is saved.
    // 3. A point is saved on an ad of another workspace, or read or resolved from another workspace.
    // 4. A review link saves points on an ad outside its brief, on a stale image, or when it is view-only.
    // 5. A read-only AI resolves a point; a signed-in outsider reads or resolves one.
    // 6. The decision is saved and its points are not (or the reverse).
    // 7. The points are missing from Activity, from the download, or stay after the workspace is deleted.
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      verifyToken: async (token) => ({ sub: `user-${token}`, scope: "papa/org" }),
      resolveVerifiedEmail: async (token) => `${token}@example.test`,
    });
    type Body = { org: { id: string }; changeRequests: ChangeRequestRecord[]; changeRequest: ChangeRequestRecord; token: string; error: string; creative: { approvalState: string } };
    const call = async (method: string, path: string, token: string | null, body?: unknown) => {
      const res = await app.request(`https://api.example.test${path}`, {
        method,
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Body };
    };
    const org = (await call("POST", "/v1/orgs", "a", { name: "Change Studio", slug: "change-studio" })).body.org;
    const other = (await call("POST", "/v1/orgs", "b", { name: "Other Change", slug: "other-change" })).body.org;
    const seed = async (orgId: string, sub: string) => {
      const brand = await store.createBrand(orgId, sub, { name: "Cold Brew", slug: "cold-brew" });
      const product = (await store.createProduct(orgId, sub, { brandId: brand.id, name: "Bottle", slug: "bottle", summary: "" }))!;
      const brief = { brandId: brand.id, productId: product.id, treatment: "wild" as const, title: "Brief", prompt: "A bottle on stone", verifiedFactIds: [] };
      const first = (await store.createBatch(orgId, sub, brief)) as CreatedBatch;
      const second = (await store.createBatch(orgId, sub, { ...brief, title: "Second brief" })) as CreatedBatch;
      for (const made of [first, second]) {
        const job = (await store.queueRenderJob(orgId, sub, made.draft.id)) as RenderJobRecord;
        await store.completeRenderJob(orgId, job.id, made.draft.id, `obj/${made.draft.id}.png`, [], "pass");
      }
      return { first, second };
    };
    const mine = await seed(org.id, "user-a");
    const theirs = await seed(other.id, "user-b");
    const base = `/v1/orgs/${org.id}`;
    const draft = mine.first.draft;
    const approval = `${base}/creatives/${draft.id}/approval`;
    const points = [{ category: "lighting", note: "Too dark on the label." }, { category: "headline" }];

    // 1. and 2.
    expect((await call("POST", approval, "a", { approvalState: "approved", reviewedMediaKey: `obj/${draft.id}.png`, changes: points })).status).toBe(400);
    expect((await call("POST", approval, "a", { approvalState: "changes_requested", changes: [{ category: "price" }] })).status).toBe(400);
    expect((await call("POST", approval, "a", { approvalState: "changes_requested", changes: [points[1], points[1]] })).status).toBe(400);
    const nine = Array.from({ length: 9 }, () => ({ category: "colour" }));
    expect((await call("POST", approval, "a", { approvalState: "changes_requested", changes: nine })).status).toBe(400);
    // 6. A refused request saves nothing, not the decision either.
    expect(await store.listChangeRequests(org.id)).toEqual([]);
    expect((await store.listCreatives(org.id, mine.first.batch.id))[0]!.approvalState).toBe("pending");

    // Points that name an image the ad no longer shows are refused, and nothing is saved.
    const unseen = await call("POST", approval, "a", { approvalState: "changes_requested", reviewedMediaKey: "obj/old.png", changes: points });
    expect([unseen.status, unseen.body.error]).toEqual([409, "stale_image"]);
    expect(await store.listChangeRequests(org.id)).toEqual([]);
    const asked = await call("POST", approval, "a", { approvalState: "changes_requested", note: "Two points.", reviewedMediaKey: `obj/${draft.id}.png`, changes: points });
    expect([asked.status, asked.body.creative.approvalState]).toEqual([200, "changes_requested"]);
    const listed = (await call("GET", `${base}/change-requests?creativeId=${draft.id}`, "a")).body.changeRequests;
    expect(listed.map((r) => [r.category, r.note, r.status, r.source, r.actor, r.mediaKey]).sort()).toEqual([
      ["headline", null, "open", "workspace", "user-a", `obj/${draft.id}.png`],
      ["lighting", "Too dark on the label.", "open", "workspace", "user-a", `obj/${draft.id}.png`],
    ]);
    // An ask with no points still works, as before.
    expect((await call("POST", approval, "a", { approvalState: "changes_requested", note: "Plain." })).status).toBe(200);
    expect((await store.listChangeRequests(org.id)).length).toBe(2);

    // 3. Another workspace: no save, no read, no resolve.
    const theirDraft = theirs.first.draft;
    expect((await call("POST", `${base}/creatives/${theirDraft.id}/approval`, "a", { approvalState: "changes_requested", changes: points })).status).toBe(404);
    expect(await store.listChangeRequests(other.id)).toEqual([]);
    expect((await call("GET", `${base}/change-requests?creativeId=${theirDraft.id}`, "a")).body.changeRequests).toEqual([]);
    expect((await call("GET", `/v1/orgs/${other.id}/change-requests`, "a")).status).toBe(403);
    expect((await call("PATCH", `/v1/orgs/${other.id}/change-requests/${listed[0]!.id}`, "b", { status: "done" })).status).toBe(404);
    expect((await call("GET", `${base}/change-requests?batchId=not-a-uuid`, "a")).status).toBe(400);
    expect((await call("GET", `${base}/change-requests?batchId=${mine.second.batch.id}`, "a")).body.changeRequests).toEqual([]);
    expect((await call("GET", `${base}/change-requests?batchId=${mine.first.batch.id}`, "a")).body.changeRequests.length).toBe(2);

    // 4. A review link.
    const version = (mediaKey: string) => createHash("sha256").update(mediaKey).digest("hex").slice(0, 32);
    const link = (await call("POST", `${base}/shares`, "a", { batchId: mine.first.batch.id, label: "Client round 1" })).body.token;
    const viewOnly = (await call("POST", `${base}/shares`, "a", { batchId: mine.first.batch.id, label: "View", canApprove: false })).body.token;
    const decision = { decision: "changes_requested", imageVersion: version(`obj/${draft.id}.png`), changes: [{ category: "brand_fit", note: "Not our tone." }] };
    expect((await call("POST", `/r/${viewOnly}/creatives/${draft.id}/decision`, null, decision)).status).toBe(403);
    expect((await call("POST", `/r/${link}/creatives/${mine.second.draft.id}/decision`, null, { ...decision, imageVersion: version(`obj/${mine.second.draft.id}.png`) })).status).toBe(404);
    expect((await call("POST", `/r/${link}/creatives/${draft.id}/decision`, null, { ...decision, imageVersion: "0".repeat(32) })).status).toBe(409);
    expect((await call("POST", `/r/${link}/creatives/${draft.id}/decision`, null, { ...decision, decision: "approved" })).status).toBe(400);
    expect((await store.listChangeRequests(org.id)).length).toBe(2);
    expect((await call("POST", `/r/${link}/creatives/${draft.id}/decision`, null, decision)).status).toBe(200);
    const fromClient = (await store.listChangeRequests(org.id))[0]!;
    expect(fromClient).toMatchObject({ category: "brand_fit", note: "Not our tone.", source: "review_link", actor: "Client round 1", status: "open" });

    // 5. Resolve: an outsider and a read-only AI cannot; a Member and an AI with write access can.
    const one = `${base}/change-requests/${fromClient.id}`;
    expect((await call("PATCH", one, "b", { status: "done" })).status).toBe(403);
    expect((await call("PATCH", one, "a", { status: "fixed" })).status).toBe(400);
    expect((await call("PATCH", `${base}/change-requests/${randomUUID()}`, "a", { status: "done" })).status).toBe(404);
    const done = (await call("PATCH", one, "a", { status: "done" })).body.changeRequest;
    expect([done.status, done.resolvedBy, typeof done.resolvedAt]).toEqual(["done", "user-a", "string"]);
    const tool = async (name: string, args: Record<string, unknown>, scopeMode = "owner_equivalent", orgId = org.id) => {
      const ctx = { orgId, actorSub: orgId === org.id ? "user-a" : "user-b", grantId: "grant-1", scopeMode, store, production: { store } as unknown as ProductionDeps };
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx);
      type Data = { changeRequests: ChangeRequestRecord[]; changeRequest: ChangeRequestRecord };
      return mcpAnswer<Data>(res.body);
    };
    expect((await tool("change_request_resolve", { changeRequestId: fromClient.id, status: "open" }, "read_only")).error?.code).toBe("forbidden");
    expect((await tool("change_request_resolve", { changeRequestId: fromClient.id, status: "open" }, "owner_equivalent", other.id)).error?.code).toBe("invalid_arguments");
    expect((await tool("change_requests_list", { batchId: "x" })).error?.code).toBe("invalid_arguments");
    expect((await tool("change_requests_list", {}, "read_only", other.id)).data!.changeRequests).toEqual([]);
    const reopened = (await tool("change_request_resolve", { changeRequestId: fromClient.id, status: "open" })).data!.changeRequest;
    expect([reopened.status, reopened.resolvedBy, reopened.resolvedAt]).toEqual(["open", null, null]);
    expect((await tool("creative_set_approval", { creativeId: draft.id, approvalState: "approved", reviewedMediaKey: `obj/${draft.id}.png`, changes: points })).error?.code).toBe("invalid_arguments");
    expect((await tool("creative_set_approval", { creativeId: draft.id, approvalState: "changes_requested", changes: [{ category: "composition", note: "Bottle sits too low." }] })).error).toBeUndefined();
    const all = (await tool("change_requests_list", { creativeId: draft.id }, "read_only")).data!.changeRequests;
    expect(all.map((r) => r.category).sort()).toEqual(["brand_fit", "composition", "headline", "lighting"]);
    // The AI named no image, so the point names none.
    expect(all.find((r) => r.category === "composition")).toMatchObject({ source: "workspace", actor: "user-a", mediaKey: null });
    expect((await tool("creative_set_approval", { creativeId: draft.id, approvalState: "changes_requested", reviewedMediaKey: "obj/old.png", changes: [{ category: "colour" }] })).error?.code).toBe("refused");
    // An AI rejects on the person's word, with their reasons, and only an image it named.
    expect((await tool("creative_set_approval", { creativeId: draft.id, approvalState: "rejected", reviewedMediaKey: `obj/${draft.id}.png` }, "read_only")).error?.code).toBe("forbidden");
    expect((await tool("creative_set_approval", { creativeId: draft.id, approvalState: "approved", reviewedMediaKey: `obj/${draft.id}.png`, rejectKinds: ["label"] })).error?.code).toBe("invalid_arguments");
    expect((await tool("creative_set_approval", { creativeId: draft.id, approvalState: "rejected", rejectKinds: ["label"] })).error?.code).toBe("refused");
    const turnedDown = await tool("creative_set_approval", { creativeId: draft.id, approvalState: "rejected", reviewedMediaKey: `obj/${draft.id}.png`, rejectKinds: ["label", "words"], note: "Label is wrong." });
    expect((turnedDown.data as unknown as { creative: CreativeRecord }).creative).toMatchObject({ approvalState: "rejected", rejectKinds: ["label", "words"] });
    expect((await tool("creative_set_approval", { creativeId: draft.id, approvalState: "changes_requested", note: "Bottle sits too low." })).error).toBeUndefined();
    expect((await store.collectOrgMediaKeys(org.id)).filter((k) => k === `obj/${draft.id}.png`).length).toBe(1);

    // 7. Activity, the download, and deletion.
    const audit = await store.listAuditEvents(org.id);
    expect(audit.filter((e) => e.action === "change_request.create").length).toBe(3);
    expect(audit.filter((e) => e.action === "change_request.resolve").map((e) => e.outcome).sort()).toEqual(["done", "open"]);
    const snapshot = (await store.buildExportBundle(org.id, "org_snapshot", null)) as { changeRequests: ChangeRequestRecord[] };
    expect(snapshot.changeRequests.length).toBe(4);
    const pack = (await store.buildExportBundle(org.id, "batch_pack", mine.second.batch.id)) as { changeRequests: ChangeRequestRecord[] };
    expect(pack.changeRequests).toEqual([]);
    expect((await store.closeOrg(org.id, "user-a", "change-studio")).ok).toBe(true);
    expect((await store.beginOrgRemoval(org.id, "user-a", "change-studio")).ok).toBe(true);
    expect(await store.removeExpiredOrg(org.id)).toBe(true);
    expect(await store.listChangeRequests(org.id)).toEqual([]);

    // The database file: forced row rules, a same-workspace link to the ad, and the eight kinds.
    const migration = readFileSync(new URL("./db/migrations/0010_change_requests.sql", import.meta.url), "utf8");
    expect(migration).toContain("ALTER TABLE change_requests FORCE ROW LEVEL SECURITY");
    expect(migration).toContain("FOREIGN KEY (org_id, creative_id) REFERENCES creatives (org_id, id) ON DELETE CASCADE");
    for (const kind of ChangeCategorySchema.options) expect(migration).toContain(`'${kind}'`);
  });

  it("gives a draft one refinement round, keeps the image before it, and makes the new image from the revised brief", async () => {
    // Ways this can fail, written before the code:
    // 1. A round starts with no fal key, no product photo, no image yet, on a final, or while an image is being made.
    // 2. A second round is taken, or two requests at once both take the one round.
    // 3. Words are given for an ad with no words; nothing is given; the scene is too short.
    // 4. A change request of another ad, of another workspace, or one already done is named: the round must save nothing.
    // 5. The new image is made from the old scene or words, or the revised words reach the image model.
    // 6. The image before the round is deleted by the worker, or is missing from the workspace deletion.
    // 7. A final is made with the brief's words and not the approved draft's revised words.
    // 8. A Member's outsider, or a read-only AI, starts a round. An AI skips the house rules.
    // 9. The round is missing from Activity, or Activity holds the revised words.
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const enqueued: Array<{ orgId: string; jobId: string; creativeId: string }> = [];
    const refusedWords: string[] = [];
    const linkLives: Array<number | undefined> = [];
    const droppedMedia: string[] = [];
    const production = {
      store,
      // The pixel step refuses a headline it cannot place. Here: one that holds "###".
      invokePixels: async (payload: Record<string, unknown>) => {
        const placeable = !String(payload.headline).includes("###");
        if (!placeable) refusedWords.push(String(payload.headline));
        return { ok: true, placeable };
      },
      enqueueRender: async (msg: { orgId: string; jobId: string; creativeId: string }) => {
        enqueued.push(msg);
      },
      exportStorage: {
        async writeArtifact() {},
        async presignDownload(key: string, seconds?: number) {
          linkLives.push(seconds);
          return `https://s3.example.test/${key}?sig=presigned`;
        },
        async deleteMediaKeys(keys: string[]) {
          droppedMedia.push(...keys);
        },
      },
    };
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      enqueueRender: production.enqueueRender,
      invokePixels: production.invokePixels,
      exportStorage: production.exportStorage,
      verifyToken: async (token) => ({ sub: `user-${token}`, scope: "papa/org" }),
      resolveVerifiedEmail: async (token) => `${token}@example.test`,
    });
    type Body = { org: { id: string }; error: string; message: string; creative: CreativeRecord; job: { id: string }; url: string; mediaKey: string; expiresInSeconds: number };
    const call = async (method: string, path: string, token: string, body?: unknown) => {
      const res = await app.request(`https://api.example.test${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Body };
    };
    const org = (await call("POST", "/v1/orgs", "a", { name: "Refine Studio", slug: "refine-studio" })).body.org;
    const other = (await call("POST", "/v1/orgs", "b", { name: "Other Refine", slug: "other-refine" })).body.org;
    const brand = await store.createBrand(org.id, "user-a", { name: "Cold Brew", slug: "cold-brew" });
    const product = (await store.createProduct(org.id, "user-a", { brandId: brand.id, name: "Bottle", slug: "bottle", summary: "" }))!;
    const briefInput = { brandId: brand.id, productId: product.id, treatment: "headline" as const, title: "Brief", headline: "Steeped 18 hours.", subline: "Poured over ice.", prompt: "A bottle on wet black stone", verifiedFactIds: [] };
    const { batch, draft } = (await store.createBatch(org.id, "user-a", briefInput)) as CreatedBatch;
    const wild = (await store.createBatch(org.id, "user-a", { ...briefInput, treatment: "wild", headline: undefined, subline: undefined, title: "Wild" })) as CreatedBatch;
    const base = `/v1/orgs/${org.id}`;
    const refine = (id: string, body: unknown, token = "a") => call("POST", `${base}/creatives/${id}/refine`, token, body);
    const revised = { scene: "The bottle on pale sand in morning light", headline: "Brewed slow." , subline: "" };

    // The worker, with a fake image model, fake storage and fake pixel steps.
    const prompts: string[] = [];
    const composed: Record<string, unknown>[] = [];
    const deleted: string[] = [];
    const worker = {
      store,
      falClient: {
        async renderFourByFive(_key: string, req: { prompt: string; stage: "draft" | "final" }) {
          prompts.push(req.prompt);
          return { imageUrl: "https://cdn.example.test/x.png", width: 1024, height: 1280, stage: req.stage };
        },
      },
      fetchImageBytes: async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" }),
      uploadMedia: async () => {},
      readMedia: async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" }),
      deleteMedia: async (key: string) => {
        deleted.push(key);
      },
      invokePixels: async (payload: Record<string, unknown>) => {
        if (payload.action === "compose_s3") composed.push(payload);
        return { ok: true, passes_product_lock: true, placeable: true, copy_exact: true };
      },
    };
    const renderNext = async () => processRenderMessage(worker, enqueued.shift()!);
    const read = async (id: string) => (await store.listCreatives(org.id)).find((c) => c.id === id)!;

    // 1.
    expect((await refine(draft.id, revised)).body.error).toBe("byok_key_missing");
    await store.storeByokKey(org.id, "user-a", { provider: "fal", apiKey: "fal_key_1234567890" });
    expect((await refine(draft.id, revised)).body.error).toBe("product_photo_missing");
    const photo = (await store.createVisualReference(org.id, "user-a", { brandId: brand.id, productId: product.id, kind: "product_lock", label: "Bottle", contentType: "image/png" }))!;
    await store.verifyVisualReference(org.id, "user-a", photo.id, { width: 1024, height: 1280, aspectRatio: "4:5", status: "verified" });
    expect((await refine(draft.id, revised)).body.error).toBe("no_image");
    expect((await call("POST", `${base}/creatives/${draft.id}/render`, "a")).status).toBe(202);
    expect((await refine(draft.id, revised)).body.error).toBe("render_in_progress");
    await renderNext();
    const before = (await read(draft.id)).mediaKey!;
    expect(prompts[0]).toContain("A bottle on wet black stone");
    expect(composed[0]).toMatchObject({ headline: "Steeped 18 hours.", subline: "Poured over ice." });

    // 3. and 8.
    expect((await refine(draft.id, {})).status).toBe(400);
    expect((await refine(draft.id, { scene: "short" })).status).toBe(400);
    expect((await refine(draft.id, { headline: "x" })).status).toBe(400);
    expect((await refine(draft.id, revised, "b")).status).toBe(403);
    // Another workspace with its own key and photo still cannot reach this draft.
    await store.storeByokKey(other.id, "user-b", { provider: "fal", apiKey: "fal_key_other_123456" });
    const otherBrand = await store.createBrand(other.id, "user-b", { name: "Tea", slug: "tea" });
    const otherProduct = (await store.createProduct(other.id, "user-b", { brandId: otherBrand.id, name: "Tin", slug: "tin", summary: "" }))!;
    const otherPhoto = (await store.createVisualReference(other.id, "user-b", { brandId: otherBrand.id, productId: otherProduct.id, kind: "product_lock", label: "Tin", contentType: "image/png" }))!;
    await store.verifyVisualReference(other.id, "user-b", otherPhoto.id, { width: 1024, height: 1280, aspectRatio: "4:5", status: "verified" });
    const crossed = await call("POST", `/v1/orgs/${other.id}/creatives/${draft.id}/refine`, "b", revised);
    expect([crossed.status, crossed.body.error]).toEqual([404, "not_found"]);
    // Words the font cannot place are refused before the round is used.
    const unplaceable = await refine(draft.id, { headline: "Brewed ### slow." });
    expect([unplaceable.status, unplaceable.body.error, refusedWords]).toEqual([400, "copy_not_placeable", ["BREWED ### SLOW."]]);
    expect((await call("GET", `${base}/creatives/${draft.id}/media?version=oldest`, "a")).status).toBe(400);
    expect(await read(draft.id)).toMatchObject({ refinementRound: 0, refinedHeadline: null, mediaKey: before });

    // 4. Points are asked, one is marked done. A round that names a wrong one saves nothing.
    await store.setCreativeApproval(org.id, "user-a", draft.id, { approvalState: "changes_requested", changes: [{ category: "lighting" }, { category: "headline" }, { category: "colour" }] });
    const points = await store.listChangeRequests(org.id, { creativeId: draft.id });
    const [lighting, headline, colour] = ["lighting", "headline", "colour"].map((k) => points.find((r) => r.category === k)!);
    await store.resolveChangeRequest(org.id, "user-a", colour!.id, "done");
    for (const wrong of [colour!.id, randomUUID()]) {
      const refused = await refine(draft.id, { ...revised, changeRequestIds: [lighting!.id, wrong] });
      expect([refused.status, refused.body.error]).toEqual([400, "change_request_not_found"]);
    }
    expect(await read(draft.id)).toMatchObject({ refinementRound: 0, refinedScene: null, previousMediaKey: null, mediaKey: before });
    expect((await store.listChangeRequests(org.id, { creativeId: draft.id })).filter((r) => r.status === "open").length).toBe(2);
    expect(enqueued).toEqual([]);

    // The round. Two requests at once: one takes it.
    const both = await Promise.all([
      refine(draft.id, { ...revised, changeRequestIds: [lighting!.id, headline!.id] }),
      refine(draft.id, { ...revised, changeRequestIds: [lighting!.id, headline!.id] }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(enqueued.length).toBe(1);
    const round = both.find((r) => r.status === 202)!.body.creative;
    // The ask for changes was on the earlier image. The round ends that decision.
    expect(round).toMatchObject({ refinementRound: 1, refinedScene: revised.scene, refinedHeadline: "Brewed slow.", refinedSubline: "", previousMediaKey: before, productionState: "queued", approvalState: "pending", approvalNote: null });
    expect((await store.listChangeRequests(org.id, { creativeId: draft.id })).map((r) => r.status)).toEqual(["done", "done", "done"]);

    // While the new image is being made, no decision lands on the earlier one: it is about to go.
    for (const approvalState of ["approved", "changes_requested", "rejected"]) {
      const early = await call("POST", `${base}/creatives/${draft.id}/approval`, "a", { approvalState, reviewedMediaKey: before });
      expect([early.status, early.body.error]).toEqual([409, "stale_image"]);
    }

    // 5. and 6. The new image comes from the revised scene and words. The image before it stays.
    await renderNext();
    // A copy: the store hands back its own record, which later steps change.
    const after = { ...(await read(draft.id)) };
    expect(after.mediaKey).not.toBe(before);
    expect(after).toMatchObject({ previousMediaKey: before, approvalState: "pending", productionState: "review_ready" });
    expect(prompts[1]).toContain("The bottle on pale sand in morning light");
    expect(prompts[1]).not.toContain("wet black stone");
    expect(prompts[1]).not.toContain("Brewed slow.");
    expect(composed[1]!.headline).toBe("Brewed slow.");
    expect(composed[1]!.subline).toBeUndefined();
    expect(deleted).not.toContain(before);
    const current = await call("GET", `${base}/creatives/${draft.id}/media`, "a");
    const previous = await call("GET", `${base}/creatives/${draft.id}/media?version=previous`, "a");
    expect([current.body.mediaKey, previous.body.mediaKey]).toEqual([after.mediaKey, before]);
    // A browser's link lasts 60 seconds.
    expect([current.body.expiresInSeconds, previous.body.expiresInSeconds, ...linkLives.slice(-2)]).toEqual([60, 60, 60, 60]);
    expect((await call("GET", `${base}/creatives/${wild.draft.id}/media?version=previous`, "a")).status).toBe(404);
    expect((await store.collectOrgMediaKeys(org.id)).sort()).toEqual(expect.arrayContaining([before, after.mediaKey!]));

    // 2. The one round is used. A plain "make again" still works, keeps the revised brief and the image before the round.
    const second = await refine(draft.id, { scene: "Another scene for the bottle" });
    expect([second.status, second.body.error]).toEqual([409, "refinement_used"]);
    expect((await call("POST", `${base}/creatives/${draft.id}/render`, "a")).status).toBe(202);
    await renderNext();
    expect(prompts[2]).toContain("pale sand");
    expect(deleted).toContain(after.mediaKey);
    expect(deleted).not.toContain(before);
    expect((await read(draft.id)).previousMediaKey).toBe(before);

    // 7. The final takes the approved draft's revised words. A final cannot be refined.
    const shown = (await read(draft.id)).mediaKey!;
    await store.setCreativeApproval(org.id, "user-a", draft.id, { approvalState: "approved", reviewedMediaKey: shown });
    const promoted = await store.promoteToFinal(org.id, "user-a", draft.id);
    expect(promoted.ok).toBe(true);
    const finalId = promoted.ok ? promoted.finalCreative.id : "";
    expect((await refine(finalId, revised)).body.error).toBe("not_draft");
    expect((await call("POST", `${base}/creatives/${finalId}/render`, "a")).status).toBe(202);
    await renderNext();
    expect(composed.at(-1)).toMatchObject({ headline: "Brewed slow." });
    expect(composed.at(-1)!.subline).toBeUndefined();
    expect((await refine(finalId, revised)).body.error).toBe("not_draft");

    // 10. A change after a final. The final opens one more round on its draft; the new image gets its own final.
    const first = promoted.ok ? promoted.finalCreative : null;
    expect(first).toMatchObject({ sourceDraftId: draft.id, sourceRound: 1, sourceMediaKey: shown });
    // The image that has a final stays as it is: it is not made again, only changed by a round.
    const redo = await call("POST", `${base}/creatives/${draft.id}/render`, "a");
    expect([redo.status, redo.body.error]).toEqual([409, "final_made"]);
    const finalImage = (await read(finalId)).mediaKey;
    expect(finalImage).toBeTruthy();
    expect((await store.promoteToFinal(org.id, "user-a", draft.id)).ok).toBe(false);
    const third = await refine(draft.id, { headline: "Brewed slower." });
    expect([third.status, third.body.creative.refinementRound, third.body.creative.approvalState]).toEqual([202, 2, "pending"]);
    // The draft keeps one earlier image; the file of the one before it is removed.
    expect(third.body.creative.previousMediaKey).toBe(shown);
    expect(droppedMedia).toEqual([before]);
    await renderNext();
    // The draft has changed: its earlier final keeps its image and cannot be made again, and no new final before a new yes.
    const again = await call("POST", `${base}/creatives/${finalId}/render`, "a");
    expect([again.status, again.body.error]).toEqual([409, "earlier_final"]);
    expect((await read(finalId)).mediaKey).toBe(finalImage);
    expect((await store.promoteToFinal(org.id, "user-a", draft.id)).ok).toBe(false);
    expect((await refine(draft.id, { headline: "Once more." })).body.error).toBe("refinement_used");
    await store.setCreativeApproval(org.id, "user-a", draft.id, { approvalState: "approved", reviewedMediaKey: (await read(draft.id)).mediaKey! });
    const promoted2 = await store.promoteToFinal(org.id, "user-a", draft.id);
    const final2Id = promoted2.ok ? promoted2.finalCreative.id : "";
    expect(promoted2.ok && promoted2.finalCreative).toMatchObject({ sourceDraftId: draft.id, sourceRound: 2 });
    // A final that has no image yet opens no round, and the earlier final does not go out in its place.
    expect((await refine(draft.id, { headline: "Once more." })).body.error).toBe("refinement_used");
    const tooEarly = await call("POST", `${base}/exports`, "a", { scope: "batch_pack", batchId: batch.id });
    expect([tooEarly.status, tooEarly.body.error]).toEqual([409, "no_finals_ready"]);
    expect((await call("POST", `${base}/creatives/${final2Id}/render`, "a")).status).toBe(202);
    await renderNext();
    expect(composed.at(-1)).toMatchObject({ headline: "Brewed slower." });
    // Both finals stay in the workspace. A client and a ZIP get the newer one only.
    const finals = (await store.listCreatives(org.id, batch.id)).filter((c) => c.stage === "final");
    expect(finals.map((c) => c.sourceRound).sort()).toEqual([1, 2]);
    const link = await store.createShareLink(org.id, "user-a", { batchId: batch.id, label: "Client", expiresInHours: 24, canApprove: true });
    const view = (await store.getPublicShareView(link!.rawToken))!;
    expect(view.creatives.filter((c) => c.stage === "final").map((c) => c.id)).toEqual([final2Id]);
    expect(withoutEarlierFinals(finals).map((c) => c.id)).toEqual([final2Id]);
    // A second brief's final is its own: finals of two drafts never replace each other.
    expect(withoutEarlierFinals([...finals, { ...finals[0]!, id: "x", sourceDraftId: "other-draft", sourceRound: 0 }]).length).toBe(2);

    // 3. An ad with no words takes a scene only.
    expect((await call("POST", `${base}/creatives/${wild.draft.id}/render`, "a")).status).toBe(202);
    await renderNext();
    expect((await refine(wild.draft.id, { headline: "Words here" })).body.error).toBe("no_headline");
    expect((await refine(wild.draft.id, { scene: "The bottle in a field of ice" })).status).toBe(202);
    enqueued.length = 0;

    // 8. Over MCP: the house rules first, no read-only AI, and the same one round.
    const tool = async (name: string, args: Record<string, unknown>, scopeMode = "owner_equivalent") => {
      const ctx = { orgId: org.id, actorSub: "user-a", actorRole: "owner" as const, grantId: "grant-1", scopeMode, store, production: production as unknown as ProductionDeps };
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx);
      type Data = { rulesVersion: string; creative: CreativeRecord; mediaKey: string; expiresInSeconds: number };
      return mcpAnswer<Data>(res.body);
    };
    const { rulesVersion } = (await tool("rules_get", {})).data!;
    const second2 = (await store.createBatch(org.id, "user-a", { ...briefInput, title: "For the AI" })) as CreatedBatch;
    expect((await call("POST", `${base}/creatives/${second2.draft.id}/render`, "a")).status).toBe(202);
    await renderNext();
    const mcpArgs = { creativeId: second2.draft.id, scene: "The bottle on a cafe counter at noon" };
    expect((await tool("creative_refine", mcpArgs)).error?.message).toMatch(/rules/i);
    expect((await tool("creative_refine", { ...mcpArgs, rulesVersion }, "read_only")).error?.code).toBe("forbidden");
    expect((await tool("creative_refine", { creativeId: second2.draft.id, rulesVersion })).error?.code).toBe("invalid_arguments");
    const viaMcp = (await tool("creative_refine", { ...mcpArgs, rulesVersion })).data!.creative;
    expect(viaMcp).toMatchObject({ refinementRound: 1, refinedScene: mcpArgs.scene, refinedHeadline: null });
    expect((await tool("creative_refine", { ...mcpArgs, rulesVersion })).error?.message).toMatch(/being made/);
    const review = (reviewedMediaKey: string) => tool("creative_record_qa", {
      creativeId: second2.draft.id, rulesVersion, reviewedMediaKey, apcaLc: 75, defects: [],
    });
    expect((await review(viaMcp.previousMediaKey!)).error?.code).toBe("refused");
    await renderNext();
    expect((await tool("creative_refine", { ...mcpArgs, rulesVersion })).error?.message).toMatch(/had its round/);
    const forAgent = (await tool("creative_media_url", { creativeId: second2.draft.id, version: "previous" })).data!;
    expect(forAgent.mediaKey).toBe(viaMcp.previousMediaKey);
    expect((await review(forAgent.mediaKey)).error?.code).toBe("refused");
    const currentImage = (await tool("creative_media_url", { creativeId: second2.draft.id })).data!;
    expect((await review(currentImage.mediaKey)).data?.creative.mediaKey).toBe(currentImage.mediaKey);
    // An AI app fetches a step later, so its link lasts 300 seconds.
    expect([forAgent.expiresInSeconds, linkLives.at(-1)]).toEqual([300, 300]);
    expect((await tool("creative_media_url", { creativeId: second2.draft.id, version: "first" })).error?.code).toBe("invalid_arguments");

    // 9. Activity names what changed, never the words.
    const rounds = (await store.listAuditEvents(org.id, 200)).filter((e) => e.action === "creative.refine");
    expect(rounds.length).toBe(4);
    expect(rounds.at(-1)!.metadata).toMatchObject({ actorSub: "user-a", changed: ["scene", "headline", "subline"], changeRequests: 2 });
    expect(JSON.stringify(rounds)).not.toMatch(/pale sand|Brewed slow/);

    // The database file: columns only, and at most one round.
    const migration = readFileSync(new URL("./db/migrations/0011_refinement_round.sql", import.meta.url), "utf8");
    expect(migration).toContain("CHECK (refinement_round BETWEEN 0 AND 1)");
    // One more round after each final: the fixed top is gone, and a final names its draft and round.
    const finalsMigration = readFileSync(new URL("./db/migrations/0018_finals_per_draft.sql", import.meta.url), "utf8");
    expect(finalsMigration).toContain("CHECK (refinement_round >= 0)");
    expect(finalsMigration).toContain("ON creatives (org_id, source_draft_id, source_round)");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS previous_media_key text");
    expect(batch.id).toBe(draft.batchId);
  });

  it("makes 2, 6 or 10 drafts from one brief, 2 for each idea, and no image before a render is asked for", async () => {
    // Ways this can fail, written before the code:
    // 1. A brief with no number makes 1 draft, or a number other than 2, 6 or 10 is taken.
    // 2. 2 or 4 ideas are taken, or ideas and a number that do not agree.
    // 3. An idea's headline that cannot be placed is saved, and fails only after a paid image.
    // 4. A draft is made from the brief's scene, words or look, not from its idea's.
    // 5. Writing the brief starts an image, or one render starts the other drafts too.
    // 6. A failed draft cannot be made again alone.
    // 7. Another workspace sees or renders the drafts. A read-only AI writes a brief.
    // 8. A brief written before this change (one draft, no number) stops working.
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const enqueued: Array<{ orgId: string; jobId: string; creativeId: string }> = [];
    const checkedWords: string[] = [];
    let pixelsDown = false;
    const invokePixels = async (payload: Record<string, unknown>) => {
      if (payload.action === "check_copy") {
        if (pixelsDown) throw new Error("pixels are down");
        checkedWords.push(String(payload.headline));
      }
      return { ok: true, placeable: !String(payload.headline).includes("###"), passes_product_lock: true, copy_exact: true };
    };
    const enqueueRender = async (msg: { orgId: string; jobId: string; creativeId: string }) => {
      enqueued.push(msg);
    };
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      enqueueRender,
      invokePixels,
      verifyToken: async (token) => ({ sub: `user-${token}`, scope: "papa/org" }),
      resolveVerifiedEmail: async (token) => `${token}@example.test`,
    });
    type Body = { org: { id: string }; error: string; batch: { id: string }; draft: CreativeRecord; drafts: CreativeRecord[]; creatives: CreativeRecord[] };
    const call = async (method: string, path: string, token: string, body?: unknown) => {
      const res = await app.request(`https://api.example.test${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, body: (await res.json()) as Body };
    };
    const org = (await call("POST", "/v1/orgs", "a", { name: "Drafts Studio", slug: "drafts-studio" })).body.org;
    const other = (await call("POST", "/v1/orgs", "b", { name: "Other Drafts", slug: "other-drafts" })).body.org;
    const brand = await store.createBrand(org.id, "user-a", { name: "Cold Brew", slug: "cold-brew" });
    const product = (await store.createProduct(org.id, "user-a", { brandId: brand.id, name: "Bottle", slug: "bottle", summary: "" }))!;
    await store.storeByokKey(org.id, "user-a", { provider: "fal", apiKey: "fal_key_1234567890" });
    const photo = (await store.createVisualReference(org.id, "user-a", { brandId: brand.id, productId: product.id, kind: "product_lock", label: "Bottle", contentType: "image/png" }))!;
    await store.verifyVisualReference(org.id, "user-a", photo.id, { width: 1024, height: 1280, aspectRatio: "4:5", status: "verified" });
    const base = `/v1/orgs/${org.id}`;
    const wild = { brandId: brand.id, productId: product.id, treatment: "wild", title: "Wild brief", prompt: "A bottle on wet black stone", look: "warm_studio" };
    const post = (body: unknown, token = "a") => call("POST", `${base}/batches`, token, body);

    // 1. and 8.
    const two = await post(wild);
    expect(two.status).toBe(201);
    expect(two.body.drafts.map((d) => d.draftNumber)).toEqual([1, 2]);
    expect(two.body.draft.id).toBe(two.body.drafts[0]!.id);
    for (const [draftCount, numbers] of [[2, 2], [6, 6], [10, 10]] as const) {
      const made = await post({ ...wild, draftCount });
      expect(made.body.drafts).toHaveLength(numbers);
      expect(made.body.drafts.every((d) => d.stage === "draft" && d.ideaIndex === null && d.mediaKey === null && d.productionState !== "queued")).toBe(true);
      expect(new Set(made.body.drafts.map((d) => d.id)).size).toBe(numbers);
    }
    for (const draftCount of [0, 1, 3, 4, 11, 2.5, "6"]) expect((await post({ ...wild, draftCount })).status).toBe(400);

    // 2.
    const idea = (n: number) => ({ scene: `Idea ${n}: the bottle in its own place`, look: n === 2 ? "top_down" : undefined });
    for (const n of [0, 2, 4, 6]) {
      expect((await post({ ...wild, ideas: Array.from({ length: n }, (_, i) => idea(i + 1)) })).status).toBe(400);
    }
    expect((await post({ ...wild, ideas: [idea(1)], draftCount: 6 })).status).toBe(400);
    expect((await post({ ...wild, ideas: [{ scene: "short" }] })).status).toBe(400);
    expect((await post({ ...wild, ideas: [idea(1), idea(2), idea(3)], draftCount: 6 })).status).toBe(201);

    // 3. Each headline is checked before the brief is saved, and nothing is saved when one fails.
    const headline = { ...wild, treatment: "headline", title: "Headline brief", headline: "Steeped 18 hours.", subline: "Poured over ice." };
    const briefsBefore = (await store.listBatches(org.id)).length;
    checkedWords.length = 0;
    const bad = await post({ ...headline, ideas: [idea(1), { ...idea(2), headline: "Bad ### words" }, idea(3)] });
    expect(bad.body.error).toBe("copy_not_placeable");
    expect(checkedWords).toContain("BAD ### WORDS");
    expect((await store.listBatches(org.id)).length).toBe(briefsBefore);
    // A check that cannot run asks for a new try and saves nothing. An ad with no words is not checked at all.
    pixelsDown = true;
    const down = await post(headline);
    expect([down.status, down.body.error]).toEqual([503, "pixel_service_unavailable"]);
    expect((await store.listBatches(org.id)).length).toBe(briefsBefore);
    pixelsDown = false;
    checkedWords.length = 0;
    expect((await post({ ...wild, ideas: [{ ...idea(1), headline: "Bad ### words" }] })).status).toBe(201);
    expect(checkedWords).toEqual([]);

    // 4. and 5.
    enqueued.length = 0;
    const styled = { ...idea(2), headline: "Brewed slow.", subline: "No bitterness.", headlineCase: "as_typed", sublineCase: "upper", accentWord: "Slow." };
    for (const change of [{ headlineCase: "lower" }, { sublineCase: "asis" }, { accentWord: "slow" }, { accentWord: "Brewed slow." }, { accentWord: "" }]) {
      expect((await post({ ...headline, ideas: [{ ...styled, ...change }] })).body.error).toBe("invalid_request");
    }
    expect((await post({ ...wild, ideas: [styled] })).status).toBe(400);
    expect((await post({ ...headline, ideas: [styled] })).body.error).toBe("accent_colour_missing");
    expect((await store.listBatches(org.id)).some((b) => b.title === headline.title)).toBe(false);
    const patch = (accentColour: string | null) => call("PATCH", `${base}/brands/${brand.id}`, "a", { accentColour });
    expect((await patch("#123")).status).toBe(400);
    expect((await patch("#AF3100")).status).toBe(200);
    const ideas = [idea(1), styled, idea(3), idea(4), idea(5)];
    const ten = await post({ ...headline, ideas });
    expect(checkedWords).toContain("Brewed slow.");
    expect((await patch(null)).status).toBe(200);
    expect(ten.status).toBe(201);
    expect(ten.body.drafts.map((d) => [d.draftNumber, d.ideaIndex])).toEqual([[1, 0], [2, 0], [3, 1], [4, 1], [5, 2], [6, 2], [7, 3], [8, 3], [9, 4], [10, 4]]);
    expect(enqueued).toHaveLength(0);
    const prompts: string[] = [];
    const composed: Record<string, unknown>[] = [];
    let failNext = false;
    const worker = {
      store,
      falClient: {
        async renderFourByFive(_key: string, req: { prompt: string; stage: "draft" | "final" }) {
          if (failNext) {
            failNext = false;
            throw new Error("fal is down");
          }
          prompts.push(req.prompt);
          return { imageUrl: "https://cdn.example.test/x.png", width: 1024, height: 1280, stage: req.stage };
        },
      },
      fetchImageBytes: async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" }),
      uploadMedia: async () => {},
      readMedia: async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" }),
      deleteMedia: async () => {},
      invokePixels: async (payload: Record<string, unknown>) => {
        if (payload.action === "compose_s3") composed.push(payload);
        return invokePixels(payload);
      },
    };
    const read = async (id: string) => (await store.listCreatives(org.id)).find((c) => c.id === id)!;
    const third = ten.body.drafts[2]!;
    expect((await call("POST", `${base}/creatives/${third.id}/render`, "a")).status).toBe(202);
    expect(enqueued.map((m) => m.creativeId)).toEqual([third.id]);
    await processRenderMessage(worker, enqueued.shift()!);
    expect(prompts[0]).toContain("Idea 2: the bottle in its own place");
    expect(prompts[0]).not.toContain("A bottle on wet black stone");
    expect(composed[0]).toMatchObject({
      headline: "Brewed slow.", subline: "No bitterness.", headline_case: "as_typed", subline_case: "upper",
      accent_word: "Slow.", accent_colour: "#AF3100",
    });
    expect((await read(third.id)).mediaKey).toBeTruthy();
    expect((await read(third.id)).qaDefects).toContainEqual(expect.objectContaining({ code: "LOGO_MISSING", severity: "warning" }));
    // The other 9 have no image and no job.
    const rest = (await store.listCreatives(org.id)).filter((c) => c.batchId === ten.body.batch.id && c.id !== third.id);
    expect(rest).toHaveLength(9);
    expect(rest.every((c) => c.mediaKey === null)).toBe(true);
    // An idea with no words of its own uses the brief's.
    const first = ten.body.drafts[0]!;
    await call("POST", `${base}/creatives/${first.id}/render`, "a");
    await processRenderMessage(worker, enqueued.shift()!);
    expect(prompts[1]).toContain("Idea 1: the bottle in its own place");
    expect(composed[1]).toMatchObject({ headline: "Steeped 18 hours.", subline: "Poured over ice.", headline_case: "auto", subline_case: "auto" });
    expect(composed[1]).not.toHaveProperty("accent_word");

    // 6.
    const fifth = ten.body.drafts[4]!;
    await call("POST", `${base}/creatives/${fifth.id}/render`, "a");
    failNext = true;
    await processRenderMessage(worker, enqueued.shift()!);
    expect(await read(fifth.id)).toMatchObject({ mediaKey: null, productionState: "failed" });
    expect((await call("POST", `${base}/creatives/${fifth.id}/render`, "a")).status).toBe(202);
    expect(enqueued.map((m) => m.creativeId)).toEqual([fifth.id]);
    await processRenderMessage(worker, enqueued.shift()!);
    expect((await read(fifth.id)).mediaKey).toBeTruthy();
    expect(prompts).toHaveLength(3);

    // 7.
    expect((await post(wild, "b")).status).toBe(403);
    expect((await call("POST", `${base}/creatives/${first.id}/render`, "b")).status).toBe(403);
    expect((await call("GET", `/v1/orgs/${other.id}/creatives`, "b")).body.creatives).toEqual([]);
    expect(await store.queueRenderJob(other.id, "user-b", first.id)).toBeNull();
    const tool = async (name: string, args: Record<string, unknown>, scopeMode = "owner_equivalent") => {
      const ctx = { orgId: org.id, actorSub: "user-a", grantId: "grant-1", scopeMode, store, copyIsPlaceable: async (h: string) => !h.includes("###"), production: { store } as unknown as ProductionDeps };
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx);
      return mcpAnswer<{ drafts: CreativeRecord[]; rulesVersion: string }>(res.body);
    };
    const rulesVersion = (await tool("rules_get", {})).data!.rulesVersion;
    const aiBrief = { ...headline, title: "From an AI", ideas: [idea(1), idea(2), idea(3)], rulesVersion };
    const accented = { ...aiBrief, ideas: [{ ...idea(1), headlineCase: "upper", sublineCase: "as_typed", accentWord: "steeped" }] };
    expect((await tool("batch_create", accented)).error?.code).toBe("invalid_arguments");
    await tool("brand_update", { brandId: brand.id, fontFamily: "DM Sans" });
    await tool("brand_update", { brandId: brand.id, accentColour: "#191B19" });
    expect((await store.listBrands(org.id))[0]).toMatchObject({ fontFamily: "DM Sans", accentColour: "#191B19" });
    const pair = (await tool("batch_create", accented)).data!.drafts;
    for (const draft of pair) {
      expect(draft).toMatchObject({ ideaHeadlineCase: "upper", ideaSublineCase: "as_typed", ideaAccentWord: "steeped", ideaAccentColour: "#191B19" });
    }
    expect((await tool("batch_create", aiBrief, "read_only")).error?.code).toBe("forbidden");
    expect((await tool("batch_create", { ...aiBrief, ideas: [idea(1), idea(2)] })).error?.code).toBe("invalid_arguments");
    expect((await tool("batch_create", { ...aiBrief, ideas: [{ ...idea(1), headline: "Bad ### words" }] })).error?.code).toBe("invalid_arguments");
    enqueued.length = 0;
    const viaAi = await tool("batch_create", aiBrief);
    expect(viaAi.data!.drafts.map((d) => [d.draftNumber, d.ideaIndex])).toEqual([[1, 0], [2, 0], [3, 1], [4, 1], [5, 2], [6, 2]]);
    expect(viaAi.data!.drafts[2]!.ideaLook).toBe("top_down");
    expect(enqueued).toHaveLength(0);
    expect((await tool("batch_create", { ...wild, title: "No ideas", rulesVersion })).data!.drafts).toHaveLength(2);

    const migration = readFileSync(new URL("./db/migrations/0019_drafts_per_brief.sql", import.meta.url), "utf8");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS draft_number integer");
    expect(migration).toContain("CHECK (draft_number IS NULL OR draft_number BETWEEN 1 AND 10)");
  });

  it("shows the exact case at copy review for old briefs and each idea", () => {
    const migration = readFileSync(new URL("./db/migrations/0036_idea_copy.sql", import.meta.url), "utf8");
    expect(migration).toContain("idea_headline_case text NOT NULL DEFAULT 'auto'");
    expect(migration).toContain("idea_subline_case text NOT NULL DEFAULT 'auto'");
    const words = { headline: "Café today.", subline: "No sugar." };
    expect(copyForReview(words)).toEqual({ headline: "CAFÉ TODAY.", subline: "No sugar." });
    expect(copyForReview(words, "auto", "auto")).toEqual(copyForReview(words));
    expect(copyForReview(words, "upper", "upper")).toEqual({ headline: "CAFÉ TODAY.", subline: "NO SUGAR." });
    expect(copyForReview(words, "as_typed", "as_typed")).toEqual(words);
    expect(copyForReview(words, "as_typed", "upper")).toEqual({ headline: "Café today.", subline: "NO SUGAR." });
  });

  it("emails the invite, keeps the link when mail fails, and limits invites a day", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const sent: InviteMail[] = [];
    let mailWorks = true;
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      webAppUrl: "https://app.example.test",
      undoLinkAnswerMs: 0,
      sendInviteMail: async (mail) => {
        if (!mailWorks) throw new Error("mail service down");
        sent.push(mail);
        return true;
      },
      verifyToken: async (token) => ({ sub: token === "owner-token" ? "user-owner" : "user-member", scope: "papa/org" }),
      resolveVerifiedEmail: async (token) => (token === "owner-token" ? "owner@example.test" : "member@example.test"),
    });
    const call = (method: string, path: string, token: string, body?: unknown) =>
      app.request(`https://api.example.test${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const name = 'Team <b>Studio</b>\nBcc: all@example.test\u202E';
    const { org } = (await (await call("POST", "/v1/orgs", "owner-token", { name, slug: "mail-studio" })).json()) as { org: { id: string } };
    const invite = async (token: string, email: string) => {
      const res = await call("POST", `/v1/orgs/${org.id}/invites`, token, { email, role: "member" });
      return { status: res.status, body: (await res.json()) as { token?: string; emailSent?: boolean; error?: string } };
    };

    const first = await invite("owner-token", "member@example.test");
    expect(first.body.emailSent).toBe(true);
    expect(sent).toEqual([
      { to: "member@example.test", workspaceName: name, roleLabel: "a Member", link: `https://app.example.test/invite/${first.body.token}` },
    ]);
    const rendered = renderInviteMail(sent[0]!);
    expect(rendered.subject).not.toMatch(/[\r\n]/);
    expect(rendered.html).toContain("Team &lt;b&gt;Studio&lt;/b&gt; Bcc:");
    expect(rendered.html).not.toContain("<b>");
    expect(rendered.text).toContain(sent[0]!.link);
    expect(rendered.subject).not.toMatch(/\u202E/);
    expect(renderInviteMail({ ...sent[0]!, workspaceName: "👩‍💻 Studio" }).subject).toBe("Join 👩‍💻 Studio on Papa.");
    // A long name is cut between characters, never inside one.
    const long = renderInviteMail({ ...sent[0]!, workspaceName: "🍋".repeat(100) });
    expect(long.subject).toBe(`Join ${"🍋".repeat(80)} on Papa.`);

    // The mail service is down: the invite is made and the link works.
    mailWorks = false;
    const second = await invite("owner-token", "other@example.test");
    expect(second.status).toBe(201);
    expect(second.body.emailSent).toBe(false);
    expect((await call("POST", "/v1/invites/accept", "member-token", { token: first.body.token })).status).toBe(200);

    // A Member sends no mail.
    mailWorks = true;
    expect((await invite("member-token", "x@example.test")).status).toBe(403);
    expect(sent).toHaveLength(1);

    // 20 invites in 24 hours, then no more, and no more mail.
    for (let i = 2; i < INVITES_PER_DAY; i += 1) expect((await invite("owner-token", `p${i}@example.test`)).status).toBe(201);
    const over = await invite("owner-token", "late@example.test");
    expect(over.status).toBe(429);
    expect(over.body.error).toBe("rate_limited");
    expect(sent).toHaveLength(INVITES_PER_DAY - 1);
  });

  it("invites by link for one email, enforces roles, and keeps one Owner", async () => {
    const vault = createTestEnvelopeVault();
    const store = new MemoryPapaStore(vault);
    const people: Record<string, { sub: string; email: string | null }> = {
      "owner-token": { sub: "user-owner", email: "owner@example.test" },
      "admin-token": { sub: "user-admin", email: "admin@example.test" },
      "member-token": { sub: "user-member", email: "member@example.test" },
      "stranger-token": { sub: "user-stranger", email: "stranger@example.test" },
      "unverified-token": { sub: "user-unverified", email: null },
    };
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      verifyToken: async (token) => (people[token] ? { sub: people[token].sub, scope: "papa/org" } : null),
      resolveVerifiedEmail: async (token) => people[token]?.email ?? null,
    });
    const call = (method: string, path: string, token: string, body?: unknown) =>
      app.request(`https://api.example.test${path}`, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const orgRes = await call("POST", "/v1/orgs", "owner-token", { name: "Team Studio", slug: "team-studio" });
    const { org } = (await orgRes.json()) as { org: { id: string } };
    const base = `/v1/orgs/${org.id}`;
    const invite = async (token: string, email: string, role: string) => {
      const res = await call("POST", `${base}/invites`, token, { email, role });
      return { status: res.status, body: (await res.json()) as { token?: string; invite?: { id: string } } };
    };

    // The owner's email comes from the sign-in service, not from a made-up address.
    const first = (await (await call("GET", `${base}/members`, "owner-token")).json()) as {
      members: Array<{ email: string; role: string; isYou: boolean }>;
    };
    expect(first.members).toEqual([expect.objectContaining({ email: "owner@example.test", role: "owner", isYou: true })]);

    // A stranger can do nothing in this workspace.
    expect((await call("GET", `${base}/members`, "stranger-token")).status).toBe(403);
    expect((await invite("stranger-token", "x@example.test", "member")).status).toBe(403);
    expect((await call("DELETE", `${base}/members/user-owner`, "stranger-token")).status).toBe(403);

    // The invite is for one email. The address is stored in lower case.
    const adminInvite = await invite("owner-token", "Admin@Example.test", "admin");
    expect(adminInvite.status).toBe(201);
    expect(adminInvite.body.token).toMatch(/^papa_inv_/);
    const listed = await (await call("GET", `${base}/members`, "owner-token")).text();
    expect(listed).toContain("admin@example.test");
    expect(listed).not.toContain(adminInvite.body.token!);
    expect(listed).not.toContain("tokenHash");

    const accept = (token: string, inviteToken: string) => call("POST", "/v1/invites/accept", token, { token: inviteToken });
    const wrongPerson = await accept("stranger-token", adminInvite.body.token!);
    expect(wrongPerson.status).toBe(403);
    expect(((await wrongPerson.json()) as { error: string }).error).toBe("email_mismatch");
    expect((await accept("unverified-token", adminInvite.body.token!)).status).toBe(403);
    expect((await accept("admin-token", "papa_inv_" + "a".repeat(32))).status).toBe(404);
    expect((await accept("admin-token", adminInvite.body.token!)).status).toBe(200);
    // The link works once.
    expect((await accept("admin-token", adminInvite.body.token!)).status).toBe(404);

    // An Admin invites a Member, and cannot invite or make an Admin or an Owner.
    expect((await invite("admin-token", "x@example.test", "owner")).status).toBe(403);
    expect((await invite("admin-token", "x@example.test", "admin")).status).toBe(403);
    const memberInvite = await invite("admin-token", "member@example.test", "member");
    expect(memberInvite.status).toBe(201);
    expect((await accept("member-token", memberInvite.body.token!)).status).toBe(200);
    expect((await call("PATCH", `${base}/members/user-member`, "admin-token", { role: "admin" })).status).toBe(403);
    expect((await call("PATCH", `${base}/members/user-owner`, "admin-token", { role: "member" })).status).toBe(403);
    expect((await call("DELETE", `${base}/members/user-owner`, "admin-token")).status).toBe(403);

    // A Member sees the list, without open invites, and cannot invite or change a person.
    const pending = await invite("owner-token", "later@example.test", "member");
    const memberView = (await (await call("GET", `${base}/members`, "member-token")).json()) as {
      members: unknown[];
      invites: unknown[];
    };
    expect(memberView.members).toHaveLength(3);
    expect(memberView.invites).toEqual([]);
    expect((await invite("member-token", "x@example.test", "member")).status).toBe(403);
    expect((await call("DELETE", `${base}/members/user-admin`, "member-token")).status).toBe(403);
    expect((await call("DELETE", `${base}/invites/${pending.body.invite!.id}`, "member-token")).status).toBe(403);

    // A switched-off link no longer works.
    people["later-token"] = { sub: "user-later", email: "later@example.test" };
    expect((await call("DELETE", `${base}/invites/${pending.body.invite!.id}`, "admin-token")).status).toBe(200);
    expect((await accept("later-token", pending.body.token!)).status).toBe(404);

    // The store reads the roles again at the moment of the change. A check made earlier in the request cannot go stale.
    expect(await store.removeMember(org.id, "user-member", "user-admin")).toBe("forbidden");
    expect(await store.setMemberRole(org.id, "user-admin", "user-member", "owner")).toBe("forbidden");
    expect(await store.removeMember(org.id, "user-gone", "user-member")).toBe("forbidden");
    expect(await store.createInvite(org.id, "user-member", { email: "y@example.test", role: "member" })).toBe("forbidden");
    expect(await store.createInvite(org.id, "user-admin", { email: "y@example.test", role: "owner" })).toBe("forbidden");
    const ownerInvite = await invite("owner-token", "z@example.test", "admin");
    expect(await store.revokeInvite(org.id, "user-admin", ownerInvite.body.invite!.id)).toBe("forbidden");

    // A client reviewer does not become a Member through an Admin.
    await store.addMembershipForTest({ orgId: org.id, userSub: "user-viewer", email: "viewer@example.test", role: "client_reviewer", status: "active" });
    expect((await call("PATCH", `${base}/members/user-viewer`, "admin-token", { role: "member" })).status).toBe(403);
    expect((await call("PATCH", `${base}/members/user-viewer`, "owner-token", { role: "member" })).status).toBe(200);

    // Only a person who is an Owner at that moment deletes the workspace.
    expect(await store.closeOrg(org.id, "user-admin", "team-studio")).toEqual({ ok: false, reason: "forbidden" });

    // A removed person cannot come back with an older open link.
    people["again-token"] = { sub: "user-again", email: "again@example.test" };
    const firstLink = await invite("owner-token", "again@example.test", "member");
    const spareLink = await invite("owner-token", "again@example.test", "admin");
    const otherAddressLink = await invite("owner-token", "again-other@example.test", "owner");
    expect((await accept("again-token", firstLink.body.token!)).status).toBe(200);
    expect((await call("DELETE", `${base}/members/user-again`, "owner-token")).status).toBe(200);
    expect((await accept("again-token", spareLink.body.token!)).status).toBe(404);
    // The same person under another address: an invite made before the removal still cannot bring them back.
    people["again-token"] = { sub: "user-again", email: "again-other@example.test" };
    expect((await accept("again-token", otherAddressLink.body.token!)).status).toBe(404);
    people["again-token"] = { sub: "user-again", email: "again@example.test" };
    // A new invite, made after the removal, lets them in again.
    const freshLink = await invite("owner-token", "again@example.test", "admin");
    expect((await accept("again-token", freshLink.body.token!)).status).toBe(200);

    // A removed person's own invites end too. They cannot come back through a link they made for a second address.
    people["second-token"] = { sub: "user-second", email: "second@example.test" };
    const selfMadeLink = await invite("again-token", "second@example.test", "member");
    expect(selfMadeLink.status).toBe(201);
    expect((await call("DELETE", `${base}/members/user-again`, "owner-token")).status).toBe(200);
    expect((await accept("second-token", selfMadeLink.body.token!)).status).toBe(404);

    // The workspace keeps one Owner.
    expect((await call("DELETE", `${base}/members/user-owner`, "owner-token")).status).toBe(409);
    expect((await call("PATCH", `${base}/members/user-owner`, "owner-token", { role: "admin" })).status).toBe(409);
    expect((await call("PATCH", `${base}/members/user-admin`, "owner-token", { role: "owner" })).status).toBe(403);
    expect(await store.transferOwnership(org.id, "user-owner", "user-admin")).toBe("Team Studio");

    // A removed person is out at once. A person may leave.
    expect((await call("DELETE", `${base}/members/user-member`, "owner-token")).status).toBe(200);
    expect((await call("GET", `${base}/members`, "member-token")).status).toBe(403);
    expect((await call("GET", `${base}/brands`, "member-token")).status).toBe(403);
    expect((await call("DELETE", `${base}/members/user-owner`, "owner-token")).status).toBe(200);
    expect((await call("GET", `${base}/members`, "owner-token")).status).toBe(403);

    // A link ends after 7 days, and nobody joins through it.
    people["late-token"] = { sub: "user-late", email: "late@example.test" };
    const lateLink = await invite("admin-token", "late@example.test", "member");
    expect(lateLink.status).toBe(201);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 7 * 24 * 3600_000 + 1000);
      expect((await accept("late-token", lateLink.body.token!)).status).toBe(404);
    } finally {
      vi.useRealTimers();
    }
    expect((await store.listMembers(org.id)).some((m) => m.userSub === "user-late")).toBe(false);

    const audit = (await store.listAuditEvents(org.id)).map((e) => e.action);
    expect(audit).toEqual(expect.arrayContaining(["invite.create", "invite.accept", "invite.revoke", "member.role", "member.remove"]));

    const migration = readFileSync(path.join(__dirname, "db/migrations/0008_org_invites.sql"), "utf8");
    expect(migration).toContain("ALTER TABLE org_invites FORCE ROW LEVEL SECURITY");
    expect(migration).toContain("WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid)");
    // The invite token alone gives a read of one row. It gives no write and no delete.
    expect(migration).toMatch(/CREATE POLICY org_invites_token_read ON org_invites\s+FOR SELECT/);
  });

  it("keeps approved copy out of the scene prompt without cutting other words", () => {
    expect(stripCopy("GOLDEN hour. GO", ["GO"])).toMatch(/^GOLDEN hour\./);
    expect(stripCopy("Bottle on slate. Steeped 18 hours. Soft light", ["Steeped 18 hours."])).not.toContain(
      "Steeped",
    );
    const parsed = CreateBatchInputSchema.parse({
      brandId: "00000000-0000-4000-8000-000000000001",
      productId: "00000000-0000-4000-8000-000000000000",
      treatment: "headline",
      title: "Accent test",
      prompt: "Bottle on slate in soft morning light",
      headline: "Cafe\u0301 2 \u00d7 250 ml",
    });
    expect(parsed.headline).toBe("Caf\u00e9 2 \u00d7 250 ml");
  });
  it("answers a refused tool call as an isError tool result, and keeps JSON-RPC errors for the protocol", async () => {
    // Ways this could fail, written before the code:
    //  1. a tool still answers a refusal as a JSON-RPC error (any of the tools, read-only or with bad arguments)
    //  2. a refusal has no reason the model can read, or the text and the structured reason differ
    //  3. a good answer carries isError
    //  4. a protocol fault (unknown tool, unknown method, bad request) becomes a tool result
    //  5. the refusal class is wrong: a read-only grant is not "forbidden", bad arguments are not "invalid_arguments",
    //     a missing store is not "unavailable", a missing house-rules version is not "invalid_arguments"
    //  6. a refusal leaks another workspace's data or echoes the arguments
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("user-a", "a@example.test", { name: "Refusals", slug: "refusals" });
    const call = async (name: unknown, args: Record<string, unknown> = {}, scopeMode = "owner_equivalent", withStore = true) =>
      (await handleMcpMessage(
        { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name, arguments: args } },
        withStore ? { orgId: org.id, actorSub: "user-a", actorRole: "owner" as const, grantId: "grant-1", scopeMode, store } : undefined,
      )).body;

    // 1, 2, 5: every tool, called by a read-only grant with nothing but a secret-looking argument, answers a result or a readable refusal.
    const secret = "sk-do-not-echo-0123456789";
    const seen = new Set<string>();
    const listed = (await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })).body as { result: { tools: Array<{ name: string }> } };
    expect(listed.result.tools.length).toBeGreaterThan(30);
    for (const tool of listed.result.tools) {
      for (const scopeMode of ["read_only", "owner_equivalent"]) {
        const answer = mcpAnswer<unknown>(await call(tool.name, { note: secret }, scopeMode));
        expect(answer.rpcError, `${tool.name} (${scopeMode}) answered a JSON-RPC error`).toBeUndefined();
        if (!answer.error) continue;
        expect(["forbidden", "invalid_arguments", "refused", "unavailable"]).toContain(answer.error.code);
        expect(answer.error.message.length).toBeGreaterThan(8);
        expect(answer.error.message).not.toContain(secret);
        seen.add(`${scopeMode}:${answer.error.code}`);
      }
    }
    expect([...seen].sort()).toEqual(expect.arrayContaining(["owner_equivalent:invalid_arguments", "read_only:forbidden"]));

    expect(mcpAnswer(await call("brand_create", { name: "Nope" }, "read_only")).error?.code).toBe("forbidden");
    expect(mcpAnswer(await call("brand_create", {})).error).toMatchObject({ code: "invalid_arguments", message: expect.stringMatching(/^name: /) });
    expect(mcpAnswer(await call("batch_create", { brandId: org.id })).error).toMatchObject({ code: "invalid_arguments", message: expect.stringMatching(/rulesVersion/) });
    expect(mcpAnswer(await call("rules_get", { role: "boss" }, "owner_equivalent", false)).error?.code).toBe("invalid_arguments");
    expect(mcpAnswer(await call("brands_list", {}, "owner_equivalent", false)).error?.code).toBe("unavailable");

    // 3: a good answer has no isError.
    const good = (await call("brand_create", { name: "Kept", slug: "kept" })) as { result: { isError?: boolean; structuredContent?: unknown } };
    expect([good.result.isError, good.result.structuredContent]).toEqual([undefined, undefined]);

    // 4: the protocol's own faults stay JSON-RPC errors.
    expect(mcpAnswer(await call("no_such_tool")).rpcError?.code).toBe(-32602);
    expect(mcpAnswer(await call(undefined)).rpcError?.code).toBe(-32602);
    expect(mcpAnswer((await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/destroy" })).body).rpcError?.code).toBe(-32601);
    expect((await handleMcpMessage({ id: 1, method: "tools/call" })).status).toBe(400);

    // 6: a refusal about another workspace's row says "not found" and nothing of the row.
    const other = await store.createOrg("user-b", "b@example.test", { name: "Other", slug: "other" });
    const theirs = await store.createBrand(other.id, "user-b", { name: "Theirs secretly", slug: "theirs" });
    const crossed = mcpAnswer(await call("product_create", { brandId: theirs.id, name: "Mine", slug: "mine" }));
    expect(crossed.error?.code).toBe("invalid_arguments");
    expect(crossed.error?.message).toMatch(/not found/i);
    expect(crossed.error?.message).not.toMatch(/Theirs/);

    // A rejected value is not repeated, in an enum either; the allowed values are named.
    const badEnum = mcpAnswer(await call("campaign_create", { brandId: org.id, productId: org.id, name: "Spring", targetMarket: secret }));
    expect(badEnum.error).toMatchObject({ code: "invalid_arguments", message: expect.stringMatching(/^targetMarket: must be one of: US, GB, AU, SG, other\.$/) });

    // An unknown tool is a protocol fault with no store too.
    expect(mcpAnswer(await call("no_such_tool", {}, "owner_equivalent", false)).rpcError?.code).toBe(-32602);
  });

  it("lets an AI app that names itself by link reach only the workspace that connected it", async () => {
    // Ways this could fail, written before the code:
    //  1. a token issued for another address is accepted here (confused deputy)
    //  2. a token with this connector's scope but no audience, or with the web scope, stops working
    //  3. a scope of another connector (same shape, other host) is accepted
    //  4. an app that sends no workspace gets a workspace that never connected it, or one of another person
    //  5. an app connected in two workspaces of one person lands in one of them by guess
    //  6. a token with no client matches any active grant
    //  7. a Member's app keeps full access through an owner-level grant
    //  8. the metadata still names a scope Cognito refuses for this address
    const CLAUDE = "https://claude.ai/oauth/claude-code-client-metadata";
    const HERE = "https://api.example.test/mcp";
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const mine = await store.createOrg("user-a", "a@example.test", { name: "Mine", slug: "mine" });
    const second = await store.createOrg("user-a", "a@example.test", { name: "Second", slug: "second" });
    const theirs = await store.createOrg("user-b", "b@example.test", { name: "Theirs", slug: "theirs" });
    await store.createAgentGrant(theirs.id, "user-b", { clientIdUrl: CLAUDE, scopeMode: "owner_equivalent" });
    const tokens: Record<string, VerifiedToken> = {
      bound: { sub: "user-a", scope: `openid ${HERE}/org`, clientId: CLAUDE, audience: HERE },
      unbound: { sub: "user-a", scope: `${HERE}/org`, clientId: CLAUDE },
      web_scope: { sub: "user-a", scope: "papa/org", clientId: CLAUDE },
      other_audience: { sub: "user-a", scope: `${HERE}/org`, clientId: CLAUDE, audience: "https://other.example.test/mcp" },
      other_scope: { sub: "user-a", scope: "https://other.example.test/mcp/org", clientId: CLAUDE },
      no_client: { sub: "user-a", scope: `${HERE}/org`, audience: HERE },
      member: { sub: "user-m", scope: `${HERE}/org`, clientId: CLAUDE, audience: HERE },
    };
    const app = createApp({ stage: "test", region: "ap-southeast-2", store, verifyToken: async (t) => tokens[t] ?? null });
    const ask = (token: string, orgId?: string) =>
      app.request(HERE, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(orgId ? { "x-papa-org-id": orgId } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_ping", arguments: {} } }),
      });
    const workspaceOf = async (res: Response) => mcpAnswer<{ org?: { id: string }; id?: string }>(await res.json());

    const meta = (await (await app.request("https://api.example.test/.well-known/oauth-protected-resource")).json()) as { resource: string; scopes_supported: string[] };
    expect(meta.resource).toBe(HERE);
    expect(meta.scopes_supported).toEqual(["openid", "email", `${HERE}/org`]);

    // Not connected anywhere of this person: refused, though another person's workspace connected the same app.
    expect((await ask("bound")).status).toBe(403);
    expect((await ask("bound", theirs.id)).status).toBe(403);

    await store.createAgentGrant(mine.id, "user-a", { clientIdUrl: CLAUDE, scopeMode: "owner_equivalent" });
    for (const good of ["bound", "unbound", "web_scope"]) {
      const res = await ask(good);
      expect(res.status, good).toBe(200);
      expect(JSON.stringify(await workspaceOf(res)), good).toContain(mine.id);
    }
    for (const bad of ["other_audience", "other_scope"]) {
      const res = await ask(bad);
      expect(res.status, bad).toBe(401);
      expect(res.headers.get("www-authenticate"), bad).toContain('error="invalid_token"');
    }
    expect((await ask("no_client")).status).toBe(403);
    expect((await ask("no_client", mine.id)).status).toBe(403);

    // A Member's app is read-only, whatever the grant says.
    await store.addMembershipForTest({ orgId: mine.id, userSub: "user-m", email: "m@example.test", role: "client_reviewer", status: "active" } as MembershipRecord);
    const asMember = await app.request(HERE, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer member" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "brand_create", arguments: { name: "X", slug: "x" } } }),
    });
    expect(mcpAnswer(await asMember.json()).error?.code).toBe("forbidden");
    const access = await app.request(HERE, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer member" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "workspaces_list" } }),
    });
    expect(mcpAnswer(await access.json()).data).toEqual({
      workspaces: [{ orgId: mine.id, name: mine.name, scopeMode: "read_only" }],
    });

    // Connected in two workspaces: no guess. Naming one still works.
    await store.createAgentGrant(second.id, "user-a", { clientIdUrl: CLAUDE, scopeMode: "read_only" });
    expect((await workspaceOf(await ask("bound"))).error?.message).toContain("orgId");
    expect((await workspaceOf(await ask("bound", second.id))).data).toMatchObject({ orgId: second.id });
  });

  it("discovers only this app's active workspaces and requires a choice for each read and write", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const clientId = "https://example.test/app";
    const app = createApp({
      stage: "test", region: "ap-southeast-2", store,
      verifyToken: async () => ({ sub: "owner", scope: "papa/org", clientId }),
    });
    const make = (name: string) => store.createOrg("owner", "owner@example.test", { name, slug: name.toLowerCase() });
    const north = await make("North");
    const south = await make("South");
    const hidden = await make("Hidden");
    const closed = await make("Closed");
    const foreign = await store.createOrg("another", "another@example.test", { name: "Foreign", slug: "foreign" });
    const connect = (orgId: string, actor = "owner") =>
      store.createAgentGrant(orgId, actor, { clientIdUrl: clientId, scopeMode: "owner_equivalent" });
    const full = await connect(north.id);
    const read = await store.createAgentGrant(south.id, "owner", { clientIdUrl: clientId, scopeMode: "read_only" });
    await store.createAgentGrant(hidden.id, "owner", { clientIdUrl: "https://example.test/other", scopeMode: "owner_equivalent" });
    await connect(closed.id);
    expect((await store.closeOrg(closed.id, "owner", closed.slug)).ok).toBe(true);
    await connect(foreign.id, "another");
    const send = (method: string, params: object, header?: string) => app.request("/mcp", {
      method: "POST",
      headers: { authorization: "Bearer connected", "content-type": "application/json", ...(header ? { "x-papa-org-id": header } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const call = (name: string, args: object = {}, header?: string) => send("tools/call", { name, arguments: args }, header);
    const answer = async (name: string, args?: object, header?: string) => {
      const res = await call(name, args, header);
      expect(res.status).toBe(200);
      return mcpAnswer(await res.json());
    };
    expect((await send("initialize", {})).status).toBe(200);
    const catalogue = await (await send("tools/list", {})).json() as { result: { tools: { name: string }[] } };
    expect(catalogue.result.tools).toContainEqual(expect.objectContaining({ name: "workspaces_list", annotations: { readOnlyHint: true } }));
    expect(catalogue.result.tools.find((t) => t.name === "brand_create")).toMatchObject({
      inputSchema: { properties: { orgId: { type: "string" } } },
    });
    const choices = [
      { orgId: north.id, name: north.name, scopeMode: "owner_equivalent" },
      { orgId: south.id, name: south.name, scopeMode: "read_only" },
    ];
    expect((await answer("workspaces_list")).data).toEqual({ workspaces: choices });
    expect((await answer("workspaces_list", {}, south.id)).data).toEqual({ workspaces: choices });
    const upper = north.id.toUpperCase();
    expect((await answer("workspace_ping", { orgId: upper })).data).toMatchObject({ orgId: north.id });
    expect((await answer("workspace_ping", {}, upper)).data).toMatchObject({ orgId: north.id });
    expect((await answer("workspace_ping", { orgId: upper }, north.id)).data).toMatchObject({ orgId: north.id });
    expect((await call("workspace_ping", { orgId: upper }, south.id)).status).toBe(403);
    const brand = { name: "Coffee", slug: "coffee" };
    for (const refusal of [await answer("brands_list"), await answer("brand_create", brand)]) {
      expect(refusal.error?.code).toBe("invalid_arguments");
      expect(refusal.error?.message).toContain(JSON.stringify(choices));
      for (const org of [hidden, closed, foreign]) {
        expect(refusal.error?.message).not.toContain(org.id);
        expect(refusal.error?.message).not.toContain(org.name);
      }
    }
    expect((await answer("brand_create", { ...brand, orgId: south.id })).error?.code).toBe("forbidden");
    expect(await store.listBrands(north.id)).toEqual([]);
    expect((await answer("brand_create", { ...brand, orgId: north.id })).data).toMatchObject({ brand });
    expect((await answer("brands_list", {}, south.id)).data).toEqual({ brands: [] });
    expect((await answer("brands_list", {}, north.id)).data).toMatchObject({ brands: [brand] });
    expect((await answer("brands_list")).error?.code).toBe("invalid_arguments");
    expect((await call("brands_list", { orgId: south.id }, north.id)).status).toBe(403);
    for (const org of [hidden, closed, foreign]) {
      expect((await call("workspaces_list", {}, org.id)).status).toBe(403);
      expect((await call("brands_list", { orgId: org.id })).status).toBe(403);
    }
    await store.revokeAgentGrant(south.id, "owner", read.id);
    expect((await answer("workspaces_list")).data).toEqual({ workspaces: choices.slice(0, 1) });
    expect((await answer("workspace_ping")).data).toMatchObject({ orgId: north.id });
    expect((await call("brands_list", {}, south.id)).status).toBe(403);
    for (const orgId of [south.id, "", "invalid", null, 1]) {
      expect((await call("brand_create", { ...brand, orgId })).status).toBe(403);
    }
    expect(await store.listBrands(north.id)).toHaveLength(1);
    await store.revokeAgentGrant(north.id, "owner", full.id);
    expect((await call("workspaces_list")).status).toBe(403);
    expect((await call("workspace_ping")).status).toBe(403);
  });

  it("asks an Owner or Admin for a second sign-in step at the sensitive acts and in MCP, and nowhere else", async () => {
    // Ways this could fail, written before the code:
    //  1. an Owner or Admin with no authenticator app stores a key, allows an AI app, changes people or ends the
    //     workspace
    //  9. a new Owner is asked before the first brief, so sign-up is not free of the set-up
    // 10. a sensitive route is added to the list in name only, and the act still happens
    //  2. the same person gets in through a connected AI app instead of the web app
    //  3. a Member or a client reviewer is locked out (the rule is for Owner and Admin only)
    //  4. the person cannot list or make a workspace, so the set-up screen can never show
    //  5. the refusal looks like any other 403, so the web app cannot tell the person what to do
    //  6. a fault of the sign-in service lets the person in (must fail closed)
    //  7. a person who has just set it up stays locked out
    //  8. an Owner who joins a second workspace as a Member is asked there too
    const APP = "https://claude.ai/oauth/claude-code-client-metadata";
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("owner", "o@example.test", { name: "Mine", slug: "mine" });
    const other = await store.createOrg("someone", "s@example.test", { name: "Other", slug: "other" });
    const add = (orgId: string, userSub: string, role: string) =>
      store.addMembershipForTest({ orgId, userSub, email: `${userSub}@example.test`, role, status: "active" } as MembershipRecord);
    await add(org.id, "admin", "admin");
    await add(org.id, "member", "member");
    await add(org.id, "reviewer", "client_reviewer");
    await add(other.id, "owner", "member");
    await store.createAgentGrant(org.id, "owner", { clientIdUrl: APP, scopeMode: "owner_equivalent" });
    const on = new Set<string>();
    let broken = false;
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      webClientId: "web",
      verifyToken: async (t) => {
        const [sub, via] = t.split(":");
        return { sub: sub!, scope: "papa/org", clientId: via === "ai" ? APP : "web" };
      },
      hasMfa: async (sub) => {
        if (broken) throw new Error("sign-in service is down");
        return on.has(sub);
      },
    });
    const get = (who: string, path: string) => app.request(path, { headers: { authorization: `Bearer ${who}` } });
    const brands = (who: string, orgId = org.id) => get(who, `/v1/orgs/${orgId}/brands`);
    const mcp = (who: string) =>
      app.request("https://api.example.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${who}:ai`, "x-papa-org-id": org.id },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_ping", arguments: {} } }),
      });

    const send = (who: string, method: string, path: string, body?: unknown) =>
      app.request(`/v1/orgs/${org.id}${path}`, {
        method,
        headers: { authorization: `Bearer ${who}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    // A bad body: 400 once the person is let through, so nothing is written by this probe.
    const key = (who: string) => send(who, "PUT", "/byok/fal", {});
    const sensitive: Array<[string, string, unknown]> = [
      ["PUT", "/byok/fal", { apiKey: "fal-key-of-a-test-0123456789" }],
      ["DELETE", "/byok/fal", undefined],
      ["POST", "/agent-grants", { clientIdUrl: "https://chatgpt.com/oauth/client.json", scopeMode: "read_only" }],
      ["POST", "/agent-grants/approve", { request: "x", scopeMode: "read_only" }],
      ["POST", "/invites", { email: "new@example.test", role: "member" }],
      ["PATCH", "/members/member", { role: "admin" }],
      ["DELETE", "/members/member", undefined],
    ];
    for (const who of ["owner", "admin"]) {
      for (const [method, path, body] of sensitive) {
        const res = await send(who, method, path, body);
        expect(res.status, `${who} ${method} ${path}`).toBe(403);
        expect(((await res.json()) as { error: string }).error, `${who} ${method} ${path}`).toBe("email_code_required");
      }
    }
    const end = await send("owner", "DELETE", "", { confirmSlug: "mine" });
    expect(((await end.json()) as { error: string }).error).toBe("email_code_required");
    expect(await store.listByokKeys(org.id)).toHaveLength(0);
    expect((await store.listAgentGrants(org.id)).filter((g) => g.status === "active")).toHaveLength(1);
    expect(await store.listInvites(org.id)).toHaveLength(0);
    expect((await store.getMembership(org.id, "member"))?.role).toBe("member");

    // The everyday workspace is open with no set-up: read, write, and take access away.
    for (const who of ["owner", "admin"]) expect((await brands(who)).status, who).toBe(200);
    const write = await send("owner", "POST", "/brands", { name: "Kopi", slug: "kopi" });
    expect(write.status).toBe(201);
    expect((await get("owner", `/v1/orgs/${org.id}/byok`)).status).toBe(200);
    expect((await get("owner", `/v1/orgs/${org.id}/members`)).status).toBe(200);
    // Taking access away needs no app: disconnect an AI app, then put it back for the checks below.
    const [connected] = await store.listAgentGrants(org.id);
    expect((await send("admin", "POST", `/agent-grants/${connected!.id}/revoke`)).status).toBe(200);
    expect(await store.findActiveAgentGrant(org.id, APP)).toBeNull();
    await store.createAgentGrant(org.id, "owner", { clientIdUrl: APP, scopeMode: "owner_equivalent" });
    // A Member's refusal is about the role, not the app.
    expect(((await (await key("member")).json()) as { error: string }).error).toBe("forbidden");
    // An Admin may leave with no set-up.
    expect((await send("admin", "DELETE", "/members/admin")).status).toBe(200);
    await add(org.id, "admin", "admin");
    // An AI app the person allowed needs nothing more: the device was proved at "Allow".
    expect((await mcp("owner")).status).toBe(200);

    expect((await brands("member")).status).toBe(200);
    expect((await brands("reviewer")).status).toBe(200);
    expect((await brands("owner", other.id)).status).toBe(200);
    expect((await get("owner", "/v1/orgs")).status).toBe(200);

    // The app is on, but with no recovery code a lost phone would have no way back: still refused.
    on.add("owner");
    for (const res of [await key("owner"), await mcp("owner")]) {
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("recovery_codes_required");
    }
    await store.replaceMfaRecoveryCodes("owner", ["hash-of-a-code"]);
    expect((await key("owner")).status).toBe(400);
    expect((await mcp("owner")).status).toBe(200);
    expect((await key("admin")).status).toBe(403);
    // The last code is spent: refused again until new ones are made.
    expect(await store.useMfaRecoveryCode("owner", "hash-of-a-code")).toBe(true);
    expect(((await (await key("owner")).json()) as { error: string }).error).toBe("recovery_codes_required");
    await store.replaceMfaRecoveryCodes("owner", ["hash-of-a-new-code"]);

    broken = true;
    expect((await key("owner")).status).toBe(500);
    expect((await mcp("owner")).status).toBe(500);
    expect((await brands("owner")).status).toBe(200);
    expect((await brands("member")).status).toBe(200);
  });

  it("keeps a yes about MFA for a minute, never keeps a no, and passes on a fault of the user pool", async () => {
    // Ways this could fail, written before the code:
    //  1. a "no" is kept, so a person who has just set it up stays locked out
    //  2. a "yes" is kept for ever, so a person who switched it off stays in
    //  3. a fault of the user pool is read as yes or as no, not thrown
    //  4. a full cache drops the answers that are still good
    let now = 1_000_000;
    let reads = 0;
    let fail = false;
    const settings = new Map<string, string[]>();
    const check = createCognitoMfaChecker({
      region: "ap-southeast-2",
      userPoolId: "pool",
      now: () => now,
      readSettings: async (sub) => {
        reads += 1;
        if (fail) throw new Error("user pool is down");
        return settings.get(sub) ?? [];
      },
    });
    expect(await check("a")).toBe(false);
    expect(await check("a")).toBe(false);
    expect(reads).toBe(2);
    settings.set("a", ["SOFTWARE_TOKEN_MFA"]);
    expect(await check("a")).toBe(true);
    expect(await check("a")).toBe(true);
    expect(reads).toBe(3);
    // A recovery code switched the app off: the kept "yes" is dropped at once in this instance.
    settings.delete("a");
    check.forget!("a");
    expect(await check("a")).toBe(false);
    settings.set("a", ["SOFTWARE_TOKEN_MFA"]);
    expect(await check("a")).toBe(true);
    reads = 3;
    settings.delete("a");
    now += 59_000;
    expect(await check("a")).toBe(true);
    now += 2_000;
    expect(await check("a")).toBe(false);
    expect(reads).toBe(4);

    settings.set("b", ["SOFTWARE_TOKEN_MFA"]);
    expect(await check("b")).toBe(true);
    fail = true;
    expect(await check("b")).toBe(true);
    await expect(check("c")).rejects.toThrow("user pool is down");
    now += 61_000;
    await expect(check("b")).rejects.toThrow("user pool is down");
    fail = false;

    // 1000 people who are past their minute fill the cache; one who is not must stay.
    for (let i = 0; i < 999; i += 1) {
      settings.set(`old-${i}`, ["SOFTWARE_TOKEN_MFA"]);
      await check(`old-${i}`);
    }
    now += 30_000;
    settings.set("fresh", ["SOFTWARE_TOKEN_MFA"]);
    await check("fresh");
    now += 31_000;
    settings.set("last", ["SOFTWARE_TOKEN_MFA"]);
    await check("last");
    reads = 0;
    expect(await check("fresh")).toBe(true);
    expect(reads).toBe(0);
  });

  it("does not trust a kept yes on another warm instance after a recovery", async () => {
    // Found by the live test on a11-dev. Ways this could fail:
    //  1. an instance that did not serve the recovery keeps its "yes" and asks for codes, not for a new app
    //  2. that instance makes new codes for an app that is already off
    //  3. the fresh read costs a call to the user pool on every request of a person in good standing
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("owner", "o@example.test", { name: "Mine", slug: "mine" });
    const settings = new Map<string, string[]>([["owner", ["SOFTWARE_TOKEN_MFA"]]]);
    let reads = 0;
    const instance = () =>
      createApp({
        stage: "test",
        region: "ap-southeast-2",
        store,
        webClientId: "web",
        verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
        hasMfa: createCognitoMfaChecker({
          region: "ap-southeast-2",
          userPoolId: "pool",
          readSettings: async (sub) => {
            reads += 1;
            return settings.get(sub) ?? [];
          },
        }),
        mfaRecovery: {
          findUserSub: async () => "owner",
          switchOff: async (sub) => void settings.delete(sub),
          findEmail: async () => null,
          signOutEverywhere: async () => undefined,
          lockOutStrangers: async () => true,
        },
      });
    const [a, b] = [instance(), instance()];
    const auth = { authorization: "Bearer owner" };
    // A sensitive act with a bad body: 400 when the person is let through, so nothing is written.
    const sensitive = async (app: typeof a) => {
      const res = await app.request(`/v1/orgs/${org.id}/byok/fal`, { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
      return res.status === 400 ? new Response(null, { status: 200 }) : res;
    };
    const make = (app: typeof a) => app.request("/v1/mfa/recovery-codes", { method: "POST", headers: auth });

    const codes = ((await (await make(a)).json()) as { codes: string[] }).codes;
    expect((await sensitive(a)).status).toBe(200);
    expect((await sensitive(b)).status).toBe(200);
    const before = reads;
    expect((await sensitive(b)).status).toBe(200);
    expect(reads).toBe(before);

    const res = await a.request("/v1/mfa/recover", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "o@example.test", code: codes[0] }),
    });
    expect(res.status).toBe(200);
    const refused = await sensitive(b);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe("email_code_required");
    expect((await make(b)).status).toBe(409);
    expect(await store.countMfaRecoveryCodes("owner")).toBe(0);
  });

  it("asks an Owner with no authenticator app for a code from the inbox, once per device, for 30 days", async () => {
    // Ways this can fail, written before the code:
    //  1. a sensitive act runs with no code, a wrong code, an old code, or a code of another person
    //  2. the code works twice, or still works after five wrong tries
    //  3. more than five codes are mailed to one person in an hour
    //  4. the code is in an answer of the API, so a stranger with the password reads it with no inbox
    //  5. a device is still good after 30 days
    //  6. the device of one person opens the account of another
    //  7. a made-up or empty device value is taken as proved
    //  8. the code of an authenticator set-up proves a device, or the other way round
    //  9. "This was not me" or "forget my devices" leaves a device good
    // 10. the server keeps the device's secret itself, not its hash
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("owner", "o@example.test", { name: "Mine", slug: "mine" });
    await store.addMembershipForTest({ orgId: org.id, userSub: "other", email: "x@example.test", role: "admin", status: "active" } as MembershipRecord);
    const emails: Record<string, string> = { owner: "o@example.test", other: "x@example.test" };
    const mails: MfaMail[] = [];
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      webClientId: "web",
      webAppUrl: "https://app.example.test",
      verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
      hasMfa: async () => false,
      mfaRecovery: {
        findUserSub: async (email) => Object.entries(emails).find(([, e]) => e === email)?.[0] ?? null,
        switchOff: async () => undefined,
        findEmail: async (sub) => emails[sub] ?? null,
        signOutEverywhere: async () => undefined,
        lockOutStrangers: async () => true,
      },
      sendMfaMail: async (mail) => {
        mails.push(mail);
        return true;
      },
    });
    const call = (method: string, path: string, who: string, body?: unknown, device?: string) =>
      app.request(path, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${who}`, ...(device === undefined ? {} : { "x-papa-device": device }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;
    // A bad body: 400 once the person is let through, so the probe writes nothing.
    const act = (who: string, device?: string) => call("PUT", `/v1/orgs/${org.id}/byok/fal`, who, {}, device);
    const ask = (who: string) => call("POST", "/v1/security/email-code", who);
    const verify = (who: string, code: string) => call("POST", "/v1/security/email-code/verify", who, { code });
    const lastCode = () => {
      const mail = mails.at(-1)!;
      if (mail.kind !== "act_code") throw new Error("the last mail has no code");
      return mail.code;
    };
    const deviceOf = async (res: Response) => ((await res.json()) as { deviceToken: string }).deviceToken;

    // 1 and 7. No device, an empty one and a made-up one.
    for (const device of [undefined, "", "x", "A".repeat(43)]) expect(await errorOf(await act("owner", device))).toBe("email_code_required");
    expect(await errorOf(await verify("owner", "000000"))).toBe("email_code_wrong");

    // 4. The answer does not hold the code.
    const asked = await ask("owner");
    expect(await asked.text()).toBe('{"sent":true}');
    expect(mails[0]).toMatchObject({ kind: "act_code", to: "o@example.test" });
    const first = lastCode();

    // 1. Another person's code does not fit, and a wrong code does not.
    await ask("other");
    expect(await errorOf(await verify("owner", lastCode() === first ? "x" : lastCode()))).toBe("email_code_wrong");
    expect(await errorOf(await verify("owner", first === "111111" ? "222222" : "111111"))).toBe("email_code_wrong");
    // 8. The code of this act does not make recovery codes, and a set-up code does not prove a device.
    expect(await store.useMfaInboxCode("owner", hashInboxCode("owner", first))).toBe(false);

    // The right code proves the device, and the act goes on.
    const proved = await verify("owner", first);
    expect(proved.status).toBe(200);
    const device = await deviceOf(proved);
    expect(device).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await act("owner", device)).status).toBe(400);
    // 10. Only the hash is kept.
    expect(await store.hasTrustedDevice("owner", device)).toBe(false);
    // 2. The code works once.
    expect(await errorOf(await verify("owner", first))).toBe("email_code_wrong");
    // 6. The device of one person does not open another person's account.
    expect(await errorOf(await act("other", device))).toBe("email_code_required");

    // 2. Five wrong tries end the code.
    await ask("owner");
    const dead = lastCode();
    for (let i = 0; i < 5; i += 1) await verify("owner", dead === "111111" ? "222222" : "111111");
    expect(await errorOf(await verify("owner", dead))).toBe("email_code_wrong");

    // 1. An old code.
    await ask("owner");
    const old = lastCode();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
      expect(await errorOf(await verify("owner", old))).toBe("email_code_wrong");
      // 5. The device is good on day 29 and not after day 30.
      vi.setSystemTime(Date.now() + 29 * 24 * 3600_000);
      expect((await act("owner", device)).status).toBe(400);
      vi.setSystemTime(Date.now() + 24 * 3600_000);
      expect(await errorOf(await act("owner", device))).toBe("email_code_required");

      // 3. Five codes in an hour, not six.
      for (let i = 0; i < 5; i += 1) expect((await ask("owner")).status).toBe(200);
      expect((await ask("owner")).status).toBe(429);

      // 9. "Forget my devices" ends each of them.
      const again = await deviceOf(await verify("owner", lastCode()));
      expect((await act("owner", again)).status).toBe(400);
      expect((await call("DELETE", "/v1/security/devices", "owner")).status).toBe(200);
      expect(await errorOf(await act("owner", again))).toBe("email_code_required");
    } finally {
      vi.useRealTimers();
    }
    expect((await store.listAuditEvents(org.id)).map((e) => e.action)).toEqual(expect.arrayContaining(["security.device_remembered", "security.devices_forgotten"]));

    // 9. "This was not me" and a used recovery code end each device. The code row is the person's own.
    for (const end of ["undo", "recover"] as const) {
      await store.addTrustedDevice("owner", hashDeviceToken("owner", "B".repeat(43))!, 60_000, 10);
      expect((await act("owner", "B".repeat(43))).status).toBe(400);
      if (end === "undo") {
        const token = newUndoToken("owner");
        await store.addMfaUndoLink("owner", readUndoToken(token)!.tokenHash, 60_000);
        expect((await call("POST", "/v1/mfa/undo", "owner", { token })).status).toBe(200);
      } else {
        await store.replaceMfaRecoveryCodes("owner", [hashRecoveryCode("owner", "AAAA-AAAA-AAAA-AAAA")]);
        emails.owner = "o@example.test";
        expect((await call("POST", "/v1/mfa/recover", "owner", { email: "o@example.test", code: "AAAA-AAAA-AAAA-AAAA" })).status).toBe(200);
      }
      expect(await errorOf(await act("owner", "B".repeat(43))), end).toBe("email_code_required");
    }
    expect(await store.listByokKeys(org.id)).toHaveLength(0);
  });

  it("asks for a code from the inbox before the first recovery codes, and a link from that inbox switches the app off", async () => {
    // Ways this can fail, written before the code:
    //  1. recovery codes are made with no inbox code, a wrong one, an old one, or one of another person
    //  2. the inbox code works twice, or still works after five wrong tries
    //  3. more than five codes are mailed to one person in an hour
    //  4. the code or the link is in an answer of the API, so the person who asks reads it with no inbox
    //  5. a link works twice, works for another person, or works after a recovery code was used
    //  6. the lost-phone form mails a link for an app the person confirmed, or tells a known address from an unknown one
    //  7. a used link leaves the app on, a sign-in alive, the old password good, or the recovery codes usable
    //  8. a person with recovery codes is asked for an inbox code to make new ones
    //  9. a fault of the mail service leaves a code open that nobody received, with no way to ask again
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("owner", "o@example.test", { name: "Mine", slug: "mine" });
    const on = new Set<string>(["owner", "other"]);
    const emails: Record<string, string> = { owner: "o@example.test", other: "x@example.test" };
    const lockedOut: string[] = [];
    const mails: MfaMail[] = [];
    let mailDown = false;
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      webClientId: "web",
      webAppUrl: "https://app.example.test",
      undoLinkAnswerMs: 0,
      verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
      hasMfa: async (sub) => on.has(sub),
      mfaRecovery: {
        findUserSub: async (email) => Object.entries(emails).find(([, e]) => e === email)?.[0] ?? null,
        switchOff: async (sub) => void on.delete(sub),
        findEmail: async (sub) => emails[sub] ?? null,
        signOutEverywhere: async () => undefined,
        lockOutStrangers: async (sub) => {
          lockedOut.push(sub);
          return true;
        },
      },
      sendMfaMail: async (mail) => {
        if (mailDown) return false;
        mails.push(mail);
        return true;
      },
    });
    const post = (path: string, who: string | null, body?: unknown) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const make = (who: string, inboxCode?: string) => post("/v1/mfa/recovery-codes", who, inboxCode === undefined ? undefined : { inboxCode });
    const ask = (who: string) => post("/v1/mfa/inbox-code", who);
    const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;
    const lastCode = () => {
      const mail = mails.at(-1)!;
      if (mail.kind !== "inbox_code") throw new Error("the last mail has no code");
      return mail.code;
    };
    const tokenOf = (mail: MfaMail) => ("link" in mail ? mail.link.split("#")[1]! : "");
    const storeKey = () => app.request(`/v1/orgs/${org.id}/byok/fal`, { method: "PUT", headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: "{}" });

    // 1. No code, a wrong code: no recovery codes, so the sensitive acts stay shut.
    expect(await errorOf(await make("owner"))).toBe("inbox_code_required");
    expect(await errorOf(await make("owner", "123456"))).toBe("inbox_code_wrong");
    expect(await errorOf(await storeKey())).toBe("recovery_codes_required");

    // 4. The answer holds neither the code nor the link.
    const asked = await ask("owner");
    expect(asked.status).toBe(200);
    expect(await asked.text()).toBe('{"sent":true}');
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ kind: "inbox_code", to: "o@example.test" });
    expect(`#${tokenOf(mails[0]!)}`).toMatch(/^#owner\.[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(mails[0])).toContain("https://app.example.test/not-me#owner.");

    // 1. Another person's code does not fit.
    await ask("other");
    expect(await errorOf(await make("owner", lastCode()))).toBe("inbox_code_wrong");

    // 2. Five wrong tries end the code, the right one included.
    await ask("owner");
    const dead = lastCode();
    const wrong = dead === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i += 1) expect(await errorOf(await make("owner", wrong))).toBe("inbox_code_wrong");
    expect(await errorOf(await make("owner", dead))).toBe("inbox_code_wrong");

    // 1 and 2. A new code ends the old one, works once, and the person is told the app was added.
    await ask("owner");
    const old = lastCode();
    await ask("owner");
    expect(await errorOf(await make("owner", old === lastCode() ? "x" : old))).toBe("inbox_code_wrong");
    const good = lastCode();
    const made = await make("owner", ` ${good.slice(0, 3)} ${good.slice(3)} `);
    expect(made.status).toBe(200);
    expect(((await made.json()) as { codes: string[] }).codes).toHaveLength(10);
    expect(mails.at(-1)).toMatchObject({ kind: "app_added", to: "o@example.test" });
    expect((await storeKey()).status).toBe(400);

    // 8. With codes, new codes need no inbox code, and no code is mailed.
    expect(await errorOf(await ask("owner"))).toBe("not_needed");
    expect((await make("owner")).status).toBe(200);
    expect((await make("owner", good)).status).toBe(200);

    // 3. The sixth code of the hour is refused. "other" has had one.
    for (let i = 0; i < 4; i += 1) expect((await ask("other")).status).toBe(200);
    const before = mails.length;
    expect((await ask("other")).status).toBe(429);
    expect(mails).toHaveLength(before);

    // 6. The lost-phone form: one answer for every address. No mail for a confirmed app or an unknown address.
    const lost = (email: string) => post("/v1/mfa/undo-link", null, { email });
    const answers = await Promise.all([lost("o@example.test"), lost("nobody@example.test"), lost("x@example.test")].map(async (r) => `${(await r).status} ${await (await r).text()}`));
    expect(new Set(answers)).toEqual(new Set(['200 {"ok":true}']));
    expect(mails.slice(before).map((m) => `${m.kind} ${m.to}`)).toEqual(["undo_link x@example.test"]);
    expect((await post("/v1/mfa/undo-link", null, { email: "" })).status).toBe(400);

    // 5. A link of another person, a changed link and no link: refused, nothing switched off.
    const undo = (token: unknown) => post("/v1/mfa/undo", null, { token });
    const ownerLink = tokenOf(mails.find((m) => m.kind === "app_added")!);
    for (const bad of [ownerLink.replace(/^owner/, "other"), `${ownerLink.slice(0, -1)}${ownerLink.endsWith("A") ? "B" : "A"}`, "", 7, "owner.short"]) {
      expect(await errorOf(await undo(bad))).toBe("link_refused");
    }
    expect(on.has("owner")).toBe(true);
    expect(lockedOut).toEqual([]);

    // 7. The link: app off, every sign-in ended, a new password asked, the codes gone, Activity says so. Once.
    const [used, twin] = await Promise.all([undo(ownerLink), undo(ownerLink)]);
    expect(twin.status).toBe(400);
    expect(await used.json()).toEqual({ ok: true, newPasswordAsked: true });
    expect(on.has("owner")).toBe(false);
    expect(lockedOut).toEqual(["owner"]);
    expect(await store.countMfaRecoveryCodes("owner")).toBe(0);
    expect((await store.listAuditEvents(org.id)).map((e) => e.action)).toContain("mfa.app_off_by_link");
    expect(await errorOf(await undo(ownerLink))).toBe("link_refused");
    // The earlier links of that set-up ended with it.
    expect(await errorOf(await undo(tokenOf(mails[0]!)))).toBe("link_refused");
    expect(await errorOf(await storeKey())).toBe("email_code_required");

    // 5. A recovery code ends the links of the lost app, so they cannot switch the next app off.
    on.add("owner");
    await ask("owner");
    const [paper] = ((await (await make("owner", lastCode())).json()) as { codes: string[] }).codes;
    const stale = tokenOf(mails.at(-1)!);
    expect((await post("/v1/mfa/recover", null, { email: "o@example.test", code: paper })).status).toBe(200);
    on.add("owner");
    expect(await errorOf(await undo(stale))).toBe("link_refused");
    expect(on.has("owner")).toBe(true);

    // 9. The mail service is down: the person is told, and can ask again.
    mailDown = true;
    expect(await errorOf(await ask("owner"))).toBe("mail_failed");
    mailDown = false;
    expect((await ask("owner")).status).toBe(200);
    expect((await make("owner", lastCode())).status).toBe(200);
  });

  it("lets a person with a recovery code switch a lost authenticator app off, once per code", async () => {
    // Ways this could fail, written before the code:
    //  1. codes are made for a person with no authenticator app (codes with nothing to recover)
    //  2. a code works twice, or old codes still work after new ones are made
    //  3. a code of one person works for another person's address
    //  4. the answer tells an unknown address from a wrong code
    //  5. guesses are not limited, or the limit of one address locks another
    //  6. a fault while switching off burns the code
    //  7. a code opens a workspace by itself (it must only switch the app off)
    //  8. an outside AI app's token makes or counts codes
    //  9. the use of a code is missing from Activity
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("owner", "o@example.test", { name: "Mine", slug: "mine" });
    const on = new Set<string>(["owner", "other"]);
    const subs: Record<string, string> = { "o@example.test": "owner", "x@example.test": "other" };
    let failSwitchOff = false;
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      webClientId: "web",
      verifyToken: async (t) => {
        const [sub, via] = t.split(":");
        return { sub: sub!, scope: "papa/org", clientId: via === "ai" ? "https://ai.example.test/client" : "web" };
      },
      hasMfa: async (sub) => on.has(sub),
      mfaRecovery: {
        findUserSub: async (email) => subs[email] ?? null,
        switchOff: async (sub) => {
          if (failSwitchOff) throw new Error("sign-in service is down");
          on.delete(sub);
        },
        findEmail: async () => null,
        signOutEverywhere: async () => undefined,
        lockOutStrangers: async () => true,
      },
    });
    const make = (who: string) => app.request("/v1/mfa/recovery-codes", { method: "POST", headers: { authorization: `Bearer ${who}` } });
    const recover = (email: string, code: string) =>
      app.request("/v1/mfa/recover", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, code }) });
    const remaining = async (who: string) =>
      ((await (await app.request("/v1/mfa/recovery-codes", { headers: { authorization: `Bearer ${who}` } })).json()) as { remaining: number }).remaining;

    expect((await make("member")).status).toBe(409);
    expect((await make("owner:ai")).status).toBe(401);
    const first = ((await (await make("owner")).json()) as { codes: string[] }).codes;
    expect(first).toHaveLength(10);
    expect(new Set(first).size).toBe(10);
    for (const code of first) expect(code).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}(-[2-9A-HJKMNP-TV-Z]{4}){3}$/);
    const codes = ((await (await make("owner")).json()) as { codes: string[] }).codes;
    expect(await remaining("owner")).toBe(10);
    const theirs = ((await (await make("other")).json()) as { codes: string[] }).codes;

    // Unknown address, wrong code, old code and another person's code: one answer, nothing switched off.
    const answers = await Promise.all([
      recover("nobody@example.test", codes[0]!),
      recover("o@example.test", "AAAAA-AAAAA"),
      recover("o@example.test", first[0]!),
      recover("o@example.test", theirs[0]!),
    ]);
    const bodies = await Promise.all(answers.map((r) => r.text()));
    expect(answers.map((r) => r.status)).toEqual([400, 400, 400, 400]);
    expect(new Set(bodies).size).toBe(1);
    expect(on.has("owner")).toBe(true);

    // A fault while switching off gives the code back.
    failSwitchOff = true;
    expect((await recover("o@example.test", codes[0]!)).status).toBe(500);
    expect(await remaining("owner")).toBe(10);
    expect((await store.listAuditEvents(org.id)).map((e) => e.action)).not.toContain("mfa.recovery_code_used");
    failSwitchOff = false;

    // Typed in lower case with no dash: the code works, once.
    const ok = await recover("O@Example.test ", codes[0]!.toLowerCase().replaceAll("-", ""));
    expect(ok.status).toBe(200);
    expect(on.has("owner")).toBe(false);
    expect(await remaining("owner")).toBe(0);
    // The code switched the app off and nothing else: the Owner is refused a sensitive act until a new app is set up.
    const key = await app.request(`/v1/orgs/${org.id}/byok/fal`, { method: "PUT", headers: { authorization: "Bearer owner", "content-type": "application/json" }, body: "{}" });
    expect(key.status).toBe(403);
    expect((await store.listAuditEvents(org.id)).map((e) => e.action)).toContain("mfa.recovery_code_used");

    // The fifth try of the hour was the good one. The next is refused, even with a good code.
    const sixth = await recover("o@example.test", codes[1]!);
    expect(sixth.status).toBe(429);
    expect(await remaining("owner")).toBe(0);
    // Another address has its own count.
    expect((await recover("x@example.test", theirs[0]!)).status).toBe(200);
    // The end of a recovery deletes a list only when it holds a spent code. A list with none stays.
    await store.replaceMfaRecoveryCodes("member", ["new-list"]);
    await store.finishMfaRecovery("member");
    expect(await store.countMfaRecoveryCodes("member")).toBe(1);
    expect((await recover("x@example.test", theirs[0]!)).status).toBe(400);
  });

});

describe("reject a draft in the app", () => {
  it("is the team's: it needs the seen image, keeps the reasons, and never touches a draft with a final", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      webClientId: "web-client-1",
      store,
      verifyToken: async (token) => {
        if (token === "owner-web") return { sub: "sub-owner", email: "owner@example.test", scope: "papa/org", clientId: "web-client-1" };
        if (token === "reviewer-web") return { sub: "sub-rev", email: "rev@example.test", scope: "papa/org", clientId: "web-client-1" };
        return null;
      },
    });
    const org = await store.createOrg("sub-owner", "owner@example.test", { name: "Roast Co", slug: "roast-co" });
    await store.addMembershipForTest({ orgId: org.id, userSub: "sub-rev", email: "rev@example.test", role: "client_reviewer", status: "active" });
    const brand = await store.createBrand(org.id, "sub-owner", { name: "Roast", slug: "roast" });
    const product = (await store.createProduct(org.id, "sub-owner", { brandId: brand.id, name: "Cold brew", slug: "cold-brew", summary: "" }))!;
    const { batch } = (await store.createBatch(org.id, "sub-owner", {
      brandId: brand.id,
      productId: product.id,
      treatment: "wild",
      title: "Cold brew",
      prompt: "A dark glass bottle of cold brew.",
      look: "colour_block",
      verifiedFactIds: [],
      draftCount: 1,
    })) as CreatedBatch;
    const [draft] = await store.listCreatives(org.id, batch.id);
    const held = (store as unknown as { creativesList: CreativeRecord[] }).creativesList.find((c) => c.id === draft!.id)!;
    held.mediaKey = "media/draft.png";
    held.qaStatus = "pass";
    const decide = (who: string, body: Record<string, unknown>) =>
      app.request(`https://api.example.test/v1/orgs/${org.id}/creatives/${draft!.id}/approval`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${who}` },
        body: JSON.stringify(body),
      });

    // A client reviewer approves or asks for changes; only the team rejects or moves a draft back.
    expect((await decide("reviewer-web", { approvalState: "rejected", reviewedMediaKey: "media/draft.png" })).status).toBe(403);
    expect((await decide("reviewer-web", { approvalState: "pending", reviewedMediaKey: "media/draft.png" })).status).toBe(403);
    // Not on an image the person did not see.
    expect((await decide("owner-web", { approvalState: "rejected" })).status).toBe(409);
    // Reason chips go only with a rejection.
    expect((await decide("owner-web", { approvalState: "approved", reviewedMediaKey: "media/draft.png", rejectKinds: ["label"] })).status).toBe(400);
    const no = await decide("owner-web", { approvalState: "rejected", reviewedMediaKey: "media/draft.png", rejectKinds: ["weak_idea"], note: "Too plain." });
    expect(no.status).toBe(200);
    expect(((await no.json()) as { creative: CreativeRecord }).creative).toMatchObject({ approvalState: "rejected", rejectKinds: ["weak_idea"] });
    expect((await store.listAuditEvents(org.id, 1))[0]).toMatchObject({ action: "creative.rejected", metadata: { kinds: ["weak_idea"] } });
    // Move back, approve, make the final: then the draft cannot be rejected.
    expect((await decide("owner-web", { approvalState: "pending", reviewedMediaKey: "media/draft.png" })).status).toBe(200);
    expect((await decide("owner-web", { approvalState: "approved", reviewedMediaKey: "media/draft.png" })).status).toBe(200);
    expect((await store.promoteToFinal(org.id, "sub-owner", draft!.id)).ok).toBe(true);
    const late = await decide("owner-web", { approvalState: "rejected", reviewedMediaKey: "media/draft.png" });
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({ error: "has_final", message: "This draft has a final. Ask for changes on the final, or delete it first." });
  });
});

describe("the Studio's views through MCP", () => {
  it("filters creatives_list like the app, keeps only new ones with since, and counts each brief", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("user-a", "a@example.test", { name: "Tenant A", slug: "tenant-a" });
    const brand = await store.createBrand(org.id, "user-a", { name: "Oaty", slug: "oaty" });
    const product = (await store.createProduct(org.id, "user-a", { brandId: brand.id, name: "Oat bar", slug: "oat-bar", summary: "" }))!;
    const { batch } = (await store.createBatch(org.id, "user-a", {
      brandId: brand.id,
      productId: product.id,
      treatment: "wild",
      title: "Round 1",
      prompt: "A giant oat bar",
      look: "colour_block",
      verifiedFactIds: [],
      draftCount: 6,
    })) as CreatedBatch;
    const list = (store as unknown as { creativesList: CreativeRecord[] }).creativesList.filter((c) => c.batchId === batch.id);
    const [waiting, rejected, failed, spare] = list;
    for (const c of [waiting!, rejected!, failed!]) {
      c.mediaKey = `media/${c.id}.png`;
      c.qaStatus = "pass";
    }
    rejected!.approvalState = "rejected";
    failed!.qaStatus = "fail";
    const tool = async (name: string, args: Record<string, unknown>) => {
      const ctx = { orgId: org.id, actorSub: "user-a", grantId: "grant-1", scopeMode: "read_only", store, production: { store } as unknown as ProductionDeps };
      const res = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, ctx);
      return mcpAnswer<{ creatives: CreativeRecord[]; batches: Array<{ id: string; counts: Record<string, unknown> }> }>(res.body);
    };
    const ids = async (args: Record<string, unknown>) => (await tool("creatives_list", { batchId: batch.id, ...args })).data!.creatives.map((c) => c.id);
    expect(await ids({ filter: "ready" })).toEqual([waiting!.id]);
    expect(await ids({ filter: "rejected" })).toEqual([rejected!.id]);
    expect(await ids({ filter: "failed" })).toEqual([failed!.id]);
    expect((await ids({})).length).toBe(6);
    expect(await ids({ filter: "ready" })).not.toContain(spare!.id);
    expect((await tool("creatives_list", { filter: "new" })).error?.code).toBe("invalid_arguments");
    expect((await tool("creatives_list", { since: "yesterday-ish" })).error?.code).toBe("invalid_arguments");
    // Date.parse takes this, but it is not an ISO 8601 time.
    expect((await tool("creatives_list", { since: "Dec 13 2026" })).error?.code).toBe("invalid_arguments");
    expect(await ids({ since: new Date(Date.now() + 60_000).toISOString() })).toEqual([]);
    expect((await ids({ since: "2000-01-01T00:00:00Z" })).length).toBe(6);
    const counts = async () => (await tool("batches_list", {})).data!.batches.find((b) => b.id === batch.id)!.counts;
    expect(await counts()).toMatchObject({ drafts: 6, withImage: 3, toReview: 1, approved: 0, rejected: 1, failed: 1, finals: 0, done: false });
    waiting!.approvalState = "approved";
    // The failed draft has an image and no decision, so the brief stays open until a person decides it.
    expect(await counts()).toMatchObject({ toReview: 0, approved: 1, rejected: 1, done: false });
    failed!.approvalState = "rejected";
    expect(await counts()).toMatchObject({ toReview: 0, approved: 1, rejected: 2, done: true });
  });
});

describe("brand ad rules", () => {
  it("ignores exclusions with no words, even when the copy is empty", () => {
    expect(copyIsExcluded(["", "!!!"])).toBe(false);
    expect(copyIsExcluded(["---"], "...", null)).toBe(false);
    expect(copyIsExcluded(["...", "free"], "Free today")).toBe(true);
  });

  async function setup() {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const actorSub = "team";
    const { id: orgId } = await store.createOrg(actorSub, "team@example.test", { name: "Studio", slug: "studio" });
    const brand = await store.createBrand(orgId, actorSub, { name: "Cold Brew", slug: "cold-brew" });
    const brandId = brand.id;
    const product = (await store.createProduct(orgId, actorSub, { brandId, name: "Bottle", slug: "bottle", summary: "" }))!;
    const brief = { brandId, productId: product.id, treatment: "headline", title: "Summer", prompt: "A bottle on ice", headline: "Cold brew", subline: "Ready today" };
    const jobs: Array<{ orgId: string; jobId: string; creativeId: string }> = [];
    const app = createApp({
      stage: "test", region: "ap-southeast-2", store,
      verifyToken: async () => ({ sub: actorSub, scope: "papa/org" }),
      enqueueRender: async (job) => { jobs.push(job); },
    });
    const call = async (path: string, body?: object, method = "POST") => app.request("/v1/orgs/" + orgId + path, {
      method, headers: { authorization: "Bearer team", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const patch = (body: object) => call("/brands/" + brandId, body, "PATCH");
    return { store, actorSub, orgId, brand, brandId, brief, call, patch, jobs };
  }

  it("shares the brand choice between REST and MCP and checks every idea with its inherited words", async () => {
    const { store, orgId, actorSub, brand, brandId, brief, call, patch } = await setup();
    const tool = async (name: string, args: object, scopeMode = "owner_equivalent") => {
      const res = await handleMcpMessage(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { orgId, actorSub, store, grantId: "grant", scopeMode },
      );
      return mcpAnswer<{ rulesVersion: string; rules: string; brands: unknown[] }>(res.body);
    };
    const settings = { noLogo: true, excludedPhrases: ["instant results"] };
    const webBrand = await call("/brands", { name: "Tea", slug: "tea", ...settings });
    expect(webBrand.status).toBe(201);
    expect(await webBrand.json()).toMatchObject({ brand: settings });
    const aiBrand = await tool("brand_create", { name: "Milk", slug: "milk", ...settings });
    expect(aiBrand.data).toMatchObject({ brand: settings });
    expect(brand).toMatchObject({ noLogo: false, excludedPhrases: [] });
    for (const excludedPhrases of [[" "], ["a\nb"], ["x".repeat(201)], Array(51).fill("fast")]) {
      expect((await patch({ noLogo: true, excludedPhrases })).status).toBe(400);
    }
    expect(brand.noLogo).toBe(false);
    const invalid = { excludedPhrases: ["valid", "—"] };
    expect(await (await patch(invalid)).json()).toMatchObject({
      issues: [{ path: ["excludedPhrases", 1], message: expect.stringContaining("word or number") }],
    });
    expect((await tool("brand_update", { brandId, ...invalid })).error?.message).toMatch(/excludedPhrases\.1.*word or number/);
    expect((await patch({ noLogo: true, excludedPhrases: ["  sugar free ", "café", "fast"] })).status).toBe(200);
    const audit = (await store.listAuditEvents(orgId)).find((event) => event.action === "brand.update");
    expect(audit?.metadata).toMatchObject({ noLogo: true, excludedPhraseCount: 3 });
    expect(audit?.metadata).not.toHaveProperty("excludedPhrases");
    expect((await tool("brands_list", {})).data?.brands).toContainEqual(
      expect.objectContaining({ id: brandId, noLogo: true, excludedPhrases: ["sugar free", "café", "fast"] }),
    );
    const rules = (await tool("rules_get", {})).data!;
    expect(rules.rules).toContain("excludedPhrases");
    expect(rules.rules).toContain("noLogo");
    const { rulesVersion } = rules;
    const scene = brief.prompt;
    const ideas = [{ scene }, { scene, headline: "SUGAR-free" }, { scene }];
    expect(await (await call("/batches", { ...brief, ideas })).json()).toMatchObject({ error: "copy_excluded" });
    expect((await tool("batch_create", { ...brief, rulesVersion, subline: "CAFE\u0301" })).error?.message).toContain("excludes");
    expect((await call("/batches", { ...brief, subline: "Free", ideas: [{ scene, headline: "Sugar" }] })).status).toBe(400);
    expect(await store.listBatches(orgId)).toHaveLength(0);
    expect((await call("/batches", { ...brief, headline: "Breakfast" })).status).toBe(201);
    expect((await call("/batches", { ...brief, headline: "Fast", treatment: "wild" })).status).toBe(201);
    const clear = { brandId, excludedPhrases: [] };
    expect((await tool("brand_update", clear, "read_only")).error?.code).toBe("forbidden");
    expect((await tool("brand_update", { ...clear, noLogo: "yes" })).error?.code).toBe("invalid_arguments");
    expect((await tool("brand_update", clear)).error).toBeUndefined();
    expect((await store.listAuditEvents(orgId))[0]?.metadata).toMatchObject({ excludedPhraseCount: 0 });
    expect(brand).toMatchObject({ noLogo: true, excludedPhrases: [] });
    expect((await call("/batches", { ...brief, ideas })).status).toBe(201);
  });

  it("checks the source draft's own words at promotion, final queue and file copy", async () => {
    const { store, orgId, actorSub, brief, call, patch, jobs } = await setup();
    const ideas = [{ scene: brief.prompt, headline: "Fresh today" }];
    const { draft } = await (await call("/batches", { ...brief, ideas })).json() as CreatedBatch;
    const job = await store.queueRenderJob(orgId, actorSub, draft.id);
    if (!job || typeof job === "string") throw new Error("Expected a draft job");
    const key = "media/approved.png";
    await store.completeRenderJob(orgId, job.id, draft.id, key, [], "pass");
    await store.setCreativeApproval(orgId, actorSub, draft.id, { approvalState: "approved", reviewedMediaKey: key });
    const exclude = () => patch({ excludedPhrases: ["fresh"] });
    const allow = () => patch({ excludedPhrases: ["cold brew"] });
    const promote = () => call("/creatives/" + draft.id + "/promote-final");
    await exclude();
    expect(await (await promote()).json()).toMatchObject({ error: "copy_excluded" });
    await allow();
    const { creative } = await (await promote()).json() as { creative: CreativeRecord };
    const render = () => call("/creatives/" + creative.id + "/render");
    await exclude();
    expect(await (await render()).json()).toMatchObject({ error: "copy_excluded" });
    expect(jobs).toHaveLength(0);
    await allow();
    expect((await render()).status).toBe(202);
    await exclude();
    const readMedia = vi.fn();
    await processRenderMessage({
      store, readMedia, uploadMedia: vi.fn(), fetchImageBytes: vi.fn(), invokePixels: vi.fn(),
      falClient: { renderFourByFive: vi.fn() },
    }, jobs.shift()!);
    expect(readMedia).not.toHaveBeenCalled();
    expect((await store.getCreativeWithBatch(orgId, creative.id))?.creative.failureReason).toContain("excludes");
  });

  it.each(["wild", "headline"])("honours noLogo on %s, including where a saved logo would fail placement", async (treatment) => {
    const { store, orgId, actorSub, brandId, brief, call, patch, jobs } = await setup();
    await store.storeByokKey(orgId, actorSub, { provider: "fal", apiKey: "test-only-placeholder" });
    for (const kind of ["logo", "product_lock"] as const) {
      const ref = (await store.createVisualReference(orgId, actorSub, {
        brandId, productId: brief.productId, kind, label: kind, contentType: "image/png",
      }))!;
      await store.verifyVisualReference(orgId, actorSub, ref.id, { width: 1024, height: 1280, aspectRatio: "4:5", status: "verified" });
    }
    const { drafts } = await (await call("/batches", { ...brief, treatment })).json() as CreatedBatch;
    const render = (draft: CreativeRecord) => call("/creatives/" + draft.id + "/render");
    const read = async (draft: CreativeRecord) => (await store.getCreativeWithBatch(orgId, draft.id))!.creative;
    const image = async () => ({ bytes: new Uint8Array([137, 80, 78, 71]), contentType: "image/png" });
    const compose = vi.fn(async (payload: Record<string, unknown>) => ({
      copy_exact: true,
      defects: payload.logo_key ? [{ code: "LOGO_NOT_PLACED", severity: "critical", message: "The logo did not fit." }] : [],
    }));
    const worker = {
      store,
      falClient: { renderFourByFive: vi.fn(async () => ({ imageUrl: "https://example.test/ad.png", width: 1024, height: 1280, stage: "draft" as const })) },
      fetchImageBytes: image, readMedia: image, uploadMedia: async () => {},
      invokePixels: async (payload: Record<string, unknown>) => payload.action === "compose_s3"
        ? compose(payload) : { ok: true, placeable: true, passes_product_lock: true },
    };
    const first = drafts[0]!;
    const second = drafts[1]!;
    await patch({ noLogo: true });
    expect((await render(first)).status).toBe(202);
    await processRenderMessage(worker, jobs.shift()!);
    expect(compose.mock.calls[0]![0]).not.toHaveProperty("logo_key");
    expect((await read(first)).qaDefects.map((d) => d.code)).not.toContain("LOGO_MISSING");
    expect((await read(first)).qaStatus).not.toBe("fail");
    await patch({ noLogo: false });
    expect((await render(second)).status).toBe(202);
    await processRenderMessage(worker, jobs.shift()!);
    expect(compose.mock.calls[1]![0]).toHaveProperty("logo_key");
    expect((await read(second)).qaStatus).toBe("fail");

    // A logo setting changed during composition must prevent publication for either treatment.
    const { draft: logoDraft } = await (await call("/batches", { ...brief, treatment })).json() as CreatedBatch;
    expect((await render(logoDraft)).status).toBe(202);
    const remove = vi.fn(async () => {});
    await processRenderMessage({
      ...worker, deleteMedia: remove,
      invokePixels: async (payload) => {
        if (payload.action === "compose_s3") await patch({ noLogo: true });
        return worker.invokePixels(payload);
      },
    }, jobs.shift()!, { rethrowOnError: true });
    expect((await read(logoDraft)).failureReason).toContain("logo setting changed");
    expect((await read(logoDraft)).mediaKey).toBeNull();
    expect(remove).toHaveBeenCalledWith(compose.mock.calls.at(-1)![0].output_key);

    const { draft: removed } = await (await call("/batches", { ...brief, treatment })).json() as CreatedBatch;
    expect((await render(removed)).status).toBe(202);
    const lookup = vi.spyOn(store, "getCreativeWithBatch");
    remove.mockClear();
    await processRenderMessage({
      ...worker, deleteMedia: remove,
      fetchImageBytes: async () => {
        lookup.mockResolvedValueOnce(null);
        return image();
      },
    }, jobs.shift()!, { rethrowOnError: true });
    lookup.mockRestore();
    expect((await read(removed)).failureReason).toBe("The ad was removed during rendering.");
    expect(remove).toHaveBeenCalled();

    if (treatment === "headline") {
      await patch({ excludedPhrases: ["instant"] });
      const revision = await call("/creatives/" + first.id + "/refine", { subline: "Instant" });
      expect(await revision.json()).toMatchObject({ error: "copy_excluded" });
      expect((await read(first)).refinementRound).toBe(0);
      worker.falClient.renderFourByFive.mockClear();
      expect((await render(first)).status).toBe(202);
      await patch({ excludedPhrases: ["cold brew"] });
      await processRenderMessage(worker, jobs.shift()!);
      expect(worker.falClient.renderFourByFive).not.toHaveBeenCalled();
      expect((await read(first)).failureReason).toContain("excludes");
      expect(await (await render(first)).json()).toMatchObject({ error: "copy_excluded" });
      expect(jobs).toHaveLength(0);

      // Simulate a rule change during image generation, then one during composition.
      for (const phase of ["render", "compose"]) {
        await patch({ excludedPhrases: [] });
        const { draft } = await (await call("/batches", brief)).json() as CreatedBatch;
        expect((await render(draft)).status).toBe(202);
        const deleteMedia = vi.fn(async () => {});
        compose.mockClear();
        await processRenderMessage({
          ...worker, deleteMedia,
          invokePixels: async (payload) => {
            const action = phase === "render" ? "photo_finish_s3" : "compose_s3";
            if (payload.action === action) await patch({ excludedPhrases: ["cold brew"] });
            return worker.invokePixels(payload);
          },
        }, jobs.shift()!, { rethrowOnError: true });
        expect(compose).toHaveBeenCalledTimes(phase === "render" ? 0 : 1);
        expect((await read(draft)).failureReason).toContain("excludes");
        expect((await read(draft)).mediaKey).toBeNull();
        expect(deleteMedia).toHaveBeenCalled();
      }
    }
  });
});
