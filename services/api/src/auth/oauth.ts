import { DecryptCommand, EncryptCommand, KMSClient } from "@aws-sdk/client-kms";
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

/*
 * The sign-in layer for AI apps (OAuth 2.1 authorisation server, in front of the sign-in service).
 *
 * The sign-in service does not say who it is when it returns to an app (RFC 9207 `iss`), and ChatGPT and Devin need
 * that before they connect by themselves. So an AI app talks to Papa.: Papa. checks the app and its return address,
 * shows the person the approval screen of the web app, sends them to the sign-in service, and returns to the app
 * with `iss`. The approval screen is a convenience and not the lock: an app nobody allowed gets a token that opens
 * nothing, because every connector call still needs the workspace's own record of the app (`agent_grants`). The password, the authenticator code
 * and the tokens stay with the sign-in service; Papa. keeps nothing. The two values Papa. hands out between steps
 * are sealed (encrypted and signed), short-lived, and of two kinds that cannot stand in for each other.
 */

type SealKind = "state" | "code";

/** Seals a small value so only Papa. can read it back, and only as the kind it was sealed as. */
export interface OAuthSealer {
  seal(kind: SealKind, value: Record<string, unknown>): Promise<string>;
  /** Null when the text was not sealed here, was changed, or is of the other kind. */
  open(kind: SealKind, sealed: string): Promise<Record<string, unknown> | null>;
}

export interface OAuthLayerConfig {
  /** Address of the sign-in service's own pages, with no slash at the end. */
  signInUrl: string;
  /**
   * Address of the approval screen in the web app. A person says there which workspace the AI app may work in,
   * signed in as an Owner or Admin, before the sign-in for the app itself.
   */
  approvalUrl: string;
  /** The apps on the list: the link of each app's own document, and the client it is in the user pool. */
  appClients: () => Promise<Record<string, string>>;
  sealer: OAuthSealer;
  fetch?: typeof fetch;
  now?: () => number;
}

const STATE_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 2 * 60_000;
const DOCUMENT_TTL_MS = 5 * 60_000;
const DOCUMENT_MAX_BYTES = 64 * 1024;
const MAX_STATE_LENGTH = 2048;
const MAX_REDIRECT_LENGTH = 1024;
const COOKIE_PREFIX = "__Host-papa_oauth_";
/** RFC 7636: 43 to 128 characters of the unreserved set. An S256 challenge is 43. */
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
/** The refusals of the sign-in service that an app may see. Any other becomes `server_error`. */
const PASSED_ERRORS = new Set(["access_denied", "invalid_request", "invalid_scope", "server_error", "temporarily_unavailable", "unauthorized_client"]);
const PASSED_TOKEN_ERRORS = new Set(["invalid_grant", "invalid_request", "invalid_client", "unauthorized_client", "invalid_scope"]);

const sha256 = (text: string) => createHash("sha256").update(text).digest("base64url");
const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The link an Owner connects, for a token of an app on this path; the client id itself for every other token. */
export async function appLinkOf(config: OAuthLayerConfig | undefined, clientId: string | undefined): Promise<string | undefined> {
  if (!config || !clientId) return clientId;
  for (const [link, poolClient] of Object.entries(await config.appClients())) if (poolClient === clientId) return link;
  return clientId;
}

/**
 * True when the app's document holds this return address. An address on the person's own computer may use any port
 * (RFC 8252, 7.3): such an app takes a free port each time. Nothing else about the address may differ.
 */
function holdsRedirect(registered: string[], asked: string): boolean {
  if (registered.includes(asked)) return true;
  let want: URL;
  try {
    want = new URL(asked);
  } catch {
    return false;
  }
  if (want.protocol !== "http:" || want.username || want.password || want.search || want.hash) return false;
  if (want.hostname !== "localhost" && want.hostname !== "127.0.0.1") return false;
  return registered.some((entry) => {
    let have: URL;
    try {
      have = new URL(entry);
    } catch {
      return false;
    }
    return have.protocol === "http:" && have.hostname === want.hostname && have.pathname === want.pathname && !have.search && !have.hash;
  });
}

