import { createHash } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import type { MfaMailer } from "../providers/mail.js";
import { mayResetMemberMfa } from "../store/repository.js";
import { createHttpApp, requireRecoveryCodes, USER_SUB_RE, type HttpConfig } from "./http.js";
import { hashOwnerResetCode, hashRecoveryCode, newInboxCode, readUndoToken, RecoveryCodesRequiredError, type MfaRecovery } from "./mfa.js";

interface RecoveryConfig extends HttpConfig {
  mfaRecovery?: MfaRecovery;
  sendMfaMail?: MfaMailer;
}

export function createMfaRecoveryApp(config: RecoveryConfig) {
  const http = createHttpApp(config);
  mountRecoveryRoutes(http, config);
  return http.app;
}

class AppAlreadyOff extends Error {}

export function mountRecoveryRoutes(http: ReturnType<typeof createHttpApp>, config: RecoveryConfig) {
  const { app, requireUser, requireOrgMember } = http;
  const { store } = config;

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
      if (!newPasswordAsked) {
        // Sign-out alone cannot invalidate the password. Keep MFA on and release the link for retry.
        throw new HTTPException(502, { res: c.json({ error: "password_reset_refused" }, 502) });
      }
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
    await store.finishMfaRecovery(userSub).catch((err: unknown) => console.error("mfa_recovery_finish_failed", err instanceof Error ? err.name : "unknown"));
    return c.json({ ok: true });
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
        const to = await mfaRecovery.findEmail(user.sub, { verifiedOnly: true });
        if (!to) return c.json({ error: "email_unverified" }, 403);
        const code = newInboxCode();
        if (!(await store.issueMfaInboxCode(user.sub, hash(code)))) return c.json({ error: "rate_limited" }, 429);
        if (!(await sendMfaMail({ kind: "owner_reset_code", to, code, targetEmail: target.email }))) {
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
}
