import { describe, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { createMfaRecoveryApp } from "./auth/recovery-routes.js";
import { createParallelClient } from "./providers/parallel.js";
import { defaultFetchImageBytes } from "./render-worker.js";
import { createTestEnvelopeVault } from "./security/kms-vault.js";
import { ImportRefusedError } from "./services/image-import.js";
import { MemoryPapaStore } from "./store/repository.js";

function expectSecurityHeaders(response: Response) {
  expect(response.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
  expect(response.headers.get("X-Frame-Options")).toBe("SAMEORIGIN");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
}

it("matches the sites' HSTS, framing and content type headers on both HTTP apps", async () => {
  const api = createApp({ stage: "test", region: "ap-southeast-2" });
  const recovery = createMfaRecoveryApp({});
  const origin = "https://api.example.test";
  const discovery = await api.request(origin + "/.well-known/oauth-protected-resource");
  expect(discovery.status).toBe(200);
  expectSecurityHeaders(discovery);
  expect(await discovery.json()).toMatchObject({ resource: origin + "/mcp" });

  const challenge = await api.request(origin + "/mcp", { method: "POST" });
  expect(challenge.status).toBe(401);
  expectSecurityHeaders(challenge);
  expect(challenge.headers.get("WWW-Authenticate")).toContain(origin + "/.well-known/oauth-protected-resource");

  for (const [response, status] of [
    [await api.request("/v1/orgs", { method: "OPTIONS" }), 204],
    [await api.request("/missing"), 404],
    [await api.request("/v1/stripe/webhook", { method: "POST" }), 503],
    [await recovery.request("/v1/mfa/undo", { method: "POST" }), 503],
  ] as const) {
    expect(response.status).toBe(status);
    expectSecurityHeaders(response);
  }
});

describe("Security and quality review regressions (Next 9)", () => {
  it("refuses MCP byok_status for Members even on an owner_equivalent workspace grant", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("owner-sub", "owner@example.com", { name: "Vault Org", slug: "vault-org" });
    await store.storeByokKey(org.id, "owner-sub", { provider: "fal", apiKey: "fal_secret_live_9999" });
    await store.createAgentGrant(org.id, "owner-sub", {
      clientIdUrl: "https://claude.ai/oauth/client.json",
      scopeMode: "owner_equivalent",
    });
    const inv = await store.createInvite(org.id, "owner-sub", { email: "member@example.com", role: "member" });
    if (inv === "forbidden" || inv === "rate_limited") throw new Error("invite failed");
    const accepted = await store.acceptInvite(inv.rawToken, "member-sub", "member@example.com");
    expect(accepted).toMatchObject({ orgId: org.id, role: "member" });

    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      verifyToken: async (token) => {
        if (token === "owner-mcp") {
          return { sub: "owner-sub", scope: "https://api.example.test/mcp/org", clientId: "https://claude.ai/oauth/client.json" };
        }
        if (token === "member-mcp") {
          return { sub: "member-sub", scope: "https://api.example.test/mcp/org", clientId: "https://claude.ai/oauth/client.json" };
        }
        return null;
      },
    });

    const callByok = (token: string) =>
      app.request("https://api.example.test/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "byok_status", arguments: {} } }),
      });

    const memberRes = await callByok("member-mcp");
    expect(memberRes.status).toBe(200);
    const memberBody = (await memberRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(memberBody.result.isError).toBe(true);
    expect(memberBody.result.content[0]?.text).toContain("Only workspace owners and admins");
    expect(memberBody.result.content[0]?.text).not.toContain("9999");

    const ownerRes = await callByok("owner-mcp");
    expect(ownerRes.status).toBe(200);
    const ownerBody = (await ownerRes.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(ownerBody.result.isError).toBeUndefined();
    expect(ownerBody.result.content[0]?.text).toContain("9999");
  });

  it("allows Owners to revoke AI app grants on read-only (plan_ended) workspaces", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await store.createOrg("owner-sub", "owner@example.com", { name: "Ended Org", slug: "ended-org" });
    const grant = await store.createAgentGrant(org.id, "owner-sub", {
      clientIdUrl: "https://claude.ai/oauth/client.json",
      scopeMode: "owner_equivalent",
    });
    await store.updateOrgBilling(org.id, { id: "evt_ended_1", type: "test" }, async () => ({
      stripeCustomerId: "cus_ended_1",
      stripeSubscriptionId: "sub_ended_1",
      plan: "team",
      status: "canceled",
      currentPeriodEnd: new Date(Date.now() - 86_400_000).toISOString(),
      cancelAtPeriodEnd: false,
      trialEnd: null,
      extraBrands: 0,
    }));

    const app = createApp({
      stage: "test",
      region: "ap-southeast-2",
      store,
      billingLock: true,
      billing: {
        stripe: {
          createCustomer: async () => "cus_1",
          createCheckoutSession: async (input) => ({ id: "cs_1", url: "https://checkout.stripe.test/cs_1", expiresAt: input.expiresAt }),
          closeCheckoutSession: async () => "expired",
          createPortalSession: async () => "https://billing.stripe.test/p/1",
        },
      },
      verifyToken: async (token) => (token === "owner" ? { sub: "owner-sub", scope: "papa/org" } : null),
    });

    const res = await app.request(`https://api.example.test/v1/orgs/${org.id}/agent-grants/${grant.id}/revoke`, {
      method: "POST",
      headers: { authorization: "Bearer owner" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { revoked: boolean };
    expect(body.revoked).toBe(true);
  });

  it("blocks SSRF private/metadata addresses in render-worker defaultFetchImageBytes", async () => {
    await expect(defaultFetchImageBytes("https://169.254.169.254/latest/meta-data/")).rejects.toBeInstanceOf(ImportRefusedError);
    await expect(defaultFetchImageBytes("https://127.0.0.1/image.png")).rejects.toBeInstanceOf(ImportRefusedError);
    await expect(defaultFetchImageBytes("http://example.com/image.png")).rejects.toBeInstanceOf(ImportRefusedError);
  });

  it("rejects non-HTTP schemes like httpfoo: in Parallel search results", async () => {
    const client = createParallelClient(async () =>
      new Response(
        JSON.stringify({
          results: [
            { title: "Good", url: "https://brand.example/product", excerpts: ["Real fact"] },
            { title: "Bad scheme", url: "httpfoo:javascript:alert(1)", excerpts: ["Injected"] },
            { title: "Malformed", url: "http://[::1", excerpts: ["Broken"] },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const out = await client.search("pk_test", "vitamin c", 5);
    expect(out.results.map((r) => r.url)).toEqual(["https://brand.example/product"]);
  });

  it("logs only error name, never raw error message, in global onError handler", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    vi.spyOn(store, "listUserOrgs").mockRejectedValueOnce(new Error("secret_token_should_never_log_12345"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createApp({
        stage: "test",
        region: "ap-southeast-2",
        store,
        verifyToken: async () => ({ sub: "owner-sub", scope: "papa/org" }),
      });
      const res = await app.request("https://api.example.test/v1/orgs", {
        headers: { authorization: "Bearer owner" },
      });
      expect(res.status).toBe(500);
      expectSecurityHeaders(res);
      expect(spy).toHaveBeenCalledWith("unhandled_api_error", "Error");
      const logged = spy.mock.calls.flat().map(String).join(" ");
      expect(logged).not.toContain("secret_token_should_never_log_12345");
    } finally {
      spy.mockRestore();
    }
  });
});