/** What /oauth/authorize seals for the steps that follow. */
interface Started {
  id: string;
  link: string;
  redirectUri: string;
  state: string | undefined;
  challenge: string;
  verifier: string;
  scopes: string[];
  browser: string;
}

async function openRequest(config: OAuthLayerConfig, now: () => number, sealed: string): Promise<Started | null> {
  const made = await config.sealer.open("state", sealed);
  if (!made || typeof made.until !== "number" || made.until <= now()) return null;
  const { id, link, redirectUri, challenge, verifier, browser, scopes } = made;
  if (
    typeof id !== "string" || typeof link !== "string" || typeof redirectUri !== "string" || typeof challenge !== "string" ||
    typeof verifier !== "string" || typeof browser !== "string" || !Array.isArray(scopes) || scopes.some((s) => typeof s !== "string")
  ) {
    return null;
  }
  return { id, link, redirectUri, challenge, verifier, browser, scopes: scopes as string[], state: typeof made.state === "string" ? made.state : undefined };
}

/** The AI app a sealed request names, when the request is still good. For the route that records an approval. */
export async function appOfRequest(config: OAuthLayerConfig, sealed: string): Promise<string | null> {
  const started = await openRequest(config, config.now ?? Date.now, sealed);
  if (!started) return null;
  return Object.hasOwn(await config.appClients(), started.link) ? started.link : null;
}

