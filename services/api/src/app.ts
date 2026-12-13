import { z } from "zod";
import { createHash } from "node:crypto";
import { CognitoJwtVerifier } from "aws-jwt-verify";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  AddBrandFactInputSchema,
  aiAppName,
  ACCENT_COLOUR_MISSING,
  COPY_EXCLUDED,
  APPROVAL_REFUSALS,
  canEditWorkspaceEntities,
  canManageRole,
  canChangeRole,
  canManageSecretsAndGrants,
  roleRequiresMfa,
  type OrgRole,
  CreateInviteInputSchema,
  SetMemberRoleInputSchema,
  ApproveAgentInputSchema,
  CreateAgentGrantInputSchema,
  CreateBatchInputSchema,
  CreateCampaignInputSchema,
  UpdateCampaignInputSchema,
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
  RefineCreativeInputSchema,
  ResolveChangeRequestInputSchema,
  SetApprovalInputSchema,
  ShareDecisionInputSchema,
  StoreByokKeyInputSchema,
  UpdateBrandInputSchema,
  UpdateProductInputSchema,
} from "@papa/domain";
import {
  hashInboxCode,
  hashRecoveryCode,
  EmailCodeRequiredError,
  hashActCode,
  hashOwnerResetCode,
  hashTransferCode,
  hashDeviceToken,
  newDeviceToken,
  TRUSTED_DEVICE_MAX,
  TRUSTED_DEVICE_TTL_MS,
  newInboxCode,
  newRecoveryCodes,
  newUndoToken,
  readUndoToken,
  RecoveryCodesRequiredError,
  UNDO_LINK_ANSWER_MS,
  UNDO_LINK_ASKED_TTL_MS,
  UNDO_LINK_TTL_MS,
  type MfaChecker,
  type MfaRecovery,
} from "./auth/mfa.js";
import { appLinkOf, appOfRequest, mountOAuthLayer, type OAuthLayerConfig } from "./auth/oauth.js";
import { changePlan, MAX_EXTRA_BRANDS, previewPlanChange, undoPlanChange, type Target } from "./billing/change.js";
import { endPlanOnDelete, endPlanOnRemoval, keepPlanOnRestore, undoPlanEndOnDelete } from "./billing/closed.js";
import { finishOrgRemoval } from "./org-removal.js";
import { openPortal, PLANS, publicBilling, startCheckout, type BillingConfig, type Plan } from "./billing/checkout.js";
import { DISPUTE_MESSAGE, VIEW_ONLY_MESSAGE, hasNoPlanYet, hasOpenDispute, planHasEnded, hasTrialLeft, NO_PLAN_MESSAGE } from "./billing/lock.js";
import { BRAND_HOLD_MESSAGE, BRIEFS_AT_A_TIME, BrandLimitError, brandLimitMessage, brandLimitOf, brandRefOf } from "./billing/limits.js";
import { handleStripeWebhook, type StripeWebhookConfig } from "./billing/stripe.js";
import { handleMcpMessage, mcpTarget } from "./mcp/server.js";
import { reviewMailFailure, type ReviewNotice } from "./review-mail.js";
import type { InviteMailer, MfaMailer } from "./providers/mail.js";
import { createParallelClient, type ParallelClient } from "./providers/parallel.js";
import { AccountDeletedError, DELETED_LIST_MAX, eligibleForOwnership, mayResetMemberMfa, SlugConflictError, imageVersion, selectedBrands, campaignForMember, type MembershipRecord, withMcpActor, type DeletableKind, type PapaStore } from "./store/repository.js";
import { deletionCodeHash, finishAccountRemoval, type AccountRemoval } from "./auth/account.js";
import {
  BROWSER_LINK_SECONDS,
  createExport,
  createReference,
  creativeMedia,
  exportDownload,
  queueRender,
  briefCopyIsPlaceable,
  refineCreative,
  research,
  verifyReference,
  type Failure,
  type ProductionDeps,
} from "./services/production.js";

/** Stripe's largest message is well under this. */
const STRIPE_WEBHOOK_MAX_BYTES = 512 * 1024;
/** The longest the answer to a message of Stripe waits for the emails that the message owes. */
const PLAN_MAIL_AFTER_WEBHOOK_MS = 4_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `audience` is set when the client asked for a token for one address (OAuth resource binding). */
export type VerifiedToken = { sub: string; email?: string; scope?: string; clientId?: string; audience?: string };

/** The scope the web app's token carries. A self-registered AI app carries `<connector address>/org` instead. */
const WORKSPACE_SCOPE = "papa/org";
const hasOrgScope = (scope: string) => scope.split(" ").some((s) => s === WORKSPACE_SCOPE || /^https:\/\/[^\s]+\/mcp\/org$/.test(s));

/**
 * True when the token may be used at this connector address.
 * A token bound to an address is good for that address only, and its scope must be this connector's own.
 */
export function tokenIsForConnector(token: VerifiedToken, connectorUrl: string): boolean {
  const scopes = (token.scope ?? "").split(" ");
  if (token.audience !== undefined && token.audience !== connectorUrl) return false;
  return scopes.includes(WORKSPACE_SCOPE) || scopes.includes(`${connectorUrl}/org`);
}
export type TokenVerifier = (token: string) => Promise<VerifiedToken | null>;

export interface ExportStorage {
  writeArtifact(key: string, body: Uint8Array, contentType: string): Promise<void>;
  presignDownload(key: string, expiresInSeconds?: number): Promise<string>;
  presignUpload?(key: string, contentType: string, expiresInSeconds?: number): Promise<string>;
  /**
   * Copies an uploaded file to a new key that no upload address can write to. Answers false when no file was
   * uploaded, and throws on any other storage fault.
   */
  sealUpload?(fromKey: string, toKey: string): Promise<boolean>;
  deleteMediaKeys(keys: string[]): Promise<void>;
}

export interface AppConfig {
  stage: string;
  region: string;
  cognitoIssuer?: string;
  cognitoUserPoolId?: string;
  webClientId?: string;
  verifyToken?: TokenVerifier;
  /** Base address of the sign-in service. Used to read the verified email of the person who accepts an invite. */
  cognitoDomainUrl?: string;
  /** Returns the verified email of the token holder, lower case, or null. */
  resolveVerifiedEmail?: (accessToken: string) => Promise<string | null>;
  /**
   * Says whether a person has a second sign-in step on. With it, an Owner or Admin without one is refused the
   * sensitive acts (a provider key, an AI app, people, the end of the workspace) and every call of an AI app. Without it (a local run with no user pool) nobody is asked.
   */
  hasMfa?: MfaChecker;
  /** Lets a person with a recovery code switch a lost authenticator app off. */
  mfaRecovery?: MfaRecovery;
  accountRemoval?: AccountRemoval;
  /**
   * The sign-in layer for AI apps. With it, the connector names Papa. as its sign-in service. Without it (a local
   * run) the connector names the sign-in service itself.
   */
  oauth?: OAuthLayerConfig;
  store?: PapaStore;
  parallelClient?: ParallelClient;
  enqueueRender?: (msg: { orgId: string; jobId: string; creativeId: string }) => Promise<void>;
  enqueueSearchIndex?: (orgId: string, options?: { purgeOrg?: boolean }) => Promise<void>;
  invokePixels?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  exportStorage?: ExportStorage;
  /** Sends the invite by email. Without it, the person who invites copies the link. */
  sendInviteMail?: InviteMailer;
  enqueueReviewMail?: (notice: ReviewNotice) => Promise<void>;
  /**
   * Sends the inbox code and the "This was not me" link. With it, `mfaRecovery` and `webAppUrl`, the first
   * recovery codes of an authenticator app need a code from the person's inbox. A stage with no mail cannot
   * ask for one, so it makes the codes without it.
   */
  sendMfaMail?: MfaMailer;
  /** For tests: the least time the lost-phone link form takes to answer. */
  undoLinkAnswerMs?: number;
  /** Address of the workspace app, with no slash at the end. The link in an invite email starts with it. */
  webAppUrl?: string;
  /** Stripe's messages. Without it (a stage with no Stripe secret) the route answers 503. */
  stripe?: StripeWebhookConfig;
  /** Sends the emails about a plan that are owed. Called after each message of Stripe; an hourly step tries again. */
  sendPlanMails?: () => Promise<unknown>;
  /** The switch for purchases. Without it, the routes that start a Checkout or open Stripe's page answer 503. */
  billing?: BillingConfig;
  /**
   * The lock for a workspace that never had a plan: it can read, start Checkout and be deleted, nothing else.
   * It counts only with `billing`, so a stage that cannot sell never locks a workspace with no way out.
   */
  billingLock?: boolean;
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
      if (!hasOrgScope(scope)) return null;
      const clientId = typeof payload.client_id === "string" ? payload.client_id : undefined;
      const audience = typeof payload.aud === "string" ? payload.aud : undefined;
      return { sub: payload.sub, scope, clientId, audience };
    } catch {
      return null;
    }
  };
}

/** How a role reads in an invite email. */
const ROLE_LABELS: Record<string, string> = { owner: "an Owner", admin: "an Admin", member: "a Member", client_reviewer: "a Client reviewer" };

