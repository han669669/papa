import { CognitoJwtVerifier } from "aws-jwt-verify";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { canEditWorkspaceEntities } from "@papa/domain";
import { httpWakeSource, withWakeSource } from "../db/wake-log.js";
import { AccountDeletedError, type PapaStore } from "../store/repository.js";
import { DISPUTE_MESSAGE, VIEW_ONLY_MESSAGE, hasNoPlanYet, hasOpenDispute, planHasEnded, NO_PLAN_MESSAGE } from "../billing/lock.js";
import { EmailCodeRequiredError, RecoveryCodesRequiredError, type MfaChecker } from "./mfa.js";

export const USER_SUB_RE = /^[\w.:-]{1,128}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `audience` is set when the client asked for a token for one address (OAuth resource binding). */
export type VerifiedToken = { sub: string; email?: string; scope?: string; clientId?: string; audience?: string };

/** The scope the web app's token carries. A self-registered AI app carries `<connector address>/org` instead. */
export const WORKSPACE_SCOPE = "papa/org";
const hasOrgScope = (scope: string) => scope.split(" ").some((s) => s === WORKSPACE_SCOPE || /^https:\/\/[^\s]+\/mcp\/org$/.test(s));

export type TokenVerifier = (token: string) => Promise<VerifiedToken | null>;

export interface HttpConfig {
  cognitoUserPoolId?: string;
  webClientId?: string;
  verifyToken?: TokenVerifier;
  store?: PapaStore;
  hasMfa?: MfaChecker;
  billingLock?: boolean;
}

function buildVerifier(config: HttpConfig): TokenVerifier {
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

export function extractBearerToken(headerValue: string | undefined): string | null {
  const match = /^bearer\s+(\S+)$/i.exec((headerValue ?? "").trim());
  return match ? match[1]! : null;
}

/**
 * For a person whose authenticator app is on: throws when no recovery code is left. A fault of the checker also
 * throws. Called for the sensitive acts and for every call of an AI app, not for the everyday workspace.
 * False when the app turns out to be off: the person is then one with no app.
 */
export async function requireRecoveryCodes(config: HttpConfig, userSub: string): Promise<boolean> {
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

/** Both HTTP Lambdas enforce the same web client, workspace membership and plan rules. */
export function createHttpApp(config: HttpConfig) {
  const app = new Hono();
  const verifyToken = buildVerifier(config);
  const store = config.store;

  // Use CloudFront's HSTS, framing and content type values on both HTTP Lambdas.
  app.use("*", async (c, next) => {
    await withWakeSource(httpWakeSource(c.req.path), next);
    c.header("Strict-Transport-Security", "max-age=31536000");
    c.header("X-Frame-Options", "SAMEORIGIN");
    c.header("X-Content-Type-Options", "nosniff");
  });

  app.onError((err, c) => {
    if (err instanceof AccountDeletedError) return c.json({ error: "unauthorized" }, 401);
    if (err instanceof EmailCodeRequiredError) return c.json({ error: "email_code_required", message: err.message }, 403);
    if (err instanceof RecoveryCodesRequiredError) return c.json({ error: "recovery_codes_required", message: err.message }, 403);
    if (err instanceof HTTPException) return err.getResponse();
    console.error("unhandled_api_error", err instanceof Error ? err.name : "unknown");
    return c.text("Internal Server Error", 500);
  });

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
   * "none": never had a plan. "ended": paid before and has no plan now. "disputed": a payment is in dispute.
   * The last two are read-only, and a dispute is named first. Null: open, or the lock is off.
   */
  async function planGap(orgId: string): Promise<"none" | "ended" | "disputed" | null> {
    if (!config.billingLock || !store) return null;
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
    if (c.req.method === "GET" || c.req.method === "OPTIONS" || !config.billingLock) return next();
    const orgId = c.req.param("orgId");
    const rest = c.req.path.split("/").slice(4);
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
    // Taking something away (a delete, a review link switched off, or an AI app's grant switched off), and a
    // download: an export, which changes nothing of the work.
    const download = c.req.method === "POST" && first === "exports" && rest.length === 1;
    const linkOff = c.req.method === "POST" && first === "shares" && rest.length === 3 && rest[2] === "revoke";
    const grantOff = c.req.method === "POST" && first === "agent-grants" && rest.length === 3 && rest[2] === "revoke";
    if (c.req.method === "DELETE" || download || linkOff || grantOff) return next();
    return gap === "disputed" ? c.json({ error: "payment_disputed", message: DISPUTE_MESSAGE }, 402) : c.json({ error: "plan_ended", message: NO_PLAN_MESSAGE }, 402);
  });

  return { app, verifyToken, requireUser, workspaceMember, requireOrgMember, planGap };
}