export function mountOAuthLayer(app: Hono, config: OAuthLayerConfig): void {
  const doFetch = config.fetch ?? fetch;
  const now = config.now ?? Date.now;
  const documents = new Map<string, { redirectUris: string[]; until: number }>();

  /** The return addresses in the app's own document. The link is on the list before this is called. */
  async function redirectUrisOf(link: string): Promise<string[] | "unreadable" | "invalid"> {
    const kept = documents.get(link);
    if (kept && kept.until > now()) return kept.redirectUris;
    let doc: { client_id?: unknown; redirect_uris?: unknown };
    try {
      // No redirect is followed: the document must be at the link itself.
      const res = await doFetch(link, { redirect: "error", headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
      if (!res.ok) return "unreadable";
      // Refuse a large document before it is read, where the server says how large it is.
      if (Number(res.headers.get("content-length") ?? 0) > DOCUMENT_MAX_BYTES) return "invalid";
      const body = await res.text();
      if (body.length > DOCUMENT_MAX_BYTES) return "invalid";
      doc = JSON.parse(body) as typeof doc;
    } catch {
      return "unreadable";
    }
    // A document must name the link it was read from, or one app could speak for another.
    if (!doc || doc.client_id !== link || !Array.isArray(doc.redirect_uris)) return "invalid";
    const redirectUris = doc.redirect_uris.filter((u): u is string => typeof u === "string");
    documents.set(link, { redirectUris, until: now() + DOCUMENT_TTL_MS });
    return redirectUris;
  }

  const refuse = (c: Context, status: 400 | 503, message: string) => {
    c.header("Cache-Control", "no-store");
    return c.text(message, status);
  };
  /** Every answer to an app's return address carries `iss`, a refusal too (RFC 9207). */
  const toApp = (c: Context, redirectUri: string, params: Record<string, string | undefined>) => {
    const to = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) to.searchParams.set(key, value);
    to.searchParams.set("iss", new URL(c.req.url).origin);
    c.header("Cache-Control", "no-store");
    return c.redirect(to.toString(), 302);
  };

  const musePath = "/oauth/clients/muse.json";
  app.get(musePath, (c) => {
    c.header("Cache-Control", "public, max-age=3600");
    return c.json({
      client_id: new URL(musePath, c.req.url).href,
      client_name: "Meta Muse",
      client_uri: "https://agent.meta.ai/",
      redirect_uris: ["https://agent.meta.ai/api/hatch/oauth/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  app.get("/.well-known/oauth-authorization-server", (c) => {
    const origin = new URL(c.req.url).origin;
    return c.json({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      // Every app on the list is a public client: the code check (PKCE) is what proves it at the token step.
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["openid", "email", `${origin}/mcp/org`],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  app.get("/oauth/authorize", async (c) => {
    const origin = new URL(c.req.url).origin;
    const q = (name: string) => text(c.req.query(name));
    const link = q("client_id");
    const redirectUri = q("redirect_uri");
    // Until the app and its return address are known, a refusal stays on this page: it is never sent anywhere.
    const clients = await config.appClients();
    const poolClient = link && Object.hasOwn(clients, link) ? clients[link] : undefined;
    if (!link || !poolClient) return refuse(c, 400, "This app is not on the list of apps that can connect to Papa.");
    const redirectUris = await redirectUrisOf(link);
    if (redirectUris === "unreadable") return refuse(c, 503, "Papa. could not read this app's details. Try again in a moment.");
    // The length limit keeps the sealed state inside what KMS seals in one call.
    if (redirectUris === "invalid" || !redirectUri || redirectUri.length > MAX_REDIRECT_LENGTH || !holdsRedirect(redirectUris, redirectUri)) {
      return refuse(c, 400, "This app asked to return to an address that is not its own.");
    }

    const state = c.req.query("state");
    const fail = (error: string) => toApp(c, redirectUri, { error, state: state !== undefined && state.length <= MAX_STATE_LENGTH ? state : undefined });
    if (state !== undefined && state.length > MAX_STATE_LENGTH) return fail("invalid_request");
    if (q("response_type") !== "code") return fail("unsupported_response_type");
    const challenge = q("code_challenge");
    if (!challenge || !CHALLENGE_RE.test(challenge) || q("code_challenge_method") !== "S256") return fail("invalid_request");
    const connector = `${origin}/mcp`;
    const resource = q("resource");
    if (resource !== undefined && resource !== connector) return fail("invalid_target");
    // The app gets the scopes it asked for and no more. A token without the connector's scope opens nothing.
    const supported = ["openid", "email", `${connector}/org`];
    const scopes = (q("scope") ?? supported.join(" ")).split(" ").filter(Boolean);
    if (!scopes.includes(`${connector}/org`) || scopes.some((s) => !supported.includes(s))) return fail("invalid_scope");

    // Papa. is the client of the sign-in service here, with a code check of its own. The browser that starts
    // must be the browser that returns: it holds a cookie, the sealed state holds the cookie's hash.
    const verifier = randomBytes(32).toString("base64url");
    const browserKey = randomBytes(32).toString("base64url");
    const id = randomBytes(9).toString("base64url");
    const sealed = await config.sealer.seal("state", {
      id, link, redirectUri, state, challenge, verifier, scopes, browser: sha256(browserKey), until: now() + STATE_TTL_MS,
    });
    setCookie(c, `${COOKIE_PREFIX}${id}`, browserKey, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: STATE_TTL_MS / 1000 });
    c.header("Cache-Control", "no-store");
    return c.redirect(`${config.approvalUrl}?${new URLSearchParams({ request: sealed })}`, 302);
  });

  /** Opens a request that /oauth/authorize sealed, for the browser that started it. Null: the answer is a refusal. */
  async function startedIn(c: Context): Promise<{ started: Started; sealed: string; cookieName: string } | Response> {
    const sealed = text(c.req.query("request"));
    const started = sealed ? await openRequest(config, now, sealed) : null;
    if (!sealed || !started) return refuse(c, 400, "This request is too old or is not valid. Go back to your AI app and connect again.");
    const cookieName = `${COOKIE_PREFIX}${started.id}`;
    const browserKey = getCookie(c, cookieName);
    if (!browserKey || !same(sha256(browserKey), started.browser)) {
      return refuse(c, 400, "This request was started in another browser. Go back to your AI app and connect again.");
    }
    return { started, sealed, cookieName };
  }

  // What the approval screen shows: which app asks. Nothing else of the request leaves the seal.
  app.get("/oauth/request", async (c) => {
    c.header("Cache-Control", "no-store");
    const sealed = text(c.req.query("request"));
    const started = sealed ? await openRequest(config, now, sealed) : null;
    if (!started) return c.json({ error: "invalid_request" }, 400);
    return c.json({ clientLink: started.link });
  });

  // After the approval screen: on to the sign-in service, as this app's own client.
  app.get("/oauth/continue", async (c) => {
    const found = await startedIn(c);
    if (found instanceof Response) return found;
    const { started, sealed } = found;
    const origin = new URL(c.req.url).origin;
    const clients = await config.appClients();
    const poolClient = Object.hasOwn(clients, started.link) ? clients[started.link] : undefined;
    if (!poolClient) return refuse(c, 400, "This app is not on the list of apps that can connect to Papa.");
    c.header("Cache-Control", "no-store");
    return c.redirect(
      `${config.signInUrl}/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: poolClient,
        redirect_uri: `${origin}/oauth/callback`,
        // The token is asked for the connector every time: without this it would name no address at all.
        resource: `${origin}/mcp`,
        scope: started.scopes.join(" "),
        state: sealed,
        code_challenge: sha256(started.verifier),
        code_challenge_method: "S256",
      })}`,
      302,
    );
  });

  // "Not now" on the approval screen: the app hears a refusal and stops waiting.
  app.get("/oauth/deny", async (c) => {
    const found = await startedIn(c);
    if (found instanceof Response) return found;
    deleteCookie(c, found.cookieName, { path: "/", secure: true });
    return toApp(c, found.started.redirectUri, { error: "access_denied", state: found.started.state });
  });

  app.get("/oauth/callback", async (c) => {
    const sealedState = text(c.req.query("state"));
    const started = sealedState ? await openRequest(config, now, sealedState) : null;
    if (!started) return refuse(c, 400, "This sign-in is too old or is not valid. Go back to your AI app and connect again.");
    const { redirectUri, link, state } = started;
    const cookieName = `${COOKIE_PREFIX}${started.id}`;
    const browserKey = getCookie(c, cookieName);
    if (!browserKey || !same(sha256(browserKey), started.browser)) {
      return refuse(c, 400, "This sign-in was started in another browser. Go back to your AI app and connect again.");
    }
    deleteCookie(c, cookieName, { path: "/", secure: true });
    const error = text(c.req.query("error"));
    // The detail the sign-in service gives stays here: the app gets the name of the refusal only.
    if (error) return toApp(c, redirectUri, { error: PASSED_ERRORS.has(error) ? error : "server_error", state });
    const poolCode = text(c.req.query("code"));
    // The app is known by now, so it hears of a sign-in that did not finish: it must not wait for nothing.
    if (!poolCode) return toApp(c, redirectUri, { error: "server_error", state });
    const code = await config.sealer.seal("code", {
      link, redirectUri, challenge: started.challenge, verifier: started.verifier, poolCode, until: now() + CODE_TTL_MS,
    });
    return toApp(c, redirectUri, { code, state });
  });

  app.post("/oauth/token", async (c) => {
    const origin = new URL(c.req.url).origin;
    c.header("Cache-Control", "no-store");
    const refused = (error: string, status: 400 | 502 = 400) => c.json({ error }, status);
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) return refused("invalid_request");
    const form = new URLSearchParams(await c.req.text());
    const f = (name: string) => text(form.get(name) ?? undefined);

    const grantType = f("grant_type");
    if (grantType !== "authorization_code" && grantType !== "refresh_token") return refused("unsupported_grant_type");
    const link = f("client_id");
    const clients = await config.appClients();
    const poolClient = link && Object.hasOwn(clients, link) ? clients[link] : undefined;
    if (!link || !poolClient) return refused("invalid_client");
    const resource = f("resource");
    if (resource !== undefined && resource !== `${origin}/mcp`) return refused("invalid_target");

    let ask: Record<string, string>;
    if (grantType === "authorization_code") {
      const sealedCode = f("code");
      const made = sealedCode ? await config.sealer.open("code", sealedCode) : null;
      const verifier = f("code_verifier");
      if (
        !made || typeof made.until !== "number" || made.until <= now() ||
        made.link !== link || made.redirectUri !== f("redirect_uri") ||
        !verifier || !VERIFIER_RE.test(verifier) || typeof made.challenge !== "string" || !same(sha256(verifier), made.challenge) ||
        typeof made.poolCode !== "string" || typeof made.verifier !== "string"
      ) {
        return refused("invalid_grant");
      }
      // The sign-in service accepts its code once, so a sealed code works once too.
      ask = { grant_type: "authorization_code", client_id: poolClient, code: made.poolCode, redirect_uri: `${origin}/oauth/callback`, code_verifier: made.verifier };
    } else {
      const refreshToken = f("refresh_token");
      if (!refreshToken) return refused("invalid_request");
      // The sign-in service refuses a refresh token that was not issued to this app's client.
      ask = { grant_type: "refresh_token", client_id: poolClient, refresh_token: refreshToken };
    }

    let res: Response;
    let body: Record<string, unknown>;
    try {
      res = await doFetch(`${config.signInUrl}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(ask).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      return refused("server_error", 502);
    }
    if (res.status >= 500) return refused("server_error", 502);
    if (!res.ok) {
      const error = text(body.error);
      return refused(error && PASSED_TOKEN_ERRORS.has(error) ? error : "invalid_grant");
    }
    if (typeof body.access_token !== "string") return refused("server_error", 502);
    // The app gets what it needs to call the connector. The ID token (the person's email) stays out.
    return c.json({
      access_token: body.access_token,
      ...(typeof body.refresh_token === "string" ? { refresh_token: body.refresh_token } : {}),
      token_type: "Bearer",
      ...(typeof body.expires_in === "number" ? { expires_in: body.expires_in } : {}),
    });
  });
}

/** Seals with the stage's KMS key. The kind is part of the encryption context, so a state never opens as a code. */
export function createKmsOAuthSealer(params: { keyArn: string; region: string }): OAuthSealer {
  const kms = new KMSClient({ region: params.region });
  const context = (kind: SealKind) => ({ service: "papa-oauth", kind });
  return {
    async seal(kind, value) {
      const res = await kms.send(
        new EncryptCommand({ KeyId: params.keyArn, Plaintext: Buffer.from(JSON.stringify(value)), EncryptionContext: context(kind) }),
      );
      if (!res.CiphertextBlob) throw new Error("AWS KMS did not seal the value.");
      return Buffer.from(res.CiphertextBlob).toString("base64url");
    },
    async open(kind, sealed) {
      if (!/^[A-Za-z0-9_-]{1,8192}$/.test(sealed)) return null;
      try {
        const res = await kms.send(
          new DecryptCommand({ KeyId: params.keyArn, CiphertextBlob: Buffer.from(sealed, "base64url"), EncryptionContext: context(kind) }),
        );
        return res.Plaintext ? (JSON.parse(Buffer.from(res.Plaintext).toString("utf8")) as Record<string, unknown>) : null;
      } catch (err) {
        // A text that is not ours is an everyday refusal. Any other fault is KMS's and must be seen.
        const name = (err as { name?: string }).name;
        if (name === "InvalidCiphertextException" || name === "IncorrectKeyException" || err instanceof SyntaxError) return null;
        throw err;
      }
    },
  };
}

/** For tests and local runs: the same promises as the KMS sealer, with a key that lives in memory. */
export function createTestOAuthSealer(): OAuthSealer {
  const key = randomBytes(32);
  return {
    async seal(kind, value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(kind));
      const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
    },
    async open(kind, sealed) {
      try {
        const raw = Buffer.from(sealed, "base64url");
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
        decipher.setAAD(Buffer.from(kind));
        decipher.setAuthTag(raw.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as Record<string, unknown>;
      } catch {
        return null;
      }
    },
  };
}