/** An access token carries no email. The sign-in service is the only authority on which email the person has proved. */
function buildEmailResolver(config: AppConfig): (accessToken: string) => Promise<string | null> {
  if (config.resolveVerifiedEmail) return config.resolveVerifiedEmail;
  const base = config.cognitoDomainUrl;
  if (!base) return async () => null;
  return async (accessToken) => {
    try {
      const res = await fetch(`${base}/oauth2/userInfo`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const info = (await res.json()) as { email?: unknown; email_verified?: unknown };
      const verified = info.email_verified === true || info.email_verified === "true";
      return verified && typeof info.email === "string" ? info.email.trim().toLowerCase() : null;
    } catch {
      return null;
    }
  };
}

/**
 * For a person whose authenticator app is on: throws when no recovery code is left. A fault of the checker also
 * throws. Called for the sensitive acts and for every call of an AI app, not for the everyday workspace.
 * False when the app turns out to be off: the person is then one with no app.
 */
async function requireRecoveryCodes(config: AppConfig, userSub: string): Promise<boolean> {
  if (!config.hasMfa) return true;
  // A person with the app on and no code left would have no way back after a lost phone.
  if (config.store && (await config.store.countMfaRecoveryCodes(userSub)) === 0) {
    // A recovery ends every code, so "no code" is also what a person looks like just after one. A warm instance
    // may still keep their old "yes": read the setting again, so the app that was switched off counts as off at once.
    config.hasMfa.forget?.(userSub);
    if (!(await config.hasMfa(userSub))) return false;
    throw new RecoveryCodesRequiredError();
  }
  return true;
}

type WorkspaceGrant = { orgId: string; name: string; grantId: string; scopeMode: string; role: OrgRole };

function buildGrantAuthorizer(config: AppConfig) {
  return async (claims: VerifiedToken, requestedOrgId?: string): Promise<WorkspaceGrant[]> => {
    if (!claims.clientId) return [];
    const store = config.store;
    if (!store) return [];
    // Only active memberships in open workspaces. Check this exact app again on every call.
    const grants: WorkspaceGrant[] = [];
    for (const org of await store.listUserOrgs(claims.sub)) {
      if (requestedOrgId && org.id !== requestedOrgId) continue;
      const grant = await store.findActiveAgentGrant(org.id, claims.clientId);
      if (!grant || grant.clientIdUrl !== claims.clientId) continue;
      const scopeMode = canEditWorkspaceEntities(org.role) ? grant.scopeMode : "read_only";
      grants.push({ orgId: org.id, name: org.name, role: org.role, grantId: grant.id, scopeMode });
    }
    // One sign-in covers the person. Discovery uses the same recovery check as a selected workspace.
    if (config.hasMfa && grants.some((g) => roleRequiresMfa(g.role)) && (await config.hasMfa(claims.sub))) {
      await requireRecoveryCodes(config, claims.sub);
    }
    return grants;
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
  const resolveVerifiedEmail = buildEmailResolver(config);
  const store = config.store;
  /** The pixel service is the authority on what the font can draw and fit. Used by REST and MCP before a brief is saved. */
  const copyIsPlaceable = async (headline: string, subline?: string | null): Promise<boolean> => {
    if (!config.invokePixels) return true;
    const out = await config.invokePixels({ action: "check_copy", headline, ...(subline ? { subline } : {}) });
    return out.placeable === true;
  };
  const parallelClient = config.parallelClient ?? createParallelClient();
  const production: ProductionDeps | undefined = store
    ? {
        store,
        parallelClient,
        exportStorage: config.exportStorage,
        enqueueRender: config.enqueueRender,
        invokePixels: config.invokePixels,
        enqueueSearchIndex: config.enqueueSearchIndex,
      }
    : undefined;
  const failure = (f: Failure) => ({ error: f.error, ...(f.message ? { message: f.message } : {}) });

  app.onError((err, c) => {
    if (err instanceof AccountDeletedError) return c.json({ error: "unauthorized" }, 401);
    if (err instanceof EmailCodeRequiredError) return c.json({ error: "email_code_required", message: err.message }, 403);
    if (err instanceof RecoveryCodesRequiredError) return c.json({ error: "recovery_codes_required", message: err.message }, 403);
    if (err instanceof HTTPException) return err.getResponse();
    console.error(err);
    return c.text("Internal Server Error", 500);
  });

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
      authorization_servers: config.oauth ? [origin] : config.cognitoIssuer ? [config.cognitoIssuer] : [],
      scopes_supported: ["openid", "email", `${origin}/mcp/org`],
      bearer_methods_supported: ["header"],
    });
  });

  if (config.oauth) mountOAuthLayer(app, config.oauth);

  // No sign-in: Stripe's signature over the exact bytes is the only door. The log holds the id and the type only.
  app.post("/v1/stripe/webhook", async (c) => {
    if (!store || !config.stripe) return c.json({ error: "service_unavailable" }, 503);
    const length = Number(c.req.header("content-length") ?? 0);
    if (length > STRIPE_WEBHOOK_MAX_BYTES) return c.json({ error: "too_large" }, 413);
    const rawBody = new Uint8Array(await c.req.arrayBuffer());
    if (rawBody.byteLength > STRIPE_WEBHOOK_MAX_BYTES) return c.json({ error: "too_large" }, 413);
    try {
      const answer = await handleStripeWebhook(
        { store, stripe: config.stripe, live: config.stage === "prod" },
        rawBody,
        c.req.header("stripe-signature"),
      );
      // The message is kept by now. A fault of the mail never makes Stripe send it again, and a slow mail
      // never holds the answer for more than 4 seconds: an email this leaves is sent by the hourly step.
      if (answer.status === 200 && config.sendPlanMails) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const mails = config.sendPlanMails().catch((err: unknown) => console.error("plan_mail_after_webhook_failed", err instanceof Error ? err.name : "unknown"));
        await Promise.race([mails, new Promise((resolve) => (timer = setTimeout(resolve, PLAN_MAIL_AFTER_WEBHOOK_MS)))]);
        clearTimeout(timer);
      }
      return c.json(answer.body, answer.status);
    } catch (err) {
      // Stripe sends the message again. The fault is named, not printed: it can hold an answer from Stripe.
      console.error("stripe_webhook_failed", err instanceof Error ? err.name : "unknown");
      return c.json({ error: "try_again" }, 500);
    }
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

    if (!tokenIsForConnector(verified, `${origin}/mcp`)) {
      c.header("WWW-Authenticate", `${challenge}, error="invalid_token"`);
      return c.json({ error: "invalid_token", message: "This access token was not issued for this address." }, 401);
    }

    // An app that came through the sign-in layer is a client of the user pool. An Owner connects the app's link.
    // When the list cannot be read, the client keeps its own id: it then matches no link an Owner connected.
    const clientId = await appLinkOf(config.oauth, verified.clientId).catch((err: unknown) => {
      console.error(err);
      return verified.clientId;
    });
    let payload: unknown;
    try {
      payload = await c.req.json();
    } catch {
      return c.json(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
        400,
      );
    }

    const target = mcpTarget(payload, c.req.header("x-papa-org-id"));
    const grants = target && clientId
      ? await authorizeOrgGrant({ ...verified, clientId }, target.discovery ? undefined : target.orgId)
      : [];
    if (!target || !clientId || !grants.length || (target.orgId && !grants.some((g) => g.orgId === target.orgId))) {
      return c.json({ error: "forbidden", message: "Active organisation membership and agent grant required." }, 403);
    }
    // Discovery and protocol negotiation never need a default workspace.
    const grant = target.workspaceCall && grants.length === 1 ? grants[0] : undefined;
    const gap = grant ? await planGap(grant.orgId) : null;
    const res = await withMcpActor(verified.sub, aiAppName(clientId) || clientId, () =>
      handleMcpMessage(payload, grant ? {
        orgId: grant.orgId,
        actorSub: verified.sub,
        actorRole: grant.role,
        grantId: grant.grantId,
        scopeMode: grant.scopeMode,
        planGap: gap,
        store,
        deleteMediaKeys: config.exportStorage
          ? (keys) => config.exportStorage!.deleteMediaKeys(keys)
          : undefined,
        copyIsPlaceable,
        production,
      } : undefined, grants.map(({ orgId, name, scopeMode }) => ({ orgId, name, scopeMode }))),
    );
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

  async function workspaceMember(orgId: string, userSub: string) {
    if (!store || !UUID_RE.test(orgId)) return null;
    return store.getMembership(orgId, userSub);
  }

  // Workspace routes are for the team by default. Only the client-safe routes opt into reviewer access.
  async function requireOrgMember(orgId: string, userSub: string) {
    const member = await workspaceMember(orgId, userSub);
    return member && canEditWorkspaceEntities(member.role) ? member : null;
  }

  /**
   * The acts that cost money or let another in: a provider key, an AI app, people and the end of the workspace.
   * An Owner or Admin proves the device for these only, so a new workspace opens with no set-up.
   */
  async function requireSecondStep(member: { role: OrgRole }, userSub: string, device: string | undefined): Promise<void> {
    if (!config.hasMfa || !roleRequiresMfa(member.role)) return;
    // A person who turned the authenticator app on gave its code at sign-in. They need a way back, too.
    if ((await config.hasMfa(userSub)) && (await requireRecoveryCodes(config, userSub))) return;
    // No app: this device must be one the person proved with a code from their inbox, in the last 30 days.
    const tokenHash = hashDeviceToken(userSub, device);
    if (!store || !tokenHash || !(await store.hasTrustedDevice(userSub, tokenHash))) throw new EmailCodeRequiredError();
  }

  /**
   * "none": never had a plan. "ended": paid before and has no plan now. "disputed": a payment is in dispute.
   * The last two are read-only, and a dispute is named first. Null: open, or the lock is off.
   */
  async function planGap(orgId: string): Promise<"none" | "ended" | "disputed" | null> {
    if (!config.billingLock || !config.billing || !store) return null;
    const [billing, house] = await Promise.all([store.getOrgBilling(orgId), store.getHousePlan(orgId)]);
    if (hasNoPlanYet(billing, house)) return "none";
    if (hasOpenDispute(billing, house)) return "disputed";
    return planHasEnded(billing, house) ? "ended" : null;
  }

  // The lock. A workspace that never had a plan can read, buy a plan and be deleted. Every other change is
  // refused here, before its route runs, so a new route is locked without a line of its own.
  // A workspace whose plan ended, or with a payment in dispute, is read-only: besides the above it can delete
  // and download. Nothing else.
  app.use("/v1/orgs/:orgId/*", async (c, next) => {
    if (c.req.method === "GET" || c.req.method === "OPTIONS" || !config.billingLock || !config.billing) return next();
    const [, , , orgId = "", ...rest] = new URL(c.req.url).pathname.split("/");
    // The workspace itself (delete, restore, remove for good) stays open.
    const first = rest[0] ?? "";
    const open = first === "" || ((first === "restore" || first === "closed") && rest.length === 1);
    // Of billing, only the two routes a workspace with no plan needs: Checkout, and Stripe's page for a payment that failed.
    if (open || (first === "billing" && rest.length === 2 && (rest[1] === "checkout" || rest[1] === "portal"))) return next();
    // A person who is not signed in or not in the workspace gets the route's own refusal.
    const user = await requireUser(c.req.header("authorization"));
    const member = user ? await workspaceMember(orgId, user.sub) : null;
    const gap = member ? await planGap(member.orgId) : null;
    if (!member || !gap) return next();
    // A client is told nothing about money.
    if (member.role === "client_reviewer") return c.json({ error: "view_only", message: VIEW_ONLY_MESSAGE }, 403);
    if (gap === "none") return c.json({ error: "plan_required", message: NO_PLAN_MESSAGE }, 402);
    // Taking something away (a delete, or a review link switched off), and a download: an export, which
    // changes nothing of the work.
    const download = c.req.method === "POST" && first === "exports" && rest.length === 1;
    const linkOff = c.req.method === "POST" && first === "shares" && rest.length === 3 && rest[2] === "revoke";
    if (c.req.method === "DELETE" || download || linkOff) return next();
    return gap === "disputed" ? c.json({ error: "payment_disputed", message: DISPUTE_MESSAGE }, 402) : c.json({ error: "plan_ended", message: NO_PLAN_MESSAGE }, 402);
  });

  // Check every path and body reference before a pause, provider call or signed link
  // can tell a Member anything about a brand. Lists apply the same selection in SQL.
  async function checkBrandAccess(c: Context, member: MembershipRecord, mode: "write" | "createBrand" | "read" = "write") {
    const selection = selectedBrands(member);
    const body: unknown = mode === "write" ? await c.req.json().catch(() => null) : null;
    const ref = brandRefOf({ ...(body && typeof body === "object" ? body : {}), ...c.req.param() });
    if (selection && (mode === "createBrand" || !ref || !await store!.allowsBrandRefs(member.orgId, selection, ref))) {
      return c.json({ error: "forbidden" }, 403);
    }
    if (mode !== "write" || !ref) return;
    const hold = await store!.brandHold(member.orgId, ref);
    if (hold) return c.json({ error: hold === "over" ? "brands_over_limit" : "brand_paused", message: BRAND_HOLD_MESSAGE[hold] }, 409);
  }

  // The browser confirms the new address directly with Cognito. Never take an email from the request body.
  app.post("/v1/account/email", async (c) => {
    const auth = c.req.header("authorization");
    const user = await requireUser(auth);
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    try {
      const email = await store.syncAccountEmail(user.sub, () => resolveVerifiedEmail(extractBearerToken(auth)!));
      if (!email) return c.json({ error: "email_unverified" }, 409);
      return c.json({ email });
    } catch (err) {
      if (err instanceof AccountDeletedError) throw err;
      return c.json({ error: "email_sync_failed" }, 503);
    }
  });

  app.post("/v1/account/delete", async (c) => {
    const auth = c.req.header("authorization");
    const user = await requireUser(auth);
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const { sendMfaMail, accountRemoval } = config;
    if (!store || !accountRemoval || !sendMfaMail) return c.json({ error: "service_unavailable" }, 503);
    const body = await c.req.json<{ action?: unknown; code?: unknown; confirmation?: unknown }>().catch(() => null);
    try {
      const to = await resolveVerifiedEmail(extractBearerToken(auth)!);
      if (!to) return c.json({ error: "email_unverified" }, 403);
      if (body?.action === "send_code") {
        const code = newInboxCode();
        if (!(await store.issueMfaInboxCode(user.sub, deletionCodeHash(user.sub, to, code)))) {
          return c.json({ error: "rate_limited" }, 429);
        }
        if (!(await sendMfaMail({ kind: "delete_account", to, code }))) return c.json({ error: "mail_failed" }, 502);
        return c.json({ sent: true });
      }
      if (body?.action !== "delete" || body.confirmation !== "DELETE") return c.json({ error: "confirmation_required" }, 400);
      if (typeof body.code !== "string" || !/^\d{6}$/.test(body.code)
        || !(await store.useMfaInboxCode(user.sub, deletionCodeHash(user.sub, to, body.code)))) {
        return c.json({ error: "email_code_wrong" }, 403);
      }
      if (!(await store.beginAccountDeletion(user.sub))) return c.json({ error: "sole_owner" }, 409);
    } catch (err) {
      if (err instanceof AccountDeletedError) return c.json({ error: "unauthorized" }, 401);
      console.error("account_removal_failed");
      return c.json({ error: "account_removal_failed" }, 502);
    }
    config.hasMfa?.forget?.(user.sub);
    try {
      await finishAccountRemoval(store, accountRemoval, user.sub);
      return c.json({ ok: true });
    } catch {
      console.error("account_removal_pending");
      return c.json({ ok: true, removalPending: true }, 202);
    }
  });

  app.get("/v1/orgs", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    // Repair a lost response or a tab closing between Cognito verification and the membership update.
    let accountEmail: string | null = null;
    if (config.cognitoDomainUrl || config.resolveVerifiedEmail) {
      const token = extractBearerToken(c.req.header("authorization"))!;
      accountEmail = await store.syncAccountEmail(user.sub, () => resolveVerifiedEmail(token)).catch((err) => {
        if (err instanceof AccountDeletedError) throw err;
        console.error("account_email_sync_failed");
        return null;
      });
    }
    // `closed`: the workspaces this Owner deleted in the last 30 days, which can still be opened again.
    const orgs = (await store.listUserOrgs(user.sub)).map((org) => org.role === "client_reviewer"
      ? { id: org.id, name: org.name, slug: org.slug, role: org.role }
      : org);
    return c.json({ orgs, closed: await store.listClosedOrgs(user.sub), accountEmail: accountEmail ?? undefined });
  });

  // The inbox proof needs the mail, the person's address and the address of the web app. See `sendMfaMail`.
  const inbox =
    store && config.sendMfaMail && config.mfaRecovery && config.webAppUrl
      ? {
          /** Mails six digits for a sensitive act. False when the mail did not go out. */
          async mailActCode(userSub: string, code: string): Promise<boolean> {
            const to = await config.mfaRecovery!.findEmail(userSub);
            return to ? config.sendMfaMail!({ kind: "act_code", to, code }) : false;
          },
          /** Makes a "This was not me" link and mails it. False when the mail did not go out. */
          async mailLink(userSub: string, kind: "inbox_code" | "app_added" | "undo_link", ttlMs: number, code = ""): Promise<boolean> {
            const to = await config.mfaRecovery!.findEmail(userSub);
            if (!to) return false;
            const token = newUndoToken(userSub);
            await store.addMfaUndoLink(userSub, readUndoToken(token)!.tokenHash, ttlMs);
            // The token is after the "#": a browser does not send that part to any server, so it stays out of logs.
            const link = `${config.webAppUrl}/not-me#${token}`;
            return config.sendMfaMail!(kind === "inbox_code" ? { kind, to, code, link } : { kind, to, link });
          },
        }
      : null;

  app.get("/v1/mfa/recovery-codes", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    // `on` lets the web app ask for the set-up before the person types a key or an invite, not after.
    const remaining = await store.countMfaRecoveryCodes(user.sub);
    // No code left is also what a person looks like just after a recovery: do not trust a kept "yes" then.
    if (remaining === 0) config.hasMfa?.forget?.(user.sub);
    const on = config.hasMfa ? await config.hasMfa(user.sub) : true;
    return c.json({ remaining, on });
  });

  // Makes ten new codes and ends the old ones. The codes are in this one answer and nowhere else after it.
  app.post("/v1/mfa/recovery-codes", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store || !config.hasMfa) return c.json({ error: "service_unavailable" }, 503);
    // Read the setting now, not a kept "yes": codes for an app that was just switched off would protect nothing.
    config.hasMfa.forget?.(user.sub);
    if (!(await config.hasMfa(user.sub))) {
      return c.json({ error: "mfa_not_on", message: "Set up an authenticator app first." }, 409);
    }
    // The first codes of an app need a code from the inbox: a stranger with only the password cannot read it, and
    // keys, AI apps and people need the codes. A person who still has codes proved the inbox at set-up.
    const first = inbox !== null && (await store.countMfaRecoveryCodes(user.sub)) === 0;
    let inboxHash: string | null = null;
    if (first) {
      const body = (await c.req.json().catch(() => null)) as { inboxCode?: unknown } | null;
      const typed = typeof body?.inboxCode === "string" ? body.inboxCode : "";
      if (!typed) return c.json({ error: "inbox_code_required", message: "Type the code we sent to your email." }, 403);
      inboxHash = typed.length > 32 ? null : hashInboxCode(user.sub, typed);
      if (!inboxHash || !(await store.useMfaInboxCode(user.sub, inboxHash))) {
        return c.json({ error: "inbox_code_wrong", message: "That code did not match or is too old. Ask for a new one." }, 403);
      }
    }
    const codes = newRecoveryCodes();
    try {
      await store.replaceMfaRecoveryCodes(user.sub, codes.map((code) => hashRecoveryCode(user.sub, code)));
    } catch (err) {
      if (inboxHash) await store.restoreMfaInboxCode(user.sub, inboxHash).catch(() => undefined);
      throw err;
    }
    // The person learns of it even when a stranger read the code from a lock screen. A fault must not lose the codes.
    if (first && inbox) await inbox.mailLink(user.sub, "app_added", UNDO_LINK_TTL_MS).catch((err: unknown) => console.error(err));
    return c.json({ codes });
  });

  // Sends the six digits. Only for an app that has no recovery codes yet: that is a new app.
  app.post("/v1/mfa/inbox-code", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store || !config.hasMfa || !inbox) return c.json({ error: "service_unavailable" }, 503);
    config.hasMfa.forget?.(user.sub);
    if (!(await config.hasMfa(user.sub))) {
      return c.json({ error: "mfa_not_on", message: "Set up an authenticator app first." }, 409);
    }
    if ((await store.countMfaRecoveryCodes(user.sub)) > 0) {
      return c.json({ error: "not_needed", message: "You have recovery codes already." }, 409);
    }
    const code = newInboxCode();
    if (!(await store.issueMfaInboxCode(user.sub, hashInboxCode(user.sub, code)))) {
      return c.json({ error: "rate_limited", message: "Too many codes. Try again in an hour." }, 429);
    }
    if (!(await inbox.mailLink(user.sub, "inbox_code", UNDO_LINK_TTL_MS, code))) {
      return c.json({ error: "mail_failed", message: "We could not send the email. Try again." }, 502);
    }
    return c.json({ sent: true });
  });

  // Sends six digits before a sensitive act on a device the person has not proved.
  app.post("/v1/security/email-code", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store || !inbox) return c.json({ error: "service_unavailable" }, 503);
    const code = newInboxCode();
    if (!(await store.issueMfaInboxCode(user.sub, hashActCode(user.sub, code)))) {
      return c.json({ error: "rate_limited", message: "Too many codes. Try again in an hour." }, 429);
    }
    if (!(await inbox.mailActCode(user.sub, code))) {
      return c.json({ error: "mail_failed", message: "We could not send the email. Try again." }, 502);
    }
    return c.json({ sent: true });
  });

  // Takes the six digits and answers the secret this device keeps for 30 days. It is in this one answer only.
  app.post("/v1/security/email-code/verify", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    const body = (await c.req.json().catch(() => null)) as { code?: unknown } | null;
    const typed = typeof body?.code === "string" && body.code.length <= 32 ? body.code : "";
    const actHash = typed ? hashActCode(user.sub, typed) : "";
    if (!actHash || !(await store.useMfaInboxCode(user.sub, actHash))) {
      return c.json({ error: "email_code_wrong", message: "That code did not match or is too old. Ask for a new one." }, 403);
    }
    const deviceToken = newDeviceToken();
    try {
      await store.addTrustedDevice(user.sub, hashDeviceToken(user.sub, deviceToken)!, TRUSTED_DEVICE_TTL_MS, TRUSTED_DEVICE_MAX);
    } catch (err) {
      // The person typed the right code: a fault here must not cost them a new one.
      await store.restoreMfaInboxCode(user.sub, actHash).catch(() => undefined);
      throw err;
    }
    return c.json({ deviceToken, expiresAt: new Date(Date.now() + TRUSTED_DEVICE_TTL_MS).toISOString() });
  });

  // Forgets every device this person proved: the next sensitive act on any of them asks for a new code.
  app.delete("/v1/security/devices", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    await store.clearTrustedDevices(user.sub);
    return c.json({ ok: true });
  });

  // No sign-in. For a person who is asked for a code of an app they never added: a stranger with the password
  // can add one at the sign-in service and never come to Papa. Only an app with no recovery codes: that app was
  // never confirmed from the inbox, so the inbox may undo it. One answer for every address.
  app.post("/v1/mfa/undo-link", async (c) => {
    if (!store || !config.hasMfa || !inbox || !config.mfaRecovery) return c.json({ error: "service_unavailable" }, 503);
    const body = (await c.req.json().catch(() => null)) as { email?: unknown } | null;
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || email.length > 320 || !email.includes("@")) {
      return c.json({ error: "invalid_request", message: "Give the email." }, 400);
    }
    // Its own count: a stranger who fills this form must not use up the person's tries with a recovery code.
    if (!(await store.allowMfaRecoveryAttempt(createHash("sha256").update(`undo-link:${email}`).digest("hex")))) {
      return c.json({ error: "rate_limited", message: "Too many tries. Try again in an hour." }, 429);
    }
    const answerAt = Date.now() + (config.undoLinkAnswerMs ?? UNDO_LINK_ANSWER_MS);
    try {
      const userSub = await config.mfaRecovery.findUserSub(email);
      if (userSub) {
        config.hasMfa.forget?.(userSub);
        if ((await config.hasMfa(userSub)) && (await store.countMfaRecoveryCodes(userSub)) === 0) {
          await inbox.mailLink(userSub, "undo_link", UNDO_LINK_ASKED_TTL_MS);
        }
      }
    } catch (err) {
      // One answer for every address, a fault included.
      console.error("mfa_undo_link_failed", err instanceof Error ? err.name : "unknown");
    }
    await new Promise((done) => setTimeout(done, Math.max(0, answerAt - Date.now())));
    return c.json({ ok: true });
  });

  // No sign-in: the link is the proof. It is 32 random bytes, kept as a hash, and ends here.
  app.post("/v1/mfa/undo", async (c) => {
    if (!store || !config.mfaRecovery) return c.json({ error: "service_unavailable" }, 503);
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const link = typeof body?.token === "string" ? readUndoToken(body.token) : null;
    // Claimed in one statement, so two requests at one moment do not both run.
    if (!link || !(await store.claimMfaUndoLink(link.userSub, link.tokenHash))) {
      return c.json({ error: "link_refused", message: "This link is used or too old." }, 400);
    }
    try {
      // The password and the sign-ins first, the app last: a fault never leaves the old password good with no app.
      // Each step can run twice with no harm, and the link ends only after them.
      const newPasswordAsked = await config.mfaRecovery.lockOutStrangers(link.userSub);
      await store.clearTrustedDevices(link.userSub);
      await config.mfaRecovery.switchOff(link.userSub);
      config.hasMfa?.forget?.(link.userSub);
      await store.finishMfaUndo(link.userSub);
      return c.json({ ok: true, newPasswordAsked });
    } catch (err) {
      await store.releaseMfaUndoLink(link.userSub, link.tokenHash).catch(() => undefined);
      throw err;
    }
  });

  // No sign-in: the person cannot sign in without the app they lost. A code only switches the app off;
  // the password is still needed, and an Owner or Admin must set up a new app before a workspace opens.
  app.post("/v1/mfa/recover", async (c) => {
    if (!store || !config.mfaRecovery) return c.json({ error: "service_unavailable" }, 503);
    const body = (await c.req.json().catch(() => null)) as { email?: unknown; code?: unknown } | null;
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    const code = typeof body?.code === "string" ? body.code : "";
    if (!email || email.length > 320 || !email.includes("@") || !code || code.length > 64) {
      return c.json({ error: "invalid_request", message: "Give the email and one recovery code." }, 400);
    }
    const emailHash = createHash("sha256").update(email).digest("hex");
    if (!(await store.allowMfaRecoveryAttempt(emailHash))) {
      return c.json({ error: "rate_limited", message: "Too many tries. Try again in an hour." }, 429);
    }
    // One answer for an unknown address, a wrong code and a used code: the form must not say which.
    const refused = () => c.json({ error: "recovery_refused", message: "That email and code do not match." }, 400);
    const userSub = await config.mfaRecovery.findUserSub(email);
    if (!userSub) return refused();
    const codeHash = hashRecoveryCode(userSub, code);
    if (!(await store.useMfaRecoveryCode(userSub, codeHash))) return refused();
    try {
      // Whoever holds a code may be a stranger with the paper list: every remembered device is asked again.
      // First, so a fault never leaves the app off with a device still good.
      await store.clearTrustedDevices(userSub);
      await config.mfaRecovery.switchOff(userSub);
    } catch (err) {
      await store.restoreMfaRecoveryCode(userSub, codeHash);
      throw err;
    }
    // This instance stops trusting its kept "yes" now. Another warm instance drops its own when it sees that
    // the person has no code left (requireRecoveryCodes), which is the case once finishMfaRecovery has run.
    config.hasMfa?.forget?.(userSub);
    // The other codes end here, so the old paper list cannot switch the new app off; the person gets new codes
    // with the new app. Activity names the use only once the app is off. A fault here must not hide that it is off.
    await store.finishMfaRecovery(userSub).catch((err: unknown) => console.error(err));
    return c.json({ ok: true });
  });

  app.post("/v1/orgs", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    const parsed = CreateOrgInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    try {
      const ownerEmail =
        user.email ?? (await resolveVerifiedEmail(extractBearerToken(c.req.header("authorization")) ?? "")) ?? `${user.sub}@users.invalid`;
      const org = await store.createOrg(user.sub, ownerEmail, parsed.data);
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

  async function reviewBrands(member: MembershipRecord) {
    const brands = await store!.listBrands(member.orgId, selectedBrands(member) ?? []);
    return brands.map(({ id, name }) => ({ id, name }));
  }

  app.get("/v1/orgs/:orgId/brands", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await workspaceMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    if (member.role === "client_reviewer") {
      return c.json({ allBrands: false, brands: await reviewBrands(member) });
    }
    return c.json({ allBrands: selectedBrands(member) === undefined, brands: await store!.listBrands(member.orgId, selectedBrands(member)) });
  });

  app.post("/v1/orgs/:orgId/brands", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member, "createBrand");
    if (denied) return denied;
    const parsed = CreateBrandInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    let brand;
    try {
      brand = await store!.createBrand(member.orgId, user.sub, parsed.data);
    } catch (err) {
      if (err instanceof BrandLimitError) return c.json({ error: "brand_limit", limit: err.limit, message: brandLimitMessage(err.limit) }, 409);
      throw err;
    }
    if (config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ brand }, 201);
  });

  app.patch("/v1/orgs/:orgId/brands/:brandId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const brandId = c.req.param("brandId");
    if (!UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    const parsed = UpdateBrandInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const brand = await store!.updateBrand(member.orgId, user.sub, brandId, parsed.data);
    if (!brand) return c.json({ error: "brand_not_found" }, 404);
    return c.json({ brand });
  });

  // The words on the product's front label, line by line (engine-port step 2): the render prompt quotes them.
  app.patch("/v1/orgs/:orgId/products/:productId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const productId = c.req.param("productId");
    if (!UUID_RE.test(productId)) return c.json({ error: "invalid_product_id" }, 400);
    const parsed = UpdateProductInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const product = await store!.updateProduct(member.orgId, user.sub, productId, parsed.data);
    if (!product) return c.json({ error: "product_not_found" }, 404);
    return c.json({ product });
  });

  app.get("/v1/orgs/:orgId/products", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.query("brandId");
    if (brandId && !UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    return c.json({ products: await store!.listProducts(member.orgId, brandId || undefined, selectedBrands(member)) });
  });

  app.post("/v1/orgs/:orgId/products", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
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
    return c.json({ facts: await store!.listFacts(member.orgId, brandId, selectedBrands(member)) });
  });

  app.post("/v1/orgs/:orgId/brands/:brandId/facts", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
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
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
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
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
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
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const parsed = CreateAgentGrantInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const grant = await store!.createAgentGrant(member.orgId, user.sub, parsed.data);
    return c.json({ grant }, 201);
  });

  // The approval screen: an Owner or Admin allows the AI app that started a sign-in. The app is the one the sealed
  // request names, so the person never types a link and the body cannot name another app.
  app.post("/v1/orgs/:orgId/agent-grants/approve", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    if (!config.oauth) return c.json({ error: "service_unavailable" }, 503);
    const parsed = ApproveAgentInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const clientIdUrl = await appOfRequest(config.oauth, parsed.data.request);
    if (!clientIdUrl) return c.json({ error: "request_expired", message: "This request is too old. Go back to your AI app and connect again." }, 400);
    // One record per app in a workspace: a new choice of access takes the place of the old one.
    const { grant, created } = await store!.setAgentGrantAccess(member.orgId, user.sub, { clientIdUrl, scopeMode: parsed.data.scopeMode });
    const origin = new URL(c.req.url).origin;
    return c.json({ grant, continueUrl: `${origin}/oauth/continue?${new URLSearchParams({ request: parsed.data.request })}` }, created ? 201 : 200);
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

  // --- Delete and restore one brand, product or ad. It is hidden at once and kept for 30 days. ---

  /** A brand or a product takes much with it, so only an Owner or an Admin deletes or restores one. */
  const mayDelete = (role: OrgRole, kind: DeletableKind) =>
    kind === "creative" ? canEditWorkspaceEntities(role) : canManageSecretsAndGrants(role);

  const deleteItemRoute = (kind: DeletableKind) => async (c: Context) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId") ?? "", user.sub);
    if (!member || !mayDelete(member.role, kind)) return c.json({ error: "forbidden" }, 403);
    const itemId = c.req.param("itemId") ?? "";
    if (!UUID_RE.test(itemId)) return c.json({ error: "not_found" }, 404);
    const selection = selectedBrands(member);
    if (selection && (kind !== "creative" || !await store!.allowsBrandRefs(member.orgId, selection, { creativeId: itemId.toLowerCase() }))) {
      return c.json({ error: "forbidden" }, 403);
    }
    const res = await store!.deleteItem(member.orgId, user.sub, kind, itemId);
    if (!res.ok) return c.json({ error: res.reason }, res.reason === "busy" ? 409 : 404);
    if (kind !== "creative" && config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ deleted: res.deleted });
  };
  app.delete("/v1/orgs/:orgId/brands/:itemId", deleteItemRoute("brand"));
  app.delete("/v1/orgs/:orgId/products/:itemId", deleteItemRoute("product"));
  app.delete("/v1/orgs/:orgId/creatives/:itemId", deleteItemRoute("creative"));

  app.get("/v1/orgs/:orgId/deleted", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const found = await store!.listDeletedItems(member.orgId, selectedBrands(member));
    return c.json({ deleted: found.slice(0, DELETED_LIST_MAX), truncated: found.length > DELETED_LIST_MAX });
  });

  app.post("/v1/orgs/:orgId/deleted/:deletedId/restore", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const deletedId = c.req.param("deletedId");
    if (!UUID_RE.test(deletedId)) return c.json({ error: "not_found" }, 404);
    const selection = selectedBrands(member);
    if (selection && !(await store!.listDeletedItems(member.orgId, selection)).some((item) => item.id === deletedId.toLowerCase())) {
      return c.json({ error: "forbidden" }, 403);
    }
    const res = await store!.restoreItem(member.orgId, user.sub, deletedId, (kind) => mayDelete(member.role, kind));
    if (!res.ok && res.reason === "brand_limit") return c.json({ error: res.reason, limit: res.limit, message: brandLimitMessage(res.limit) }, 409);
    if (!res.ok) return c.json({ error: res.reason }, res.reason === "not_found" ? 404 : res.reason === "forbidden" ? 403 : 409);
    if (res.restored.kind !== "creative" && config.enqueueSearchIndex) {
      await config.enqueueSearchIndex(member.orgId).catch(() => {});
    }
    return c.json({ restored: res.restored });
  });

  app.get("/v1/orgs/:orgId/audit", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const before = c.req.query("before");
    if (before !== undefined && !UUID_RE.test(before)) return c.json({ error: "invalid_request" }, 400);
    const pageSize = 50;
    const rows = await store!.listAuditEvents(member.orgId, pageSize + 1, before?.toLowerCase());
    const events = rows.slice(0, pageSize);
    return c.json({ events, nextBefore: rows.length > pageSize ? events.at(-1)?.id : undefined });
  });

  // --- Phase 3: Creative Production, QA, Approval & BYOK Research ---

  app.get("/v1/orgs/:orgId/batches", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.query("brandId");
    if (brandId && !UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    return c.json({ batches: await store!.listBatches(member.orgId, brandId || undefined, selectedBrands(member)) });
  });

  app.post("/v1/orgs/:orgId/batches", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const parsed = CreateBatchInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const copy = await briefCopyIsPlaceable(parsed.data, copyIsPlaceable);
    if (copy === "unavailable") {
      return c.json({ error: "pixel_service_unavailable", message: "The words could not be checked. Try again." }, 503);
    }
    if (copy === "not_placeable") {
      return c.json(
        { error: "copy_not_placeable", message: "A headline has a character or a word that cannot be placed." },
        400,
      );
    }
    const created = await store!.createBatch(member.orgId, user.sub, parsed.data);
    if (created === "copy_excluded") return c.json({ error: created, message: COPY_EXCLUDED }, 400);
    if (created === "accent_colour_missing") return c.json({ error: created, message: ACCENT_COLOUR_MISSING }, 400);
    if (!created) return c.json({ error: "product_not_found" }, 404);
    if (created === "campaign_not_found") {
      return c.json(
        { error: "campaign_not_found", message: "Pick an active campaign for the same brand and product." },
        404,
      );
    }
    return c.json(created, 201);
  });

  app.get("/v1/orgs/:orgId/campaigns", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const brandId = c.req.query("brandId");
    if (brandId && !UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    return c.json({ campaigns: await store!.listCampaigns(member.orgId, brandId || undefined, selectedBrands(member)) });
  });

  app.post("/v1/orgs/:orgId/campaigns", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const parsed = CreateCampaignInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const campaign = await store!.createCampaign(member.orgId, user.sub, campaignForMember(parsed.data, selectedBrands(member)));
    if (!campaign) return c.json({ error: "product_not_found" }, 404);
    if (campaign === "campaign_id_taken") {
      return c.json({ error: "campaign_id_taken", message: "That id is in use. Send the request with a new id." }, 409);
    }
    return c.json({ campaign }, 201);
  });

  app.patch("/v1/orgs/:orgId/campaigns/:campaignId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const campaignId = c.req.param("campaignId");
    if (!UUID_RE.test(campaignId)) return c.json({ error: "invalid_campaign_id" }, 400);
    const parsed = UpdateCampaignInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const campaign = await store!.updateCampaign(member.orgId, user.sub, campaignId, parsed.data);
    if (!campaign) return c.json({ error: "campaign_not_found" }, 404);
    return c.json({ campaign });
  });

  app.get("/v1/orgs/:orgId/creatives", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const batchId = c.req.query("batchId");
    if (batchId && !UUID_RE.test(batchId)) return c.json({ error: "invalid_batch_id" }, 400);
    return c.json({ creatives: await store!.listCreatives(member.orgId, batchId || undefined, selectedBrands(member)) });
  });

  app.post("/v1/orgs/:orgId/creatives/:creativeId/qa", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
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
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_creative_id" }, 400);
    const parsed = SetApprovalInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const creative = await store!.setCreativeApproval(member.orgId, user.sub, creativeId, parsed.data);
    if (!creative) return c.json({ error: "not_found" }, 404);
    if (creative === "stale") {
      return c.json({ error: "stale_image", message: "This image changed. Look at the new one, then decide." }, 409);
    }
    if (creative === "has_final" || creative === "is_final") return c.json({ error: creative, message: APPROVAL_REFUSALS[creative] }, 409);
    return c.json({ creative });
  });

  app.get("/v1/orgs/:orgId/change-requests", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const creativeId = c.req.query("creativeId");
    const batchId = c.req.query("batchId");
    if ((creativeId && !UUID_RE.test(creativeId)) || (batchId && !UUID_RE.test(batchId))) {
      return c.json({ error: "invalid_request", message: "creativeId and batchId must be valid UUIDs." }, 400);
    }
    return c.json({ changeRequests: await store!.listChangeRequests(member.orgId, { creativeId, batchId }, selectedBrands(member)) });
  });

  app.patch("/v1/orgs/:orgId/change-requests/:changeRequestId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const changeRequestId = c.req.param("changeRequestId");
    if (!UUID_RE.test(changeRequestId)) return c.json({ error: "not_found" }, 404);
    const parsed = ResolveChangeRequestInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const changeRequest = await store!.resolveChangeRequest(member.orgId, user.sub, changeRequestId, parsed.data.status);
    if (!changeRequest) return c.json({ error: "not_found" }, 404);
    return c.json({ changeRequest });
  });

  app.post("/v1/orgs/:orgId/creatives/:creativeId/promote-final", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_creative_id" }, 400);
    const result = await store!.promoteToFinal(member.orgId, user.sub, creativeId);
    if (!result.ok && result.code === "copy_excluded") return c.json({ error: "copy_excluded", message: COPY_EXCLUDED }, 400);
    if (!result.ok) return c.json({ error: "final_promotion_blocked", message: result.reason }, 409);
    return c.json({ creative: result.finalCreative }, 201);
  });

  app.post("/v1/orgs/:orgId/research", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const parsed = ResearchQueryInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const result = await research(production!, member.orgId, user.sub, parsed.data.query, parsed.data.maxResults);
    return result.ok ? c.json(result.response) : c.json(failure(result), result.status);
  });

  // --- Phase 4: Async Render Queue, Client-Safe Sharing, Exports & Org Deletion ---
  app.post("/v1/orgs/:orgId/creatives/:creativeId/render", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_request", message: "creativeId must be a valid UUID." }, 400);
    const result = await queueRender(production!, member.orgId, user.sub, creativeId);
    return result.ok ? c.json({ job: result.job }, 202) : c.json(failure(result), result.status);
  });

  app.post("/v1/orgs/:orgId/creatives/:creativeId/refine", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_request", message: "creativeId must be a valid UUID." }, 400);
    const parsed = RefineCreativeInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const result = await refineCreative(production!, member.orgId, user.sub, creativeId, parsed.data);
    return result.ok ? c.json({ job: result.job, creative: result.creative }, 202) : c.json(failure(result), result.status);
  });

  // --- Members and invites ---

  class AppAlreadyOff extends Error {}
  const USER_SUB_RE = /^[\w.:-]{1,128}$/;
  const INVITE_TOKEN_RE = /^papa_inv_[A-Za-z0-9_-]{32}$/;
  const lastOwner = { error: "last_owner", message: "A workspace needs one Owner. In People, choose Transfer ownership first." };

  app.get("/v1/orgs/:orgId/members", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const members = (await store!.listMembers(member.orgId)).map((m) => ({
      userSub: m.userSub,
      email: m.email,
      role: m.role,
      isYou: m.userSub === user.sub,
      ...((m.role === "member" || m.role === "client_reviewer") && canManageSecretsAndGrants(member.role)
        ? { allBrands: selectedBrands(m) === undefined, brandIds: selectedBrands(m) ?? [] } : {}),
    }));
    const invites = canManageSecretsAndGrants(member.role) ? await store!.listInvites(member.orgId) : [];
    return c.json({ members, invites, yourRole: member.role });
  });

  app.post("/v1/orgs/:orgId/invites", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const parsed = CreateInviteInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    if (!canManageRole(member.role, parsed.data.role)) return c.json({ error: "forbidden" }, 403);
    const created = await store!.createInvite(member.orgId, user.sub, parsed.data);
    if (created === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (created === "rate_limited") {
      return c.json({ error: "rate_limited", message: "This workspace reached its invite limit for 24 hours. Try again later." }, 429);
    }
    const invitePath = `/invite/${created.rawToken}`;
    // The link stays valid when the mail fails: the person who invites copies it.
    let emailSent = false;
    if (config.sendInviteMail && config.webAppUrl) {
      // The invite is saved by now. A fault here must not lose the one-time link, so the mail falls back to a plain name.
      const workspaceName = await store!
        .listUserOrgs(user.sub)
        .then((orgs) => orgs.find((o) => o.id === member.orgId)?.name ?? "")
        .catch(() => "");
      emailSent = await config
        .sendInviteMail({
          to: created.invite.email,
          workspaceName,
          roleLabel: ROLE_LABELS[created.invite.role] ?? "Member",
          link: `${config.webAppUrl}${invitePath}`,
        })
        .catch(() => false);
    }
    // The token is shown once. Only its hash is stored, and no cache may keep the answer.
    c.header("Cache-Control", "no-store");
    return c.json({ invite: created.invite, token: created.rawToken, invitePath, emailSent }, 201);
  });

  app.delete("/v1/orgs/:orgId/invites/:inviteId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const inviteId = c.req.param("inviteId");
    if (!UUID_RE.test(inviteId)) return c.json({ error: "not_found" }, 404);
    const pending = (await store!.listInvites(member.orgId)).find((i) => i.id === inviteId);
    if (!pending) return c.json({ error: "not_found" }, 404);
    if (!canManageRole(member.role, pending.role)) return c.json({ error: "forbidden" }, 403);
    const invite = await store!.revokeInvite(member.orgId, user.sub, inviteId);
    if (!invite) return c.json({ error: "not_found" }, 404);
    if (invite === "forbidden") return c.json({ error: "forbidden" }, 403);
    return c.json({ invite });
  });

  // This affects every workspace the person uses. Always require a fresh, purpose-bound inbox proof.
  app.post("/v1/orgs/:orgId/members/:userSub/reset-mfa", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const actor = await requireOrgMember(c.req.param("orgId"), user.sub);
    const targetSub = c.req.param("userSub");
    if (!actor || actor.role !== "owner" || !USER_SUB_RE.test(targetSub) || targetSub === user.sub) {
      return c.json({ error: "forbidden" }, 403);
    }
    const { hasMfa, mfaRecovery, sendMfaMail } = config;
    if (!store || !hasMfa || !mfaRecovery || !sendMfaMail) return c.json({ error: "service_unavailable" }, 503);
    const target = await store.getMembership(actor.orgId, targetSub);
    if (!target || !mayResetMemberMfa(actor, target)) return c.json({ error: "forbidden" }, 403);
    const body = await c.req.json<{ action?: unknown; code?: unknown }>().catch(() => null);
    const hash = (code: string) => hashOwnerResetCode(user.sub, actor.orgId, targetSub, code);
    try {
      if (await hasMfa(user.sub)) await requireRecoveryCodes(config, user.sub);
      if (body?.action === "send_code") {
        const code = newInboxCode();
        if (!(await store.issueMfaInboxCode(user.sub, hash(code)))) return c.json({ error: "rate_limited" }, 429);
        const to = await mfaRecovery.findEmail(user.sub);
        if (!to || !(await sendMfaMail({ kind: "owner_reset_code", to, code, targetEmail: target.email }))) {
          console.error("owner_reset_code_failed");
          return c.json({ error: "mail_failed" }, 502);
        }
        return c.json({ sent: true });
      }
      // Spend the proof once, even if permissions change or Cognito fails partway through.
      if (body?.action !== "reset" || typeof body.code !== "string" || !/^\d{6}$/.test(body.code)
        || !(await store.useMfaInboxCode(user.sub, hash(body.code)))) {
        return c.json({ error: "email_code_wrong" }, 403);
      }
      const workspaceName = await store.resetMemberMfa(actor.orgId, user.sub, targetSub, async () => {
        hasMfa.forget?.(targetSub);
        if (!(await hasMfa(targetSub))) throw new AppAlreadyOff();
        // End existing sessions before relaxing sign-in. Only "This was not me" changes the password.
        await mfaRecovery.signOutEverywhere(targetSub);
        await mfaRecovery.switchOff(targetSub);
        hasMfa.forget?.(targetSub);
      });
      if (workspaceName === null) return c.json({ error: "forbidden" }, 403);
      let emailSent = false;
      try {
        const [ownerEmail, to] = await Promise.all([mfaRecovery.findEmail(user.sub), mfaRecovery.findEmail(targetSub)]);
        if (ownerEmail && to) emailSent = await sendMfaMail({ kind: "owner_reset", to, ownerEmail, workspaceName });
      } catch {
        // The reset committed. Report a delivery failure without logging provider details.
      }
      if (!emailSent) console.error("owner_reset_notice_failed");
      return c.json({ ok: true, emailSent });
    } catch (err) {
      if (err instanceof RecoveryCodesRequiredError) throw err;
      if (err instanceof AppAlreadyOff) return c.json({ error: "mfa_not_on" }, 409);
      if (body?.action === "send_code") {
        console.error("owner_reset_code_failed");
        return c.json({ error: "mail_failed" }, 502);
      }
      console.error("owner_reset_failed");
      return c.json({ error: "reset_failed" }, 502);
    }
  });

  app.post("/v1/orgs/:orgId/transfer-ownership", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const actor = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!actor || actor.role !== "owner") return c.json({ error: "forbidden" }, 403);
    const body = await c.req.json<{ action?: unknown; targetUserSub?: unknown; code?: unknown; confirmation?: unknown }>().catch(() => null);
    const targetSub = body?.targetUserSub;
    if (typeof targetSub !== "string" || !USER_SUB_RE.test(targetSub)) return c.json({ error: "invalid_request" }, 400);
    const { hasMfa, mfaRecovery, sendMfaMail } = config;
    if (!store || !hasMfa || !mfaRecovery || !sendMfaMail) return c.json({ error: "service_unavailable" }, 503);
    const { orgId } = actor;
    const hash = (code: string) => hashTransferCode(user.sub, orgId, targetSub, code);
    try {
      if (await hasMfa(user.sub)) await requireRecoveryCodes(config, user.sub);
      if (body?.action === "send_code") {
        const target = await store.getMembership(orgId, targetSub);
        if (!target || !eligibleForOwnership(target, user.sub)) return c.json({ error: "forbidden" }, 403);
        const org = (await store.listUserOrgs(user.sub)).find((o) => o.id === orgId && o.role === "owner");
        if (!org) return c.json({ error: "forbidden" }, 403);
        const to = await mfaRecovery.findEmail(user.sub, { verifiedOnly: true });
        if (!to) return c.json({ error: "email_unverified" }, 403);
        const code = newInboxCode();
        if (!(await store.issueMfaInboxCode(user.sub, hash(code)))) return c.json({ error: "rate_limited" }, 429);
        const sent = await sendMfaMail({ kind: "transfer_code", to, code, targetEmail: target.email, workspaceName: org.name });
        if (!sent) return c.json({ error: "mail_failed" }, 502);
        return c.json({ sent: true });
      }
      if (body?.action !== "transfer" || body.confirmation !== "TRANSFER") return c.json({ error: "confirmation_required" }, 400);
      // Spend the proof even if a concurrent change prevents the handover.
      if (typeof body.code !== "string" || !/^\d{6}$/.test(body.code) || !(await store.useMfaInboxCode(user.sub, hash(body.code)))) {
        return c.json({ error: "email_code_wrong" }, 403);
      }
      const workspaceName = await store.transferOwnership(orgId, user.sub, targetSub);
      if (workspaceName === null) return c.json({ error: "forbidden" }, 403);

      // Both notices are independent. A lookup or delivery failure cannot undo a committed transfer.
      const notify = async (sub: string, role: "owner" | "admin") => {
        const to = await mfaRecovery.findEmail(sub, { verifiedOnly: true });
        return to ? sendMfaMail({ kind: "ownership_transferred", to, workspaceName, role }) : false;
      };
      const sent = await Promise.allSettled([notify(targetSub, "owner"), notify(user.sub, "admin")]);
      const emailsSent = sent.every((result) => result.status === "fulfilled" && result.value);
      if (!emailsSent) console.error("ownership_transfer_notice_failed");
      return c.json({ ok: true, emailsSent });
    } catch (err) {
      if (err instanceof RecoveryCodesRequiredError || err instanceof AccountDeletedError) throw err;
      console.error("ownership_transfer_failed");
      return c.json({ error: body?.action === "send_code" ? "mail_failed" : "transfer_failed" }, 502);
    }
  });

  const brandSelection = z.object({
    allBrands: z.boolean(),
    brandIds: z.array(z.string().uuid().toLowerCase()).default([]),
  }).strict();

  app.put("/v1/orgs/:orgId/members/:userSub/brands", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const targetSub = c.req.param("userSub");
    if (!USER_SUB_RE.test(targetSub)) return c.json({ error: "not_found" }, 404);
    const parsed = brandSelection.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const changed = await store!.setMemberBrands(member.orgId, user.sub, targetSub, parsed.data);
    if (changed === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (!changed) return c.json({ error: "not_found" }, 404);
    return c.json({ member: changed });
  });

  app.patch("/v1/orgs/:orgId/members/:userSub", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const targetSub = c.req.param("userSub");
    if (!USER_SUB_RE.test(targetSub)) return c.json({ error: "not_found" }, 404);
    const parsed = SetMemberRoleInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const target = await store!.getMembership(member.orgId, targetSub);
    if (!target) return c.json({ error: "not_found" }, 404);
    // The actor must outrank both the role the person has and the role they would get.
    if (!canChangeRole(member.role, target.role, parsed.data.role)) {
      return c.json({ error: "forbidden" }, 403);
    }
    const changed = await store!.setMemberRole(member.orgId, user.sub, targetSub, parsed.data.role);
    if (changed === "last_owner") return c.json(lastOwner, 409);
    if (changed === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (!changed) return c.json({ error: "not_found" }, 404);
    return c.json({ member: { userSub: changed.userSub, email: changed.email, role: changed.role } });
  });

  app.delete("/v1/orgs/:orgId/members/:userSub", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    if (c.req.param("userSub") !== user.sub) await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const targetSub = c.req.param("userSub");
    if (!USER_SUB_RE.test(targetSub)) return c.json({ error: "not_found" }, 404);
    // Any member may leave. Removing another person needs a role above theirs.
    if (targetSub !== user.sub) {
      const target = await store!.getMembership(member.orgId, targetSub);
      if (!target) return c.json({ error: "not_found" }, 404);
      if (!canManageRole(member.role, target.role)) return c.json({ error: "forbidden" }, 403);
    }
    const removed = await store!.removeMember(member.orgId, user.sub, targetSub);
    if (removed === "last_owner") return c.json(lastOwner, 409);
    if (removed === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (!removed) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true });
  });

  app.post("/v1/invites/accept", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    if (!store) return c.json({ error: "service_unavailable" }, 503);
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    const token = typeof body?.token === "string" ? body.token : "";
    if (!INVITE_TOKEN_RE.test(token)) return c.json({ error: "not_found" }, 404);
    const email = await resolveVerifiedEmail(extractBearerToken(c.req.header("authorization")) ?? "");
    if (!email) {
      return c.json({ error: "email_unverified", message: "Confirm your email address, then sign in again." }, 403);
    }
    const result = await store.acceptInvite(token, user.sub, email);
    if (result === null) return c.json({ error: "not_found", message: "This invite has ended or was used." }, 404);
    if (result === "email_mismatch") {
      return c.json({ error: "email_mismatch", message: "This invite is for another email address. Sign in with that address." }, 403);
    }
    if (result === "already_member") return c.json({ error: "already_member", message: "You are in this workspace already." }, 409);
    return c.json({ orgId: result.orgId, role: result.role });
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
    return c.json({ shares: await store!.listShareLinks(member.orgId, batchId, selectedBrands(member)) });
  });

  app.get("/v1/orgs/:orgId/creatives/:creativeId/media", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member, "read");
    if (denied) return denied;
    const creativeId = c.req.param("creativeId");
    if (!UUID_RE.test(creativeId)) return c.json({ error: "invalid_creative_id" }, 400);
    const asked = c.req.query("version");
    if (asked !== undefined && asked !== "current" && asked !== "previous") {
      return c.json({ error: "invalid_request", message: "version must be 'current' or 'previous'." }, 400);
    }
    const version = asked === "previous" ? "previous" : "current";
    const result = await creativeMedia(production!, member.orgId, creativeId, version, BROWSER_LINK_SECONDS);
    if (!result.ok) return c.json(failure(result), result.status);
    c.header("Cache-Control", "no-store");
    return c.json({ url: result.url, mediaKey: result.mediaKey, expiresInSeconds: result.expiresInSeconds });
  });

  app.post("/v1/orgs/:orgId/shares", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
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
    const denied = await checkBrandAccess(c, member, "read");
    if (denied) return denied;
    const shareId = c.req.param("shareId");
    if (!UUID_RE.test(shareId)) return c.json({ error: "invalid_request", message: "shareId must be a valid UUID." }, 400);
    const share = await store!.revokeShareLink(member.orgId, user.sub, shareId);
    if (!share) return c.json({ error: "not_found" }, 404);
    return c.json({ share });
  });

  // The review link again, for a person who may make one. Papa. keeps the token encrypted with the workspace's
  // KMS envelope; a link made before that, or one that is switched off or has run out, is not given again.
  // A GET, so read-only and a held brand leave it open: copying a link changes nothing of the work.
  app.get("/v1/orgs/:orgId/shares/:shareId/link", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member, "read");
    if (denied) return denied;
    const shareId = c.req.param("shareId");
    if (!UUID_RE.test(shareId)) return c.json({ error: "invalid_request", message: "shareId must be a valid UUID." }, 400);
    const copy = await store!.copyShareLink(member.orgId, user.sub, shareId);
    c.header("Cache-Control", "no-store");
    if (copy.ok) return c.json({ token: copy.rawToken, reviewPath: `/r/${copy.rawToken}` });
    if (copy.reason === "not_found") return c.json({ error: "not_found" }, 404);
    if (copy.reason === "inactive") {
      return c.json({ error: "share_inactive", message: "This link is switched off or has run out. Make a new link." }, 409);
    }
    return c.json({ error: "link_not_kept", message: "This link was made before links could be copied again. Make a new link." }, 409);
  });

  // Only hand off after commit. Delivery checks each recipient's current brand access.
  async function notifyTeam(orgId: string, batchId: string, briefTitle: string, input: z.infer<typeof ShareDecisionInputSchema>, shareLabel?: string) {
    if (!config.enqueueReviewMail) return reviewMailFailure("unconfigured");
    const { decision, changes, note } = input;
    try {
      await config.enqueueReviewMail({
        orgId, batchId, briefTitle, decision,
        ...(shareLabel ? { shareLabel } : {}),
        ...(decision === "changes_requested" ? { changes, note } : {}),
      });
    } catch {
      reviewMailFailure("queue");
    }
  }

  app.get("/v1/orgs/:orgId/review", async (c) => {
    c.header("Cache-Control", "no-store");
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await workspaceMember(c.req.param("orgId"), user.sub);
    if (member?.role !== "client_reviewer") return c.json({ error: "forbidden" }, 403);
    const [brands, ads, gap] = await Promise.all([
      reviewBrands(member), store!.listReviewAds(member.orgId, selectedBrands(member) ?? []), planGap(member.orgId),
    ]);
    const storage = config.exportStorage;
    if (ads.length && !storage) return c.json({ error: "service_unavailable" }, 503);
    const creatives = await Promise.all(ads.map(async ({ mediaKey, ...ad }) => ({
      ...ad,
      canApprove: !gap && ad.canApprove,
      imageUrl: await storage!.presignDownload(mediaKey, BROWSER_LINK_SECONDS),
      imageVersion: imageVersion(mediaKey),
    })));
    return c.json({ brands, creatives });
  });

  app.post("/v1/orgs/:orgId/review/:creativeId/decision", async (c) => {
    c.header("Cache-Control", "no-store");
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await workspaceMember(c.req.param("orgId"), user.sub);
    if (member?.role !== "client_reviewer") return c.json({ error: "forbidden" }, 403);
    const id = c.req.param("creativeId");
    if (!UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const parsed = ShareDecisionInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const input = parsed.data;
    if (input.decision === "changes_requested" && !input.note && !input.changes?.length) {
      return c.json({ error: "invalid_request", message: "Say what needs to change." }, 400);
    }
    const ad = await store!.decideReview(member.orgId, user.sub, id, input, Boolean(config.billingLock && config.billing));
    if (!ad) return c.json({ error: "not_found" }, 404);
    if (ad === "stale") return c.json({ error: "stale_image", message: "This image changed. Look at the new one, then decide." }, 409);
    if (ad === "view_only") return c.json({ error: "view_only", message: VIEW_ONLY_MESSAGE }, 403);
    await notifyTeam(member.orgId, ad.batchId, ad.briefTitle, input);
    return c.json({ creative: { id, approvalState: ad.approvalState } });
  });

  // Public revocable client review endpoint — returns only client-safe fields (no prompts, secrets, or emails).
  // The client review link. The token is the only credential, so each answer holds the least it can.
  const shareToken = (raw: string | undefined) => (raw && raw.length >= 16 && raw.length <= 128 ? raw : null);
  /** True when the workspace of the link is read-only: its plan ended. */
  async function shareIsViewOnly(token: string): Promise<boolean> {
    const orgId = await store!.getShareOrgId(token);
    const gap = orgId ? await planGap(orgId) : null;
    return gap === "ended" || gap === "disputed";
  }

  app.get("/r/:token", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    if (!store) return c.json({ error: "not_found" }, 404);
    const token = shareToken(c.req.param("token"));
    if (!token) return c.json({ error: "not_found" }, 404);
    const view = await store.getPublicShareView(token);
    if (!view) return c.json({ error: "not_found" }, 404);
    // Read-only: the client still sees the ads and cannot decide. No word about money.
    if (view.canApprove && (await shareIsViewOnly(token))) view.canApprove = false;
    const storage = config.exportStorage;
    const creatives = await Promise.all(
      view.creatives.map(async ({ mediaKey, ...creative }) => {
        // A client sees an image only after it passed its checks.
        const visible = Boolean(storage && mediaKey && creative.qaStatus === "pass");
        return {
          ...creative,
          imageUrl: visible ? await storage!.presignDownload(mediaKey!, BROWSER_LINK_SECONDS) : null,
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
    const viewOnly = () => c.json({ error: "view_only", message: "This link is for viewing only." }, 403);
    if (!view.canApprove || (await shareIsViewOnly(token))) return viewOnly();
    const stale = () =>
      c.json({ error: "stale_image", message: "This image changed. Look at the new one, then decide." }, 409);
    if (!seen) return view.creatives.some((cr) => cr.id === creativeId) ? stale() : c.json({ error: "not_found" }, 404);
    const creative = await store.setCreativeApprovalByShare(token, creativeId, {
      approvalState: parsed.data.decision,
      note: parsed.data.note,
      reviewedMediaKey: seen.mediaKey!,
      changes: parsed.data.changes,
    // Read again with the workspace's row held: a plan that ends at this moment lets no decision through.
    }, { refuseEndedPlan: Boolean(config.billingLock && config.billing) });
    if (!creative) return c.json({ error: "not_found" }, 404);
    if (creative === "stale") return stale();
    if (creative === "view_only") return viewOnly();
    await notifyTeam(creative.orgId, view.batch.id, view.batch.title, parsed.data, view.label);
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
    const result = await createExport(production!, member.orgId, { actorSub: user.sub, via: "workspace" }, parsed.data, BROWSER_LINK_SECONDS);
    if (!result.ok) return c.json(failure(result), result.status);
    c.header("Cache-Control", "no-store");
    return c.json({ export: result.export, downloadUrl: result.downloadUrl }, 201);
  });

  app.get("/v1/orgs/:orgId/exports/:exportId/download", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canManageSecretsAndGrants(member.role)) return c.json({ error: "forbidden" }, 403);
    const exportId = c.req.param("exportId");
    if (!UUID_RE.test(exportId)) return c.json({ error: "invalid_export_id" }, 400);
    const result = await exportDownload(production!, member.orgId, exportId, BROWSER_LINK_SECONDS, { actorSub: user.sub, via: "workspace" });
    if (!result.ok) return c.json(failure(result), result.status);
    c.header("Cache-Control", "no-store");
    return c.json({ downloadUrl: result.downloadUrl, expiresInSeconds: result.expiresInSeconds });
  });

  // The plan and its state, for a person of the workspace. It reads only what Papa. keeps, and shows no Stripe id.
  app.get("/v1/orgs/:orgId/billing", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member) return c.json({ error: "forbidden" }, 403);
    const [billing, house, hadHouse, used, paused, making] = await Promise.all([
      store!.getOrgBilling(member.orgId),
      store!.getHousePlan(member.orgId),
      store!.hadHousePlan(member.orgId),
      store!.countBrands(member.orgId, selectedBrands(member)),
      store!.countPausedBrands(member.orgId, selectedBrands(member)),
      store!.countBriefsInMaking(member.orgId, selectedBrands(member)),
    ]);
    const locked = Boolean(config.billingLock && config.billing) && hasNoPlanYet(billing, house);
    // `readOnly`: the workspace paid before and has no plan now. It can see, download and delete.
    const readOnly = Boolean(config.billingLock && config.billing) && planHasEnded(billing, house);
    // `disputed`: read-only because a payment is in dispute at Stripe, until the dispute closes.
    const disputed = readOnly && hasOpenDispute(billing, house);
    // `trial`: Solo would start with its 30 days free, by the rule Checkout itself uses.
    // `brands`: how many are open, the number the plan has room for (null: no plan sets one), and how many
    // are paused. The number is worked out from the plan in this same answer, so the two never disagree.
    const brands = { used, limit: brandLimitOf(billing, house), paused };
    // `briefs`: how many have an image being made at this moment, and the fair-use guard, the same for every plan.
    const briefs = { making, limit: BRIEFS_AT_A_TIME };
    return c.json({ billing: publicBilling(billing), house, locked, readOnly, disputed, trial: hasTrialLeft(billing, hadHouse), brands, briefs });
  });

  // The Owner's pick of the brands that stay open. Every other brand of the workspace is paused, never deleted.
  app.put("/v1/orgs/:orgId/billing/brands", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || member.role !== "owner") return c.json({ error: "forbidden" }, 403);
    const body = (await c.req.json().catch(() => null)) as { open?: unknown } | null;
    const open = body?.open;
    if (!Array.isArray(open) || open.length > 100 || !open.every((id) => typeof id === "string" && UUID_RE.test(id))) {
      return c.json({ error: "invalid_request", message: "open is the list of the ids of the brands that stay open." }, 400);
    }
    const answer = await store!.setOpenBrands(member.orgId, user.sub, [...new Set(open as string[])]);
    if (answer.ok) return c.json({ brands: { used: answer.used, limit: answer.limit, paused: answer.paused } });
    if (answer.reason === "too_many") return c.json({ error: "brand_limit", limit: answer.limit, message: brandLimitMessage(answer.limit) }, 409);
    if (answer.reason === "unknown_brand") return c.json({ error: "not_found" }, 404);
    return c.json({ error: "no_limit", message: "This workspace's plan sets no number of brands." }, 409);
  });

  // Sends the Owner to Stripe's Checkout. It gives no plan: only Stripe's message does.
  app.post("/v1/orgs/:orgId/billing/checkout", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || member.role !== "owner") return c.json({ error: "forbidden" }, 403);
    if (!config.billing || !config.webAppUrl) return c.json({ error: "service_unavailable" }, 503);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const body = (await c.req.json().catch(() => null)) as { plan?: unknown } | null;
    const plan = PLANS.find((p) => p === body?.plan) as Plan | undefined;
    if (!plan) return c.json({ error: "invalid_request", message: "plan is solo, team or agency." }, 400);
    const org = (await store!.listUserOrgs(user.sub)).find((o) => o.id === member.orgId);
    if (!org) return c.json({ error: "forbidden" }, 403);
    // No new plan while a payment is in dispute: the workspace would be paid for and still read-only.
    if ((await planGap(member.orgId)) === "disputed") return c.json({ error: "payment_disputed", message: DISPUTE_MESSAGE }, 402);
    // The workspace is the one this Owner was checked for. Nothing else of the body is read.
    const answer = await startCheckout({ store: store!, billing: config.billing, webAppUrl: config.webAppUrl }, { orgId: member.orgId, orgName: org.name, plan });
    if (answer.ok) return c.json({ url: answer.url });
    if (answer.error === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (answer.error === "try_again") return c.json({ error: "try_again", message: "Stripe did not answer. Try again." }, 502);
    const message = answer.error === "plan_exists" ? "This workspace has a plan." : "A payment for this workspace is being confirmed. Try again in a few minutes.";
    return c.json({ error: answer.error, message }, 409);
  });

  // Opens Stripe's own page for card, invoices and cancel.
  app.post("/v1/orgs/:orgId/billing/portal", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || member.role !== "owner") return c.json({ error: "forbidden" }, 403);
    if (!config.billing || !config.webAppUrl) return c.json({ error: "service_unavailable" }, 503);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const url = await openPortal({ store: store!, billing: config.billing, webAppUrl: config.webAppUrl }, member.orgId);
    if (!url) return c.json({ error: "no_plan", message: "This workspace has no plan." }, 409);
    return c.json({ url });
  });

  // Why a change of plan is refused, in words for the Owner.
  const changeRefusal: Record<string, string> = {
    no_plan: "This workspace has no plan.",
    plan_not_active: "A payment for this plan is open. Open Stripe's page to pay it, then change the plan.",
    plan_ending: "This plan is set to end. Open Stripe's page to keep it, then change it.",
    pending_change: "A change is set for the end of the paid month. Undo it first.",
    no_change: "This is the plan the workspace has.",
    mixed_change: "Make one change at a time: first the plan, then the extra brands.",
    no_pending: "No change is waiting.",
    preview_expired: "This amount is more than 15 minutes old. Look at the change again.",
    amount_changed: "The amount changed. Look at the change again.",
  };
  const planTarget = (body: { plan?: unknown; extraBrands?: unknown } | null): Target | null => {
    const plan = PLANS.find((p) => p === body?.plan) as Plan | undefined;
    const extraBrands = body?.extraBrands;
    if (!plan || typeof extraBrands !== "number" || !Number.isInteger(extraBrands) || extraBrands < 0 || extraBrands > MAX_EXTRA_BRANDS) return null;
    return { plan, extraBrands };
  };
  const badTarget = { error: "invalid_request", message: `plan is solo, team or agency. extraBrands is a whole number from 0 to ${MAX_EXTRA_BRANDS}.` } as const;

  // The change is made. When Papa. could not read the new state from Stripe, it shows no plan it is not sure of:
  // 202 says that Stripe's message brings it.
  const changeDone = async (c: Context, orgId: string, kept: boolean) =>
    kept ? c.json({ billing: publicBilling(await store!.getOrgBilling(orgId)) }) : c.json({ confirming: true }, 202);

  // The amount and the date of a change of plan, read from Stripe. It changes nothing.
  app.post("/v1/orgs/:orgId/billing/change/preview", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || member.role !== "owner") return c.json({ error: "forbidden" }, 403);
    if (!config.billing?.change) return c.json({ error: "service_unavailable" }, 503);
    const target = planTarget((await c.req.json().catch(() => null)) as { plan?: unknown; extraBrands?: unknown } | null);
    if (!target) return c.json(badTarget, 400);
    const answer = await previewPlanChange({ store: store!, stripe: config.billing.change, now: config.billing.now }, member.orgId, target);
    if (answer.ok) {
      const { when, amount, currency, at, prorationDate, endsTrial } = answer;
      return c.json({ when, amount, currency, at, prorationDate, endsTrial });
    }
    if (answer.error === "try_again") return c.json({ error: "try_again", message: "Stripe did not answer. Try again." }, 502);
    return c.json({ error: answer.error, message: changeRefusal[answer.error] }, 409);
  });

  // Makes the change the Owner saw, for the amount the Owner saw.
  app.post("/v1/orgs/:orgId/billing/change", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || member.role !== "owner") return c.json({ error: "forbidden" }, 403);
    if (!config.billing?.change) return c.json({ error: "service_unavailable" }, 503);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const body = (await c.req.json().catch(() => null)) as { plan?: unknown; extraBrands?: unknown; when?: unknown; amount?: unknown; prorationDate?: unknown } | null;
    const target = planTarget(body);
    if (!target) return c.json(badTarget, 400);
    const { when, amount, prorationDate } = body ?? {};
    if ((when !== "now" && when !== "period_end") || typeof amount !== "number" || !Number.isSafeInteger(amount) || typeof prorationDate !== "number" || !Number.isSafeInteger(prorationDate) || prorationDate <= 0) {
      return c.json({ error: "invalid_request", message: "when, amount and prorationDate are the ones the preview gave." }, 400);
    }
    const answer = await changePlan({ store: store!, stripe: config.billing.change, now: config.billing.now }, member.orgId, target, { when, amount, prorationDate });
    if (answer.ok) return changeDone(c, member.orgId, answer.kept);
    if (answer.error === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (answer.error === "try_again") return c.json({ error: "try_again", message: "Stripe did not answer. Try again." }, 502);
    if (answer.error === "payment_failed") return c.json({ error: "payment_failed", message: "The card was refused. The plan is as it was." }, 402);
    return c.json({ error: answer.error, message: changeRefusal[answer.error] }, 409);
  });

  // Undoes a change that waits for the end of the paid month.
  app.post("/v1/orgs/:orgId/billing/change/undo", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || member.role !== "owner") return c.json({ error: "forbidden" }, 403);
    if (!config.billing?.change) return c.json({ error: "service_unavailable" }, 503);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const answer = await undoPlanChange({ store: store!, stripe: config.billing.change }, member.orgId);
    if (answer.ok) return changeDone(c, member.orgId, answer.kept);
    if (answer.error === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (answer.error === "try_again") return c.json({ error: "try_again", message: "Stripe did not answer. Try again." }, 502);
    return c.json({ error: answer.error, message: changeRefusal[answer.error] }, 409);
  });

  app.delete("/v1/orgs/:orgId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || member.role !== "owner") return c.json({ error: "forbidden" }, 403);
    await requireSecondStep(member, user.sub, c.req.header("x-papa-device"));
    const parsed = DeleteOrgInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    // Closed, not removed: the workspace and its files are kept for 30 days, and an Owner can open it again.
    // Its plan is set to end with the paid month in the same step, under the workspace's lock: a workspace that
    // is closed with a plan that goes on would be charged for nothing.
    const billing = config.billing;
    const planEnd = billing?.end ? { store: store!, end: billing.end, stripe: billing.stripe, change: billing.change } : null;
    let res;
    try {
      res = await store!.closeOrg(member.orgId, user.sub, parsed.data.confirmSlug, planEnd ? (state) => endPlanOnDelete(planEnd, member.orgId, state) : undefined);
    } catch (err) {
      if (!planEnd) throw err;
      console.error("stripe_plan_end_failed", "delete", err instanceof Error ? err.name : "unknown");
      // Not deleted. If the end was set at Stripe before the fault, it is taken back: the plan carries on as before.
      await undoPlanEndOnDelete(planEnd, member.orgId).catch(() => console.error("stripe_plan_end_failed", "undo"));
      return c.json({ error: "try_again", message: "That did not work, so the workspace is not deleted. Try again." }, 502);
    }
    if (!res.ok && res.reason === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (!res.ok && res.reason === "checkout_in_progress") {
      return c.json({ error: "checkout_in_progress", message: "A purchase for this workspace is being finished. Try again in a minute." }, 409);
    }
    if (!res.ok) return c.json({ error: "confirm_slug_mismatch", message: res.reason }, 400);
    return c.json({ ok: true, closedOrgId: member.orgId, removeAfter: res.removeAfter });
  });

  app.post("/v1/orgs/:orgId/restore", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const orgId = c.req.param("orgId");
    if (!store || !UUID_RE.test(orgId)) return c.json({ error: "forbidden" }, 403);
    // The store checks that this person is an Owner of this closed workspace. Any other case reads the same.
    // The plan carries on when its paid month is not over. `plan` says how it stands; not there with no plan to keep.
    const end = config.billing?.end;
    let plan: Awaited<ReturnType<typeof keepPlanOnRestore>>["plan"];
    const restored = await store.restoreOrg(
      orgId,
      user.sub,
      end
        ? async ({ billing }) => {
            const kept = await keepPlanOnRestore({ end }, orgId, billing);
            plan = kept.plan;
            return kept.billing;
          }
        : undefined,
    );
    if (!restored) return c.json({ error: "forbidden" }, 403);
    return c.json({ ok: true, restoredOrgId: orgId, ...(plan ? { plan } : {}) });
  });

  // Removes a closed workspace for good, before its 30 days end.
  app.delete("/v1/orgs/:orgId/closed", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const orgId = c.req.param("orgId");
    if (!store || !UUID_RE.test(orgId)) return c.json({ error: "forbidden" }, 403);
    if (!(await store.listClosedOrgs(user.sub)).some((org) => org.id === orgId)) return c.json({ error: "forbidden" }, 403);
    await requireSecondStep({ role: "owner" }, user.sub, c.req.header("x-papa-device"));
    const parsed = DeleteOrgInputSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    // End the plan and commit the Owner's decision before touching any files.
    const end = config.billing?.end;
    let res;
    try {
      res = await store.beginOrgRemoval(orgId, user.sub, parsed.data.confirmSlug, end ? ({ billing }) => endPlanOnRemoval({ end }, orgId, billing) : undefined);
    } catch (err) {
      if (!end) throw err;
      console.error("stripe_plan_end_failed", "removal", err instanceof Error ? err.name : "unknown");
      return c.json({ error: "try_again", message: "That did not work, so the workspace is not removed. Try again." }, 502);
    }
    if (!res.ok && res.reason === "forbidden") return c.json({ error: "forbidden" }, 403);
    if (!res.ok) return c.json({ error: "confirm_slug_mismatch", message: res.reason }, 400);
    const { exportStorage, enqueueSearchIndex } = config;
    try {
      const count = await finishOrgRemoval({
        store,
        deleteMediaKeys: exportStorage && ((keys) => exportStorage.deleteMediaKeys(keys)),
        purgeSearch: enqueueSearchIndex && ((id) => enqueueSearchIndex(id, { purgeOrg: true })),
        endPlan: end && ((id, billing) => endPlanOnRemoval({ end }, id, billing)),
      }, orgId);
      if (count !== null) return c.json({ ok: true, deletedOrgId: orgId, deletedMediaCount: count });
    } catch {
      // The daily removal retries from the retained records, including after a partial S3 delete.
      console.error("workspace_removal_pending");
    }
    return c.json({ ok: true, removalPending: true }, 202);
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
    const references = await store!.listVisualReferences(member.orgId, brandId, productId, selectedBrands(member));
    return c.json({ references });
  });

  app.post("/v1/orgs/:orgId/brands/:brandId/references", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const brandId = c.req.param("brandId");
    if (!UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = CreateVisualReferenceInputSchema.safeParse({ ...raw, brandId });
    if (!parsed.success) return c.json({ error: "invalid_request", issues: parsed.error.issues }, 400);
    const made = await createReference(production!, member.orgId, user.sub, parsed.data);
    if (!made.ok) return c.json(failure(made), made.status);
    c.header("Cache-Control", "no-store");
    return c.json({ reference: made.reference, uploadUrl: made.uploadUrl, expiresInSeconds: made.expiresInSeconds }, 201);
  });

  app.post("/v1/orgs/:orgId/brands/:brandId/references/:refId/verify", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member);
    if (denied) return denied;
    const brandId = c.req.param("brandId");
    const refId = c.req.param("refId");
    if (!UUID_RE.test(brandId)) return c.json({ error: "invalid_brand_id" }, 400);
    if (!UUID_RE.test(refId)) return c.json({ error: "invalid_reference_id" }, 400);
    const verified = await verifyReference(production!, member.orgId, user.sub, refId, brandId);
    if (!verified.ok) return c.json(failure(verified), verified.status);
    return c.json({ reference: verified.reference });
  });

  app.delete("/v1/orgs/:orgId/brands/:brandId/references/:refId", async (c) => {
    const user = await requireUser(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    const member = await requireOrgMember(c.req.param("orgId"), user.sub);
    if (!member || !canEditWorkspaceEntities(member.role)) return c.json({ error: "forbidden" }, 403);
    const denied = await checkBrandAccess(c, member, "read");
    if (denied) return denied;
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
    const hits = await store!.searchWorkspace(member.orgId, parsed.data, selectedBrands(member));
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
