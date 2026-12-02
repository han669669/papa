import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canPromoteToFinal, OUTPUT_TARGETS } from "@papa/domain";
import { createApp } from "./app.js";
import { withTenantTx, type PapaDb } from "./db/rls.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("Papa domain, API, MCP, and RLS foundation", () => {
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
      headers: {
        "content-type": "application/json",
        authorization: "Bearer forged-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_ping" } }),
    });
    expect(forged.status).toBe(401);
    expect(forged.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("handles Streamable HTTP GET 405, notifications/initialized 202, JSON null 400, grant enforcement, and verified initialize", async () => {
    const noGrantApp = createApp({
      stage: "test",
      region: "ap-southeast-2",
      verifyToken: async (token) => (token === "valid-token" ? { sub: "user-1", scope: "papa/org" } : null),
    });
    const noGrant = await noGrantApp.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "bearer valid-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(noGrant.status).toBe(403);

    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      verifyToken: async (token) => (token === "valid-token" ? { sub: "user-1", scope: "papa/org" } : null),
      authorizeOrgGrant: async () => ({ orgId: "11111111-1111-4111-8111-111111111111", grantId: "grant-1" }),
    });

    const getMcp = await app.request("https://api.example.test/mcp");
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get("allow")).toBe("POST");

    const nullBody = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer valid-token" },
      body: "null",
    });
    expect(nullBody.status).toBe(400);

    const notify = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer valid-token" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notify.status).toBe(202);

    const init = await app.request("https://api.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer valid-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    });
    expect(init.status).toBe(200);
    const initJson = (await init.json()) as { result: { protocolVersion: string } };
    expect(initJson.result.protocolVersion).toBe("2025-11-25");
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
    expect(sqlText).toContain("idx_agent_grants_org_id");
    expect(sqlText).toContain("idx_audit_events_org_id");
  });
});
