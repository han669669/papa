import { createHash } from "node:crypto";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { Hono } from "hono";
import {
  AddBrandFactInputSchema,
  canEditWorkspaceEntities,
  canManageSecretsAndGrants,
  CreateAgentGrantInputSchema,
  CreateBatchInputSchema,
  CreateBrandInputSchema,
  CreateExportInputSchema,
  CreateOrgInputSchema,
  CreateProductInputSchema,
  CreateShareLinkInputSchema,
  CreateVisualReferenceInputSchema,
  DeleteOrgInputSchema,
  ProviderNameSchema,
  RecordQaResultInputSchema,
  ResearchQueryInputSchema,
  SearchEntityTypeSchema,
  SearchQueryInputSchema,
  SetApprovalInputSchema,
  ShareDecisionInputSchema,
  StoreByokKeyInputSchema,
} from "@papa/domain";
import { handleMcpMessage } from "./mcp/server.js";
import { createParallelClient, type ParallelClient } from "./providers/parallel.js";
import { SlugConflictError, type PapaStore } from "./store/repository.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type VerifiedToken = { sub: string; email?: string; scope?: string; clientId?: string };
export type TokenVerifier = (token: string) => Promise<VerifiedToken | null>;
export type OrgGrantAuthorizer = (
  claims: VerifiedToken,
  requestedOrgId?: string,
) => Promise<{ orgId: string; grantId: string; scopeMode: string; role?: "owner" | "admin" | "member" | "client_reviewer" } | null>;

export interface ExportStorage {
  writeArtifact(key: string, body: Uint8Array, contentType: string): Promise<void>;
  presignDownload(key: string, expiresInSeconds?: number): Promise<string>;
  presignUpload?(key: string, contentType: string, expiresInSeconds?: number): Promise<string>;
  deleteMediaKeys(keys: string[]): Promise<void>;
}

export interface AppConfig {
  stage: string;
  region: string;
  cognitoIssuer?: string;
  cognitoUserPoolId?: string;
  webClientId?: string;
  verifyToken?: TokenVerifier;
  authorizeOrgGrant?: OrgGrantAuthorizer;
  store?: PapaStore;
  parallelClient?: ParallelClient;
  enqueueRender?: (msg: { orgId: string; jobId: string; creativeId: string }) => Promise<void>;
  enqueueSearchIndex?: (orgId: string, options?: { purgeOrg?: boolean }) => Promise<void>;
  invokePixels?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  exportStorage?: ExportStorage;
}

function buildVerifier(config: AppConfig): TokenVerifier {
  if (config.verifyToken) return config.verifyToken;
  if (!config.cognitoUserPoolId) {
    return async () => null;
  }
  const verifier = CognitoJwtVerifier.create({
    userPoolId: config.cognitoUserPoolId,
    tokenUse: "access",
    clientId: null,
  });
  return async (token: string) => {
    try {
      const payload = await verifier.verify(token);
      const scope = typeof payload.scope === "string" ? payload.scope : "";
      if (!scope.split(" ").includes("papa/org")) return null;
      const clientId = typeof payload.client_id === "string" ? payload.client_id : undefined;
      return { sub: payload.sub, scope, clientId };
    } catch {
      return null;
    }
  };
}

function buildGrantAuthorizer(config: AppConfig): OrgGrantAuthorizer {
  if (config.authorizeOrgGrant) return config.authorizeOrgGrant;
  if (!config.store) {
    // Fail closed when no store is configured.
    return async () => null;
  }
  const store = config.store;
  return async (claims, requestedOrgId) => {
    if (!requestedOrgId || !UUID_RE.test(requestedOrgId)) return null;
    const membership = await store.getMembership(requestedOrgId, claims.sub);
    if (!membership || membership.status !== "active") return null;
    const grant = await store.findActiveAgentGrant(requestedOrgId, claims.clientId);
    if (!grant) return null;
    // Never allow a read-only org member (e.g. client_reviewer) to escalate via an owner_equivalent grant.
    const effectiveScope = canEditWorkspaceEntities(membership.role) ? grant.scopeMode : "read_only";
    return { orgId: requestedOrgId, grantId: grant.id, scopeMode: effectiveScope, role: membership.role };
  };
}

function extractBearerToken(headerValue: string | undefined): string | null {
  const match = /^bearer\s+(\S+)$/i.exec((headerValue ?? "").trim());
  return match ? match[1]! : null;
}

export function createApp(config: AppConfig) {
  const app = new Hono();
  const verifyToken = buildVerifier(config);
  const authorizeOrgGrant = buildGrantAuthorizer(config);
  const store = config.store;
  /** The pixel service is the authority on what the font can draw and fit. Used by REST and MCP before a brief is saved. */
  const copyIsPlaceable = async (headline: string, subline?: string | null): Promise<boolean> => {
    if (!config.invokePixels) return true;
    const out = await config.invokePixels({ action: "check_copy", headline, ...(subline ? { subline } : {}) });
    return out.placeable === true;
  };
  const parallelClient = config.parallelClient ?? createParallelClient();

  // API Gateway adds the CORS headers. The preflight itself must still answer 2xx, or browsers block every call.
  app.options("*", (c) => c.body(null, 204));

  app.get("/health", (c) =>
    c.json({
      ok: true,
      service: "papa-api",
      stage: config.stage,
      region: config.region,
      nodeVersion: process.version,
      billingMode: "byok",
    }),
  );

  app.get("/.well-known/oauth-protected-resource", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({
      resource: `${origin}/mcp`,
      authorization_servers: config.cognitoIssuer ? [config.cognitoIssuer] : [],
      scopes_supported: ["openid", "email", "papa/org"],
      bearer_methods_supported: ["header"],
    });
  });

  app.get("/mcp", (c) => {
    c.header("Allow", "POST");
    return c.text("Method Not Allowed", 405);
  });

  app.post("/mcp", async (c) => {
    const origin = new URL(c.req.url).origin;
    const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
    const token = extractBearerToken(c.req.header("authorization"));
    if (!token) {
      c.header("WWW-Authenticate", challenge);
      return c.json({ error: "unauthorized", message: "Bearer access token required." }, 401);
    }

    const verified = await verifyToken(token);
    if (!verified) {
      c.header("WWW-Authenticate", `${challenge}, error="invalid_token"`);
      return c.json({ error: "invalid_token", message: "Access token verification failed." }, 401);
    }

    const requestedOrgId = c.req.header("x-papa-org-id");
    const grant = await authorizeOrgGrant(verified, requestedOrgId);
    if (!grant) {
      return c.json(
        { error: "forbidden", message: "Active organisation membership and agent grant required." },
        403,
      );
    }

    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
        400,
      );
    }

    const res = await handleMcpMessage(payload, {
      orgId: grant.orgId,
      actorSub: verified.sub,
      actorRole: grant.role,
      grantId: grant.grantId,
      scopeMode: grant.scopeMode,
      store,
      deleteMediaKeys: config.exportStorage
        ? (keys) => config.exportStorage!.deleteMediaKeys(keys)
        : undefined,
      copyIsPlaceable,
    });
    if (res.status === 202) {
      return c.body(null, 202);
    }
    return c.json(res.body, res.status);
  });

  // --- Authenticated REST API (/v1) ---

  async function requireUser(authHeader: string | undefined): Promise<VerifiedToken | null> {
    const token = extractBearerToken(authHeader);
    if (!token) return null;
    const verified = await verifyToken(token);
    if (!verified) return null;
    // Block external MCP/agent OAuth clients from bypassing agent_grants via REST /v1/* routes.
    if (config.webClientId && verified.clientId !== config.webClientId) {
      return null;
    }
    return verified;
  }

  async function requireOrgMember(orgId: string, userSub: string) {
    if (!store || !UUID_RE.test(orgId)) return null;
    return store.getMembership(orgId, userSub);
  }

  app.get("/v1/orgs", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    return c.json({ orgs: await store.listUserOrgs(user.sub) });
  });

  app.post("/v1/orgs", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    const parsed = CreateOrgInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    try {
      const org = await store.createOrg(user.sub, user.email ?? `${user.sub}@users.invalid`, parsed.data);
      return c.json({ org }, 201);
    } catch (err: unknown) {
      const pgCode =
        typeof err === "object" && err !== null && "code" in err
          ? String((err as { code?: unknown }).code)
          : undefined;
      if (err instanceof SlugConflictError || pgCode === "23505") {
        return c.json({ error: "slug_conflict", message: `Organisation slug '${parsed.data.slug}' is already taken.` }, 409);
      }
      throw err;
    }
  });

  app.get("/v1/orgs/:orgId/brands", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    return c.json({ brands: await store!.listBrands(member.orgId) });
  });

  app.post("/v1/orgs/:orgId/brands", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const parsed = CreateBrandInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const brand = await store!.createBrand(member.orgId, user.sub, parsed.data);
    if (config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ brand }, 201);
  });

  app.get("/v1/orgs/:orgId/products", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.query("brandId");
    if (brandId && !UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    return c.json({ products: await store!.listProducts(member.orgId, brandId || undefined) });
  });

  app.post("/v1/orgs/:orgId/products", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const parsed = CreateProductInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const product = await store!.createProduct(member.orgId, user.sub, parsed.data);
    if (!product) return c.json({ error: "brand_not_found" }, 404);
    if (config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ product }, 201);
  });

  app.get("/v1/orgs/:orgId/brands/:brandId/facts", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.param("brandId");
    if (!UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    return c.json({ facts: await store!.listFacts(member.orgId, brandId) });
  });

  app.post("/v1/orgs/:orgId/brands/:brandId/facts", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = AddBrandFactInputSchema.safeParse({ ...body, brandId: c.req.param("brandId") });
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const fact = await store!.addFact(member.orgId, user.sub, parsed.data);
    if (!fact) return c.json({ error: "not_found" }, 404);
    if (config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ fact }, 201);
  });

  app.get("/v1/orgs/:orgId/byok", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    return c.json({ providers: await store!.listByokKeys(member.orgId) });
  });

  app.put("/v1/orgs/:orgId/byok/:provider", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = StoreByokKeyInputSchema.safeParse({
      provider: c.req.param("provider"),
      apiKey: body.apiKey,
    });
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const summary = await store!.storeByokKey(member.orgId, user.sub, parsed.data);
    return c.json({ credential: summary });
  });

  app.delete("/v1/orgs/:orgId/byok/:provider", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const parsed = ProviderNameSchema.safeParse(c.req.param("provider"));
    if (!parsed.success) return c.json({ error: "invalid_provider" }, 400);
    const deleted = await store!.deleteByokKey(member.orgId, user.sub, parsed.data);
    return c.json({ deleted });
  });

  app.get("/v1/orgs/:orgId/agent-grants", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    return c.json({ grants: await store!.listAgentGrants(member.orgId) });
  });

  app.post("/v1/orgs/:orgId/agent-grants", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const parsed = CreateAgentGrantInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const grant = await store!.createAgentGrant(member.orgId, user.sub, parsed.data);
    return c.json({ grant }, 201);
  });

  app.post("/v1/orgs/:orgId/agent-grants/:grantId/revoke", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const grantId = c.req.param("grantId");
    if (!UUID_RE.test(grantId)) return c.json({ error: "invalid_grant_id" }, 400);
    const revoked = await store!.revokeAgentGrant(member.orgId, user.sub, grantId);
    if (!revoked) return c.json({ error: "not_found" }, 404);
    return c.json({ revoked: true });
  });

  app.get("/v1/orgs/:orgId/audit", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    return c.json({ events: await store!.listAuditEvents(member.orgId) });
  });

  // --- Phase 3: Creative Production, QA, Approval & BYOK Research ---

  app.get("/v1/orgs/:orgId/batches", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.query("brandId");
    if (brandId && !UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    return c.json({ batches: await store!.listBatches(member.orgId, brandId || undefined) });
  });

  app.post("/v1/orgs/:orgId/batches", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const parsed = CreateBatchInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    if (parsed.data.headline && !(await copyIsPlaceable(parsed.data.headline, parsed.data.subline))) {
      return c.json(
        { error: "copy_not_placeable", message: "The headline has a character or a word that cannot be placed." },
        400,
      );
    }
    const created = await store!.createBatch(member.orgId, user.sub, parsed.data);
    if (!created) return c.json({ error: "product_not_found" }, 404);
    return c.json(created, 201);
  });

  app.get("/v1/orgs/:orgId/creatives", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const batchId = c.req.query("batchId");
    if (batchId && !UUID_RE.test(batchId)) return c.json({ error: "invalid_batch_id" }, 400);
    return c.json({ creatives: await store!.listCreatives(member.orgId, batchId || undefined) });
  });

  app.post("/v1/orgs/:orgId/creatives/:creativeId/qa", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_creative_id" }, 400);
    const parsed = RecordQaResultInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const creative = await store!.recordQaResult(member.orgId, user.sub, creativeId, parsed.data);
    if (!creative) return c.json({ error: "not_found" }, 404);
    return c.json({ creative });
  });

  app.post("/v1/orgs/:orgId/creatives/:creativeId/approval", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_creative_id" }, 400);
    const parsed = SetApprovalInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const creative = await store!.setCreativeApproval(member.orgId, user.sub, creativeId, parsed.data);
    if (!creative) return c.json({ error: "not_found" }, 404);
    if (creative === "stale") {
      return c.json({ error: "stale_image", message: "This image changed. Look at the new one, then approve." }, 409);
    }
    return c.json({ creative });
  });

  app.post("/v1/orgs/:orgId/creatives/:creativeId/promote-final", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_creative_id" }, 400);
    const result = await store!.promoteToFinal(member.orgId, user.sub, creativeId);
    if (!result.ok) return c.json({ error: "final_promotion_blocked", message: result.reason }, 409);
    return c.json({ creative: result.finalCreative }, 201);
  });

  app.post("/v1/orgs/:orgId/research", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const parsed = ResearchQueryInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const apiKey = await store!.getDecryptedByokKey(member.orgId, "parallel");
    if (!apiKey) {
      return c.json({ error: "byok_key_missing", message: "Configure a Parallel BYOK API key first." }, 400);
    }
    try {
      const response = await parallelClient.search(apiKey, parsed.data.query, parsed.data.maxResults);
      return c.json(response);
    } catch {
      return c.json({ error: "provider_error", message: "Parallel search request failed." }, 502);
    }
  });

  // --- Phase 4: Async Render Queue, Client-Safe Sharing, Exports & Org Deletion ---
  app.post("/v1/orgs/:orgId/creatives/:creativeId/render", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_request", message: "creativeId must be a valid UUID." }, 400);
    const falKey = await store!.getDecryptedByokKey(member.orgId, "fal");
    if (!falKey) {
      return c.json({ error: "byok_key_missing", message: "Configure a fal.ai BYOK API key first." }, 400);
    }
    const target = await store!.getCreativeWithBatch(member.orgId, creativeId);
    if (!target) return c.json({ error: "not_found" }, 404);
    if (!(await store!.getProductLockReference(member.orgId, target.batch.productId))) {
      return c.json({ error: "product_photo_missing", message: "Add and verify a product photo first." }, 409);
    }
    const job = await store!.queueRenderJob(member.orgId, user.sub, creativeId);
    if (!job) return c.json({ error: "not_found" }, 404);
    if (config.enqueueRender) {
      try {
        await config.enqueueRender({ orgId: member.orgId, jobId: job.id, creativeId });
      } catch {
        await store!.failRenderJob(member.orgId, job.id, creativeId, "Failed to enqueue render job.");
        return c.json({ error: "queue_error", message: "Failed to enqueue render job." }, 502);
      }
    }
    return c.json({ job }, 202);
  });

  app.get("/v1/orgs/:orgId/shares", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const batchId = c.req.query("batchId") || undefined;
    if (batchId && !UUID_RE.test(batchId)) {
      return c.json({ error: "invalid_request", message: "batchId must be a valid UUID." }, 400);
    }
    return c.json({ shares: await store!.listShareLinks(member.orgId, batchId) });
  });

  app.get("/v1/orgs/:orgId/creatives/:creativeId/media", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_creative_id" }, 400);
    const found = await store!.getCreativeWithBatch(member.orgId, creativeId);
    if (!found || !found.creative.mediaKey) return c.json({ error: "media_not_found" }, 404);
    if (!config.exportStorage) return c.json({ error: "media_storage_not_configured" }, 503);
    const url = await config.exportStorage.presignDownload(found.creative.mediaKey, 300);
    c.header("Cache-Control", "no-store");
    return c.json({ url, mediaKey: found.creative.mediaKey, expiresInSeconds: 300 });
  });

  app.post("/v1/orgs/:orgId/shares", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const parsed = CreateShareLinkInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const created = await store!.createShareLink(member.orgId, user.sub, parsed.data);
    if (!created) return c.json({ error: "batch_not_found" }, 404);
    c.header("Cache-Control", "no-store");
    return c.json({ share: created.share, token: created.rawToken, reviewPath: `/r/${created.rawToken}` }, 201);
  });

  app.post("/v1/orgs/:orgId/shares/:shareId/revoke", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const shareId = c.req.param("shareId");
    if (!UUID_RE.test(shareId)) return c.json({ error: "invalid_request", message: "shareId must be a valid UUID." }, 400);
    const share = await store!.revokeShareLink(member.orgId, user.sub, shareId);
    if (!share) return c.json({ error: "not_found" }, 404);
    return c.json({ share });
  });

  // Public revocable client review endpoint — returns only client-safe fields (no prompts, secrets, or emails).
  // The client review link. The token is the only credential, so each answer holds the least it can.
  const shareToken = (raw: string | undefined) => (raw && raw.length >= 16 && raw.length <= 128 ? raw : null);
  // The client names the image they saw by this value. The storage key itself never leaves the server.
  const imageVersion = (mediaKey: string) => createHash("sha256").update(mediaKey).digest("hex").slice(0, 32);

  app.get("/r/:token", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    if (!store) return c.json({ error: "not_found" }, 404);
    const token = shareToken(c.req.param("token"));
    if (!token) return c.json({ error: "not_found" }, 404);
    const view = await store.getPublicShareView(token);
    if (!view) return c.json({ error: "not_found" }, 404);
    const storage = config.exportStorage;
    const creatives = await Promise.all(
      view.creatives.map(async ({ mediaKey, ...creative }) => {
        // A client sees an image only after it passed its checks.
        const visible = Boolean(storage && mediaKey && creative.qaStatus === "pass");
        return {
          ...creative,
          imageUrl: visible ? await storage!.presignDownload(mediaKey!, 300) : null,
          imageVersion: visible ? imageVersion(mediaKey!) : null,
        };
      }),
    );
    return c.json({ ...view, creatives });
  });

  app.post("/r/:token/creatives/:creativeId/decision", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!store) return c.json({ error: "not_found" }, 404);
    const token = shareToken(c.req.param("token"));
    const creativeId = c.req.param("creativeId");
    if (!token || !UUID_RE.test(creativeId)) return c.json({ error: "not_found" }, 404);
    const parsed = ShareDecisionInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const view = await store.getPublicShareView(token);
    const seen = view?.creatives.find(
      (cr) => cr.id === creativeId && cr.mediaKey && imageVersion(cr.mediaKey) === parsed.data.imageVersion,
    );
    if (!view) return c.json({ error: "not_found" }, 404);
    const stale = () =>
      c.json({ error: "stale_image", message: "This image changed. Look at the new one, then decide." }, 409);
    if (!seen) return view.creatives.some((cr) => cr.id === creativeId) ? stale() : c.json({ error: "not_found" }, 404);
    const creative = await store.setCreativeApprovalByShare(token, creativeId, {
      approvalState: parsed.data.decision,
      note: parsed.data.note,
      reviewedMediaKey: seen.mediaKey!,
    });
    if (!creative) return c.json({ error: "not_found" }, 404);
    if (creative === "stale") return stale();
    return c.json({ creative: { id: creative.id, approvalState: creative.approvalState } });
  });

  app.get("/v1/orgs/:orgId/exports", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    return c.json({ exports: await store!.listExports(member.orgId) });
  });

  app.post("/v1/orgs/:orgId/exports", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const parsed = CreateExportInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    // A pack holds finished images. Refuse before a record is made when there are none.
    let packItems: { key: string; name: string }[] = [];
    if (parsed.data.scope === "batch_pack" && parsed.data.batchId && config.exportStorage) {
      if (!config.invokePixels) return c.json({ error: "pixel_service_not_configured" }, 503);
      const creatives = await store!.listCreatives(member.orgId, parsed.data.batchId);
      packItems = creatives
        // Only a final that passed its checks and that a person approved goes into a pack.
        .filter(
          (cr) =>
            cr.stage === "final" &&
            cr.mediaKey &&
            cr.qaStatus === "pass" &&
            cr.approvalState === "approved",
        )
        .slice(0, 20)
        .map((cr, index) => ({ key: cr.mediaKey!, name: `final-${String(index + 1).padStart(2, "0")}` }));
      if (creatives.length === 0) return c.json({ error: "batch_not_found" }, 404);
      if (packItems.length === 0) {
        return c.json({ error: "no_finals_ready", message: "Approve at least one final image first." }, 409);
      }
    }
    const exp = await store!.createExport(member.orgId, user.sub, parsed.data);
    if (!exp) return c.json({ error: "batch_not_found" }, 404);
    let downloadUrl: string | null = null;
    if (config.exportStorage && exp.artifactKey) {
      const bundle = await store!.buildExportBundle(member.orgId, parsed.data.scope, exp.batchId);
      const manifest = JSON.stringify(bundle, null, 2);
      if (parsed.data.scope === "batch_pack") {
        const packed = await config
          .invokePixels!({ action: "pack_s3", items: packItems, manifest, output_key: exp.artifactKey })
          .catch(() => ({ ok: false }));
        if (packed.ok !== true) {
          // No ZIP exists, so the history must not offer one.
          await store!.deleteExport(member.orgId, exp.id);
          return c.json({ error: "pack_failed", message: "The pack could not be built. Try again." }, 502);
        }
      } else {
        await config.exportStorage.writeArtifact(exp.artifactKey, new TextEncoder().encode(manifest), "application/json");
      }
      downloadUrl = await config.exportStorage.presignDownload(exp.artifactKey, 300);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ export: exp, downloadUrl }, 201);
  });

  app.get("/v1/orgs/:orgId/exports/:exportId/download", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const exportId = c.req.param("exportId");
    if (!UUID_RE.test(exportId)) return c.json({ error: "invalid_export_id" }, 400);
    const exp = await store!.getExport(member.orgId, exportId);
    if (!exp || !exp.artifactKey) return c.json({ error: "export_not_found" }, 404);
    if (!config.exportStorage) return c.json({ error: "export_storage_not_configured" }, 503);
    const downloadUrl = await config.exportStorage.presignDownload(exp.artifactKey, 300);
    c.header("Cache-Control", "no-store");
    return c.json({ downloadUrl, expiresInSeconds: 300 });
  });

  app.delete("/v1/orgs/:orgId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || member.role !== "owner") return c.json({ error: "forbidden" }, 403);
    const parsed = DeleteOrgInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const mediaKeys = config.exportStorage ? await store!.collectOrgMediaKeys(member.orgId) : [];
    const res = await store!.deleteOrg(member.orgId, user.sub, parsed.data.confirmSlug);
    if (!res.ok) return c.json({ error: "confirm_slug_mismatch", message: res.reason }, 400);
    if (config.exportStorage && mediaKeys.length > 0) {
      await config.exportStorage.deleteMediaKeys(mediaKeys).catch(() => {});
    }
    if (config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId, { purgeOrg: true }).catch(() => {});
    }
    return c.json({ ok: true, deletedOrgId: member.orgId, deletedMediaCount: mediaKeys.length });
  });

  // Visual Reference Library & Product-Lock uploads
  app.get("/v1/orgs/:orgId/brands/:brandId/references", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.param("brandId");
    if (!UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    const productId = c.req.query("productId");
    if (productId && !UUID_RE.test(productId)) return c.json({ error: "invalid_product_id" }, 400);
    const references = await store!.listVisualReferences(member.orgId, brandId, productId);
    return c.json({ references });
  });

  app.post("/v1/orgs/:orgId/brands/:brandId/references", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.param("brandId");
    if (!UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = CreateVisualReferenceInputSchema.safeParse({ ...raw, brandId });
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const ref = await store!.createVisualReference(member.orgId, user.sub, parsed.data);
    if (!ref) return c.json({ error: "brand_or_product_not_found" }, 404);
    let uploadUrl: string | null = null;
    if (config.exportStorage?.presignUpload) {
      uploadUrl = await config.exportStorage.presignUpload(ref.mediaKey, ref.contentType, 300);
    }
    c.header("Cache-Control", "no-store");
    return c.json({ reference: ref, uploadUrl, expiresInSeconds: uploadUrl ? 300 : null }, 201);
  });

  app.post("/v1/orgs/:orgId/brands/:brandId/references/:refId/verify", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.param("brandId");
    const refId = c.req.param("refId");
    if (!UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    if (!UUID_RE.test(refId)) return c.json({ error: "invalid_reference_id" }, 400);
    const existing = await store!.getVisualReference(member.orgId, refId);
    if (!existing || existing.brandId !== brandId) return c.json({ error: "reference_not_found" }, 404);

    let width = 1024;
    let height = 1024;
    let aspectRatio = "1.0000";
    let status: "verified" | "rejected" = "verified";

    if (config.invokePixels) {
      let out: Record<string, unknown>;
      try {
        out = await config.invokePixels({ action: "verify_reference_s3", key: existing.mediaKey });
      } catch {
        return c.json(
          { error: "pixel_service_unavailable", message: "Reference verification is temporarily unavailable; please retry." },
          503,
        );
      }
      if (out.ok === true && typeof out.width === "number" && typeof out.height === "number") {
        width = out.width;
        height = out.height;
        aspectRatio = typeof out.aspect_ratio === "string" ? out.aspect_ratio : (width / height).toFixed(4);
        status = "verified";
      } else {
        status = "rejected";
      }
    }

    const updated = await store!.verifyVisualReference(member.orgId, user.sub, refId, {
      width,
      height,
      aspectRatio,
      status,
    });
    if (status === "rejected" && config.exportStorage) {
      await config.exportStorage.deleteMediaKeys([existing.mediaKey]).catch(() => {});
    }
    if (status === "verified" && config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ reference: updated });
  });

  app.delete("/v1/orgs/:orgId/brands/:brandId/references/:refId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.param("brandId");
    const refId = c.req.param("refId");
    if (!UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    if (!UUID_RE.test(refId)) return c.json({ error: "invalid_reference_id" }, 400);
    const existing = await store!.getVisualReference(member.orgId, refId);
    if (!existing || existing.brandId !== brandId) return c.json({ error: "reference_not_found" }, 404);
    const res = await store!.deleteVisualReference(member.orgId, user.sub, refId);
    if (!res.deleted) return c.json({ error: "reference_not_found" }, 404);
    if (config.exportStorage && res.mediaKey) {
      await config.exportStorage.deleteMediaKeys([res.mediaKey]).catch(() => {});
    }
    if (config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ ok: true, deletedId: refId });
  });

  // Tenant-scoped Workspace Search & Outbox Reconciliation
  app.get("/v1/orgs/:orgId/search", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const rawTypes = c.req.query("types");
    const entityTypes = rawTypes
      ? rawTypes
          .split(",")
          .map((t) => t.trim())
          .filter((t) => SearchEntityTypeSchema.safeParse(t).success)
      : undefined;
    const parsed = SearchQueryInputSchema.safeParse({
      q: c.req.query("q") ?? "",
      brandId: c.req.query("brandId") || undefined,
      entityTypes: entityTypes && entityTypes.length > 0 ? entityTypes : undefined,
      limit: c.req.query("limit") ? Number(c.req.query("limit")) : 20,
    });
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const hits = await store!.searchWorkspace(member.orgId, parsed.data);
    return c.json({ hits, engine: "postgres_authoritative" });
  });

  app.post("/v1/orgs/:orgId/search/reconcile", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const out = await store!.reconcileSearchOutbox(member.orgId, user.sub);
    if (config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ ok: true, ...out });
  });

  return app;
}
