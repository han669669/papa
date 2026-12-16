import { createHash, randomBytes } from "node:crypto";
import { aiAppName } from "@papa/domain";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore } from "../store/repository.js";
import { createTestOAuthSealer, type OAuthLayerConfig } from "./oauth.js";

/*
 * The sign-in layer stands between an AI app and the sign-in service. The ways it could fail, each with a test below:
 *  1. It names another issuer than the one it answers as, or leaves `iss` off an answer (mix-up attack).
 *  2. It sends a person to the sign-in page for an app that is not on the list.
 *  3. It sends a code to an address the app's own document does not hold (open redirect, code theft).
 *  4. It trusts a document that names another app than the link it was read from.
 *  5. It accepts a request with no S256 code check, or a token request with the wrong code verifier.
 *  6. It gives a token for another address than the connector.
 *  7. It accepts a forged, changed, expired or wrong-kind sealed value (the state of step 1 used as a code).
 *  8. It finishes a sign-in in a browser that did not start it.
 *  9. It lets a code be used with another app, or another return address, than the one it was made for.
 * 10. It hands out more than the app needs (the ID token), or lets a token answer be cached.
 * 11. It lets an app refresh with a client it does not own, or reach the sign-in service as an unknown app.
 * 12. A token of an app on this path does not carry the link an Owner connected, so the Owner's choice is lost.
 * The approval screen (a person allows the app in the web app, between the app's request and the sign-in):
 * 13. It sends a person to sign in before the approval screen, or the screen gets more of the request than the app's link.
 * 14. It goes on, or refuses, for a browser that did not start the request (a link sent to a victim).
 * 15. "Not now" leaves the app waiting, or answers it without `iss`.
 * 16. Someone who cannot connect an AI app allows one: a Member, a signed-out person, the AI app's own token.
 * 17. The body of the approval names the app, so a person allows another app than the one that asked.
 * 18. A second choice of access leaves the first one active beside it, or the app is allowed in a second
 *     workspace of the person and is then refused in both.
 */

const API = "https://api.example.test";
const SIGN_IN = "https://sign-in.example.test";
const WEB = "https://app.example.test";
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const CODEX = "https://chatgpt.com/oauth/codex/client.json";
const GROK_BOT = "https://cursor.com/oauth/mcp-client.json";
const MUSE = `${API}/oauth/clients/muse.json`;
const MUSE_REDIRECT = "https://agent.meta.ai/api/hatch/oauth/callback";
const CLAUDE_CODE = "https://claude.ai/oauth/claude-code-client-metadata";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const DOCS: Record<string, unknown> = {
  [CHATGPT]: { client_id: CHATGPT, redirect_uris: [CHATGPT_REDIRECT], token_endpoint_auth_method: "private_key_jwt" },
  [CODEX]: {
    client_id: CODEX,
    client_name: "Codex",
    redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
    token_endpoint_auth_method: "none",
  },
  [GROK_BOT]: {
    client_id: GROK_BOT,
    client_name: "Cursor",
    redirect_uris: [
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "https://www.cursor.com/bot/mcp/oauth/callback",
      "https://grok.com/connectors-oauth-exchange-code/",
      "http://localhost:8787/callback",
      "http://127.0.0.1:8787/callback",
    ],
    token_endpoint_auth_method: "none",
  },
  [CLAUDE_CODE]: { client_id: CLAUDE_CODE, redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"] },
  "https://liar.example.test/client.json": { client_id: CHATGPT, redirect_uris: ["https://liar.example.test/cb"] },
};
const APP_CLIENTS = {
  [CHATGPT]: "pool-client-chatgpt",
  [CODEX]: "pool-client-codex",
  [GROK_BOT]: "pool-client-grok-bot",
  [MUSE]: "pool-client-muse",
  [CLAUDE_CODE]: "pool-client-claude-code",
  "https://liar.example.test/client.json": "pool-client-liar",
};

const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");

function setup(over: Partial<OAuthLayerConfig> = {}) {
  let clock = 1_800_000_000_000;
  const tokenCalls: URLSearchParams[] = [];
  const documentReads: string[] = [];
  let tokenAnswer: { status: number; body: unknown } = {
    status: 200,
    body: { access_token: "access-1", id_token: "id-1", refresh_token: "refresh-1", token_type: "Bearer", expires_in: 3600 },
  };
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${SIGN_IN}/oauth2/token`) {
      tokenCalls.push(new URLSearchParams(String(init?.body)));
      return new Response(JSON.stringify(tokenAnswer.body), { status: tokenAnswer.status, headers: { "content-type": "application/json" } });
    }
    documentReads.push(url);
    if (url === MUSE) return app.request(url);
    if (!(url in DOCS)) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(DOCS[url]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const oauth: OAuthLayerConfig = {
    signInUrl: SIGN_IN,
    approvalUrl: `${WEB}/connect`,
    appClients: async () => APP_CLIENTS,
    sealer: createTestOAuthSealer(),
    fetch: fetchStub,
    now: () => clock,
    ...over,
  };
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const app = createApp({
    stage: "test",
    region: "ap-southeast-2",
    store,
    oauth,
    webClientId: "pool-client-web",
    verifyToken: async (token) =>
      token === "layer-token" || token === "direct-token"
        ? {
            sub: "user-owner",
            scope: `${API}/mcp/org`,
            clientId: token === "layer-token" ? "pool-client-chatgpt" : CLAUDE_CODE,
            audience: `${API}/mcp`,
          }
        : token === "web-token"
          ? { sub: "user-owner", scope: "papa/org", clientId: "pool-client-web" }
          : token === "member-token"
            ? { sub: "user-member", scope: "papa/org", clientId: "pool-client-web" }
            : token === "admin-token"
              ? { sub: "user-admin", scope: "papa/org", clientId: "pool-client-web" }
              : null,
  });
  const verifier = randomBytes(32).toString("base64url");
  /** What the AI app sends first. A good request goes to the approval screen. */
  const start = (params: Record<string, string | undefined> = {}) => {
    const query = new URLSearchParams();
    const all: Record<string, string | undefined> = {
      response_type: "code", client_id: CHATGPT, redirect_uri: CHATGPT_REDIRECT, state: "app-state",
      code_challenge: s256(verifier), code_challenge_method: "S256", resource: `${API}/mcp`, scope: `openid email ${API}/mcp/org`,
      ...params,
    };
    for (const [k, v] of Object.entries(all)) if (v !== undefined) query.set(k, v);
    return app.request(`${API}/oauth/authorize?${query}`);
  };
  /** The same, and on past the approval screen in the same browser: the answer that sends the person to sign in. */
  const ask = async (params: Record<string, string | undefined> = {}) => {
    const first = await start(params);
    const to = first.headers.get("location") ?? "";
    if (first.status !== 302 || !to.startsWith(`${WEB}/connect?`)) return first;
    const cookie = first.headers.get("set-cookie")!;
    const next = await app.request(`${API}/oauth/continue?${new URL(to).searchParams}`, { headers: { cookie: cookie.split(";")[0]! } });
    const headers = new Headers(next.headers);
    headers.set("set-cookie", cookie);
    return new Response(null, { status: next.status, headers });
  };
  /** Starts a sign-in and comes back from the sign-in service, as one browser does. */
  const signIn = async (params: Record<string, string | undefined> = {}, back: Record<string, string> = { code: "pool-code-1" }) => {
    const start = await ask(params);
    expect(start.status).toBe(302);
    const toSignIn = new URL(start.headers.get("location")!);
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const done = await app.request(`${API}/oauth/callback?${new URLSearchParams({ state: toSignIn.searchParams.get("state")!, ...back })}`, { headers: { cookie } });
    return { toSignIn, cookie, done, toApp: done.status === 302 ? new URL(done.headers.get("location")!) : undefined };
  };
  const token = (body: Record<string, string>) =>
    app.request(`${API}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString(),
    });
  return {
    app, store, start, ask, signIn, token, verifier, tokenCalls, documentReads,
    tick: (ms: number) => { clock += ms; },
    answerToken: (status: number, body: unknown) => { tokenAnswer = { status, body }; },
  };
}

describe("the sign-in layer for AI apps", () => {
  it("names itself as the sign-in service of the connector, with the fields ChatGPT and Devin look for (1)", async () => {
    const { app } = setup();
    const resource = (await (await app.request(`${API}/.well-known/oauth-protected-resource`)).json()) as { authorization_servers: string[]; resource: string };
    expect(resource.authorization_servers).toEqual([API]);
    expect(resource.resource).toBe(`${API}/mcp`);
    const meta = (await (await app.request(`${API}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      issuer: API,
      authorization_endpoint: `${API}/oauth/authorize`,
      token_endpoint: `${API}/oauth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    // Open registration stays off.
    expect(meta.registration_endpoint).toBeUndefined();
  });

  it("serves the fixed Meta Muse document at each API origin", async () => {
    const { app } = setup();
    for (const origin of ["https://api.heypapa.pro", "https://example.execute-api.ap-southeast-2.amazonaws.com"]) {
      const link = `${origin}/oauth/clients/muse.json`;
      const res = await app.request(link);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(await res.json()).toEqual({
        client_id: link,
        client_name: "Meta Muse",
        client_uri: "https://agent.meta.ai/",
        redirect_uris: [MUSE_REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
      expect(aiAppName(link)).toBe("Meta Muse");
      expect(aiAppName(link, origin)).toBe("Meta Muse");
      expect(aiAppName(`${link}?other=1`, origin)).toBe(new URL(origin).hostname);
      for (const host of ["other.execute-api.ap-southeast-2.amazonaws.com", "other.heypapa.pro"]) {
        expect(aiAppName(`https://${host}/oauth/clients/muse.json`, origin)).toBe(host);
      }
    }
    expect(aiAppName("https://otherheypapa.pro/oauth/clients/muse.json")).toBe("otherheypapa.pro");
    expect(aiAppName("https://api.heypapa.pro/oauth/clients/other.json")).toBe("api.heypapa.pro");
  });

  it("uses the API's Meta Muse document for sign-in and the code exchange", async () => {
    const t = setup();
    const params = { client_id: MUSE, redirect_uri: MUSE_REDIRECT };
    const { toSignIn, toApp } = await t.signIn(params);
    expect(t.documentReads).toEqual([MUSE]);
    expect(toSignIn.searchParams.get("client_id")).toBe("pool-client-muse");
    expect(toApp!.origin + toApp!.pathname).toBe(MUSE_REDIRECT);
    expect(toApp!.searchParams.get("iss")).toBe(API);
    expect(toApp!.searchParams.get("state")).toBe("app-state");
    const res = await t.token({
      ...params,
      grant_type: "authorization_code",
      code: toApp!.searchParams.get("code")!,
      code_verifier: t.verifier,
      resource: `${API}/mcp`,
    });
    expect(res.status).toBe(200);
    expect(t.tokenCalls[0]!.get("client_id")).toBe("pool-client-muse");
  });

  it("requires the exact Meta Muse callback", async () => {
    const { start } = setup();
    for (const redirect of [`${MUSE_REDIRECT}/`, `${MUSE_REDIRECT}?other=1`, CHATGPT_REDIRECT, "http://localhost/callback"]) {
      const res = await start({ client_id: MUSE, redirect_uri: redirect });
      expect(res.status).toBe(400);
      expect(res.headers.has("location")).toBe(false);
    }
  });

  it("without the layer, the connector still names the sign-in service itself", async () => {
    const app = createApp({ stage: "test", region: "ap-southeast-2", cognitoIssuer: "https://issuer.example.test/pool" });
    const resource = (await (await app.request(`${API}/.well-known/oauth-protected-resource`)).json()) as { authorization_servers: string[] };
    expect(resource.authorization_servers).toEqual(["https://issuer.example.test/pool"]);
    expect((await app.request(`${API}/.well-known/oauth-authorization-server`)).status).toBe(404);
    expect((await app.request(`${API}/oauth/authorize?client_id=${encodeURIComponent(CHATGPT)}`)).status).toBe(404);
  });

  it("sends a listed app to the sign-in page as its own pool client, with a code check of its own (2, 5, 6)", async () => {
    const { ask, verifier } = setup();
    const res = await ask();
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    expect(`${to.origin}${to.pathname}`).toBe(`${SIGN_IN}/oauth2/authorize`);
    expect(to.searchParams.get("client_id")).toBe("pool-client-chatgpt");
    expect(to.searchParams.get("redirect_uri")).toBe(`${API}/oauth/callback`);
    expect(to.searchParams.get("resource")).toBe(`${API}/mcp`);
    expect(to.searchParams.get("scope")).toBe(`openid email ${API}/mcp/org`);
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
    // The app's own challenge never leaves Papa.: only Papa. can check the app's verifier.
    expect(to.searchParams.get("code_challenge")).not.toBe(s256(verifier));
    expect(to.searchParams.get("state")).not.toContain("app-state");
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-papa_oauth_[A-Za-z0-9_-]+=/);
    for (const flag of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"]) expect(cookie).toContain(flag);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses an app that is not on the list and never reads its document (2, 11)", async () => {
    const { ask, documentReads } = setup();
    const res = await ask({ client_id: "https://evil.example.test/client.json", redirect_uri: "https://evil.example.test/cb" });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(documentReads).toEqual([]);
    expect((await ask({ client_id: undefined })).status).toBe(400);
    // The pool's own client id is not a way in either.
    expect((await ask({ client_id: "pool-client-chatgpt" })).status).toBe(400);
  });

  it("refuses a return address the app's own document does not hold, with no redirect (3)", async () => {
    const { ask } = setup();
    for (const redirect of [
      "https://evil.example.test/cb",
      `${CHATGPT_REDIRECT}/extra`,
      `${CHATGPT_REDIRECT}?x=1`,
      "https://chatgpt.com.evil.example.test/connector_platform_oauth_redirect",
      "http://localhost/callback",
      undefined,
    ]) {
      const res = await ask({ redirect_uri: redirect });
      expect(res.status, String(redirect)).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("lets an app on this computer use any port, and nothing else about the address may differ (3)", async () => {
    const { ask } = setup();
    expect((await ask({ client_id: CLAUDE_CODE, redirect_uri: "http://localhost:53124/callback" })).status).toBe(302);
    expect((await ask({ client_id: CLAUDE_CODE, redirect_uri: "http://127.0.0.1:8123/callback" })).status).toBe(302);
    for (const redirect of [
      "http://localhost:53124/other",
      "https://localhost:53124/callback",
      "http://localhost.evil.example.test:53124/callback",
      "http://localhost:53124/callback?next=https://evil.example.test",
      "http://user@localhost:53124/callback",
      "http://[::1]:53124/callback",
    ]) {
      expect((await ask({ client_id: CLAUDE_CODE, redirect_uri: redirect })).status, redirect).toBe(400);
    }
  });

  it("refuses a document that names another app than its own link (4)", async () => {
    const { ask } = setup();
    const res = await ask({ client_id: "https://liar.example.test/client.json", redirect_uri: "https://liar.example.test/cb" });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("answers a bad request of a known app at the app's own address, with the state and the issuer (1, 5, 6)", async () => {
    const { ask } = setup();
    const cases: Array<[Record<string, string | undefined>, string]> = [
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ resource: "https://other.example.test/mcp" }, "invalid_target"],
      [{ scope: "openid aws.cognito.signin.user.admin" }, "invalid_scope"],
      [{ scope: "papa/org" }, "invalid_scope"],
      // A token without the connector's scope would open nothing, so the app hears of it now.
      [{ scope: "openid" }, "invalid_scope"],
      [{ state: "s".repeat(2049) }, "invalid_request"],
    ];
    for (const [params, error] of cases) {
      const res = await ask(params);
      expect(res.status, error).toBe(302);
      const to = new URL(res.headers.get("location")!);
      expect(`${to.origin}${to.pathname}`).toBe(CHATGPT_REDIRECT);
      expect(to.searchParams.get("error")).toBe(error);
      expect(to.searchParams.get("iss")).toBe(API);
      if (!("state" in params)) expect(to.searchParams.get("state")).toBe("app-state");
      expect(to.searchParams.get("code")).toBeNull();
    }
  });

  it("returns to the app with a code, the app's state and the issuer after sign-in (1)", async () => {
    const { signIn } = setup();
    const { toApp, done } = await signIn();
    expect(`${toApp!.origin}${toApp!.pathname}`).toBe(CHATGPT_REDIRECT);
    expect(toApp!.searchParams.get("state")).toBe("app-state");
    expect(toApp!.searchParams.get("iss")).toBe(API);
    const code = toApp!.searchParams.get("code")!;
    // The code of the sign-in service is sealed inside: the app never holds it.
    expect(code).not.toContain("pool-code-1");
    expect([...toApp!.searchParams.keys()].sort()).toEqual(["code", "iss", "state"]);
    expect(done.headers.get("set-cookie")).toMatch(/^__Host-papa_oauth_[A-Za-z0-9_-]+=;.*Max-Age=0/);
    expect(done.headers.get("cache-control")).toBe("no-store");
  });

  it("tells the app when the sign-in service returns with neither a code nor a refusal", async () => {
    const { toApp } = await setup().signIn({}, {});
    expect(toApp!.searchParams.get("error")).toBe("server_error");
    expect(toApp!.searchParams.get("state")).toBe("app-state");
    expect(toApp!.searchParams.get("iss")).toBe(API);
  });

  it("asks the sign-in service for the scopes the app asked for, and for all of them when it names none", async () => {
    const { ask } = setup();
    const sent = async (scope: string | undefined) => new URL((await ask({ scope })).headers.get("location")!).searchParams.get("scope");
    expect(await sent(`${API}/mcp/org`)).toBe(`${API}/mcp/org`);
    expect(await sent(undefined)).toBe(`openid email ${API}/mcp/org`);
  });

  it("refuses a return address too long to seal, and an oversized app document", async () => {
    const { ask } = setup();
    expect((await ask({ client_id: CLAUDE_CODE, redirect_uri: `http://localhost:1/callback${"a".repeat(1100)}` })).status).toBe(400);
    const big = setup({ fetch: (async () => new Response("{}", { status: 200, headers: { "content-length": "70000" } })) as typeof fetch });
    expect((await big.ask()).status).toBe(400);
  });

  it("keeps the port an app on this computer asked for", async () => {
    const { signIn } = setup();
    const { toApp } = await signIn({ client_id: CLAUDE_CODE, redirect_uri: "http://localhost:53124/callback" });
    expect(toApp!.origin).toBe("http://localhost:53124");
    expect(toApp!.searchParams.get("iss")).toBe(API);
  });

  it.each([
    [CODEX, "Codex", "pool-client-codex", "http://127.0.0.1:57253/callback"],
    [GROK_BOT, "Grok Bot / Cursor", "pool-client-grok-bot", "https://www.cursor.com/bot/mcp/oauth/callback"],
    [GROK_BOT, "Grok Bot / Cursor", "pool-client-grok-bot", "https://grok.com/connectors-oauth-exchange-code/"],
  ])("returns the code for %s to its requested callback (case %#)", async (link, name, poolClient, redirect) => {
    const { signIn } = setup();
    const { toSignIn, toApp } = await signIn({ client_id: link, redirect_uri: redirect });
    expect(aiAppName(link)).toBe(name);
    expect(toSignIn.searchParams.get("client_id")).toBe(poolClient);
    expect(toApp!.origin + toApp!.pathname).toBe(redirect);
    expect(toApp!.searchParams.get("code")).toBeTruthy();
    expect(toApp!.searchParams.get("iss")).toBe(API);
  });

  it("passes a refusal of the sign-in service on to the app, with the issuer and no code (1)", async () => {
    const { signIn } = setup();
    const { toApp } = await signIn({}, { error: "access_denied", error_description: "secret detail from the pool" });
    expect(toApp!.searchParams.get("error")).toBe("access_denied");
    expect(toApp!.searchParams.get("state")).toBe("app-state");
    expect(toApp!.searchParams.get("iss")).toBe(API);
    expect(toApp!.searchParams.get("code")).toBeNull();
    expect(toApp!.toString()).not.toContain("secret detail");
    // An error name Papa. does not know becomes a plain one.
    const odd = await setup().signIn({}, { error: "<script>alert(1)</script>" });
    expect(odd.toApp!.searchParams.get("error")).toBe("server_error");
  });

  it("refuses to finish a sign-in in a browser that did not start it, or with a changed or old state (7, 8)", async () => {
    const t = setup();
    const start = await t.ask();
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const cookie = start.headers.get("set-cookie")!.split(";")[0]!;
    const back = (s: string, c?: string) => t.app.request(`${API}/oauth/callback?${new URLSearchParams({ state: s, code: "pool-code-1" })}`, c ? { headers: { cookie: c } } : {});
    for (const res of [
      await back(state),
      await back(state, `${cookie.split("=")[0]}=wrong`),
      await back(`${state.slice(0, -4)}AAAA`, cookie),
      await back("not-a-state", cookie),
      await t.app.request(`${API}/oauth/callback?code=pool-code-1`, { headers: { cookie } }),
    ]) {
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
    // Another browser that started its own sign-in cannot finish this one.
    const other = await t.ask();
    expect((await back(state, other.headers.get("set-cookie")!.split(";")[0]!)).status).toBe(400);
    t.tick(10 * 60_000 + 1);
    expect((await back(state, cookie)).status).toBe(400);
  });

  it("gives the tokens only for the right code verifier, app and return address (5, 9, 10)", async () => {
    const t = setup();
    const { toApp, toSignIn } = await t.signIn();
    const code = toApp!.searchParams.get("code")!;
    const good = { grant_type: "authorization_code", code, client_id: CHATGPT, redirect_uri: CHATGPT_REDIRECT, code_verifier: t.verifier, resource: `${API}/mcp` };
    for (const [bad, error] of [
      [{ code_verifier: randomBytes(32).toString("base64url") }, "invalid_grant"],
      [{ code_verifier: "" }, "invalid_grant"],
      [{ client_id: CLAUDE_CODE }, "invalid_grant"],
      [{ client_id: "https://evil.example.test/client.json" }, "invalid_client"],
      [{ client_id: "pool-client-chatgpt" }, "invalid_client"],
      [{ redirect_uri: "https://evil.example.test/cb" }, "invalid_grant"],
      [{ resource: "https://other.example.test/mcp" }, "invalid_target"],
      [{ code: `${code.slice(0, -4)}AAAA` }, "invalid_grant"],
      [{ code: "pool-code-1" }, "invalid_grant"],
      // The sealed state of the first step is not a code.
      [{ code: toSignIn.searchParams.get("state")! }, "invalid_grant"],
      [{ grant_type: "client_credentials" }, "unsupported_grant_type"],
    ] as Array<[Record<string, string>, string]>) {
      const res = await t.token({ ...good, ...bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(error);
    }
    // No refused request reached the sign-in service.
    expect(t.tokenCalls).toEqual([]);

    const res = await t.token(good);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ access_token: "access-1", refresh_token: "refresh-1", token_type: "Bearer", expires_in: 3600 });
    // What Papa. sent to the sign-in service: its own client, return address and verifier, and the real code.
    const sent = t.tokenCalls[0]!;
    expect(sent.get("grant_type")).toBe("authorization_code");
    expect(sent.get("client_id")).toBe("pool-client-chatgpt");
    expect(sent.get("code")).toBe("pool-code-1");
    expect(sent.get("redirect_uri")).toBe(`${API}/oauth/callback`);
    expect(s256(sent.get("code_verifier")!)).toBe(toSignIn.searchParams.get("code_challenge"));
    expect(sent.get("code_verifier")).not.toBe(t.verifier);
  });

  it("refuses an old code, and a code the sign-in service has seen before (7)", async () => {
    const t = setup();
    const first = await t.signIn();
    const good = { grant_type: "authorization_code", code: first.toApp!.searchParams.get("code")!, client_id: CHATGPT, redirect_uri: CHATGPT_REDIRECT, code_verifier: t.verifier };
    expect((await t.token(good)).status).toBe(200);
    // The sign-in service accepts a code once. Its refusal of a second use reaches the app as a refusal.
    t.answerToken(400, { error: "invalid_grant", error_description: "detail from the pool" });
    const replay = await t.token(good);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toEqual({ error: "invalid_grant" });
    // A fault of the sign-in service is not the app's fault.
    t.answerToken(500, { message: "boom" });
    expect((await t.token(good)).status).toBe(502);
    t.answerToken(200, { access_token: "access-1", token_type: "Bearer", expires_in: 3600 });
    t.tick(2 * 60_000 + 1);
    const old = await t.token(good);
    expect(old.status).toBe(400);
    expect(t.tokenCalls.length).toBe(3);
  });

  it("refreshes only as an app on the list, as that app's own pool client (11)", async () => {
    const t = setup();
    t.answerToken(200, { access_token: "access-2", id_token: "id-2", token_type: "Bearer", expires_in: 3600 });
    const res = await t.token({ grant_type: "refresh_token", refresh_token: "refresh-1", client_id: CHATGPT });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: "access-2", token_type: "Bearer", expires_in: 3600 });
    expect(Object.fromEntries(t.tokenCalls[0]!)).toEqual({ grant_type: "refresh_token", refresh_token: "refresh-1", client_id: "pool-client-chatgpt" });
    for (const body of [
      { grant_type: "refresh_token", refresh_token: "refresh-1", client_id: "https://evil.example.test/client.json" },
      { grant_type: "refresh_token", refresh_token: "refresh-1", client_id: "pool-client-chatgpt" },
      { grant_type: "refresh_token", refresh_token: "refresh-1" },
    ] as Array<Record<string, string>>) {
      const refused = await t.token(body);
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toBe("invalid_client");
    }
    expect((await t.token({ grant_type: "refresh_token", client_id: CHATGPT })).status).toBe(400);
    expect(t.tokenCalls.length).toBe(1);
    expect((await t.app.request(`${API}/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(400);
  });

  it("reads an app's document once and keeps it for a short time only", async () => {
    const t = setup();
    await t.ask();
    await t.ask();
    expect(t.documentReads).toEqual([CHATGPT]);
    t.tick(5 * 60_000 + 1);
    await t.ask();
    expect(t.documentReads).toEqual([CHATGPT, CHATGPT]);
  });

  it("refuses when the app's document cannot be read, and does not keep that answer", async () => {
    let fail = true;
    const flaky = setup({
      fetch: (async (input: string | URL | Request) => {
        if (fail) throw new Error("network down");
        return new Response(JSON.stringify(DOCS[String(input)]), { status: 200 });
      }) as typeof fetch,
    });
    expect((await flaky.ask()).status).toBe(503);
    fail = false;
    expect((await flaky.ask()).status).toBe(302);
  });

  it("a token of an app on this path counts as the link the Owner connected (12)", async () => {
    const t = setup();
    const org = await t.store.createOrg("user-owner", "owner@example.test", { name: "Acme", slug: "acme" });
    const call = () =>
      t.app.request(`${API}/mcp`, {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer layer-token" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_ping", arguments: {} } }),
      });
    expect((await call()).status).toBe(403);
    // Connecting the pool's own client id does nothing: an Owner connects the app's link.
    const grant = await t.store.createAgentGrant(org.id, "user-owner", { clientIdUrl: CHATGPT, scopeMode: "read_only" });
    expect((await call()).status).toBe(200);
    await t.store.revokeAgentGrant(org.id, "user-owner", grant.id);
    expect((await call()).status).toBe(403);
  });

  it("pages through older Activity without repeats when a new event arrives", async () => {
    const { store, app } = setup();
    const org = await store.createOrg("user-owner", "owner@example.test", { name: "Acme", slug: "acme" });
    const other = await store.createOrg("user-owner", "owner@example.test", { name: "Other", slug: "other" });
    const [foreign] = await store.listAuditEvents(other.id);
    for (let i = 0; i < 52; i++) await store.recordResearchRequest(org.id, "user-owner");
    const all = await store.listAuditEvents(org.id, 100);
    const load = (query = "") => app.request(`${API}/v1/orgs/${org.id}/audit${query}`, {
      headers: { authorization: "Bearer web-token" },
    });
    type Page = { events: Array<{ id: string }>; nextBefore?: string };
    const first = await (await load()).json() as Page;
    expect(first.events).toHaveLength(50);
    expect(first.nextBefore).toBe(all[49]!.id);
    await store.recordResearchRequest(org.id, "user-owner");
    const second = await (await load(`?before=${first.nextBefore}`)).json() as Page;
    expect(second.nextBefore).toBeUndefined();
    expect([...first.events, ...second.events]).toEqual(all);
    expect(await (await load(`?before=${foreign!.id}`)).json()).toEqual({ events: [] });
    expect((await load("?before=invalid")).status).toBe(400);
  });

  it("keeps the verified app and person on concurrent writes, including after disconnect", async () => {
    const { store, app } = setup();
    const org = await store.createOrg("user-owner", "owner@example.test", { name: "Acme", slug: "acme" });
    const path = `${API}/v1/orgs/${org.id}`;
    const chat = await store.createAgentGrant(org.id, "user-owner", { clientIdUrl: CHATGPT, scopeMode: "owner_equivalent" });
    await store.createAgentGrant(org.id, "user-owner", { clientIdUrl: CLAUDE_CODE, scopeMode: "owner_equivalent" });
    const headers = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
    const spoof = { aiAppName: "Another app", actorSub: "someone-else" };
    const brand = (slug: string) => ({ name: "Acme", slug, ...spoof, metadata: spoof });
    const create = (token: string, slug: string) =>
      app.request(`${API}/mcp`, {
        method: "POST",
        headers: headers(token),
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "brand_create", arguments: brand(slug), _meta: spoof },
        }),
      });
    const [layer, direct, web] = await Promise.all([
      create("layer-token", "via-layer"),
      create("direct-token", "via-direct"),
      app.request(`${path}/brands`, { method: "POST", headers: headers("web-token"), body: JSON.stringify(brand("via-web")) }),
    ]);
    expect([layer.status, direct.status, web.status]).toEqual([200, 200, 201]);
    await store.revokeAgentGrant(org.id, "user-owner", chat.id);
    expect((await create("layer-token", "revoked")).status).toBe(403);

    const audit = await app.request(`${path}/audit`, { headers: headers("web-token") });
    expect(audit.status).toBe(200);
    const { events } = await audit.json() as { events: Array<{ action: string; metadata: Record<string, unknown> }> };
    const writes = events.filter((event) => event.action === "brand.create").map((event) => event.metadata);
    expect(writes).toHaveLength(3);
    expect(writes).toEqual(expect.arrayContaining([
      { actorSub: "user-owner", slug: "via-layer", aiAppName: "ChatGPT" },
      { actorSub: "user-owner", slug: "via-direct", aiAppName: "Claude Code" },
      { actorSub: "user-owner", slug: "via-web" },
    ]));
    expect(events.find((event) => event.action === "org.create")?.metadata).toEqual({ actorSub: "user-owner", slug: "acme" });
    expect(JSON.stringify(events)).not.toContain("pool-client-chatgpt");
  });

  describe("the approval screen", () => {
    const approve = (t: ReturnType<typeof setup>, orgId: string, body: unknown, bearer: string | null = "web-token") =>
      t.app.request(`${API}/v1/orgs/${orgId}/agent-grants/approve`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
        body: JSON.stringify(body),
      });
    const begin = async (t: ReturnType<typeof setup>, params: Record<string, string | undefined> = {}) => {
      const first = await t.start(params);
      const to = new URL(first.headers.get("location")!);
      return { first, to, request: to.searchParams.get("request")!, cookie: first.headers.get("set-cookie")!.split(";")[0]! };
    };

    it("sends a good request to the approval screen first, and tells the screen only which app asks (13)", async () => {
      const t = setup();
      const { first, to, request } = await begin(t);
      expect(first.status).toBe(302);
      expect(`${to.origin}${to.pathname}`).toBe(`${WEB}/connect`);
      expect([...to.searchParams.keys()]).toEqual(["request"]);
      expect(first.headers.get("cache-control")).toBe("no-store");
      const shown = await t.app.request(`${API}/oauth/request?${new URLSearchParams({ request })}`);
      expect(shown.status).toBe(200);
      expect(await shown.json()).toEqual({ clientLink: CHATGPT });
      for (const bad of [`${request.slice(0, -4)}AAAA`, "x", ""]) {
        expect((await t.app.request(`${API}/oauth/request?${new URLSearchParams({ request: bad })}`)).status).toBe(400);
      }
      t.tick(11 * 60_000);
      expect((await t.app.request(`${API}/oauth/request?${new URLSearchParams({ request })}`)).status).toBe(400);
    });

    it("goes on and refuses only in the browser that started (14), and Not now answers the app with the issuer (15)", async () => {
      const t = setup();
      const { request, cookie } = await begin(t);
      const query = new URLSearchParams({ request });
      for (const path of ["continue", "deny"]) {
        for (const headers of [{}, { cookie: `${cookie.split("=")[0]}=wrong` }] as Array<Record<string, string>>) {
          const res = await t.app.request(`${API}/oauth/${path}?${query}`, { headers });
          expect(res.status).toBe(400);
          expect(res.headers.get("location")).toBeNull();
        }
        expect((await t.app.request(`${API}/oauth/${path}?request=forged`, { headers: { cookie } })).status).toBe(400);
      }
      const on = await t.app.request(`${API}/oauth/continue?${query}`, { headers: { cookie } });
      expect(new URL(on.headers.get("location")!).origin).toBe(SIGN_IN);
      const no = await t.app.request(`${API}/oauth/deny?${query}`, { headers: { cookie } });
      const toApp = new URL(no.headers.get("location")!);
      expect(`${toApp.origin}${toApp.pathname}`).toBe(CHATGPT_REDIRECT);
      expect(Object.fromEntries(toApp.searchParams)).toEqual({ error: "access_denied", state: "app-state", iss: API });
      expect(no.headers.get("set-cookie")).toMatch(/Max-Age=0/);
    });

    it("lets only an Owner or Admin allow the app (16), and only the app that asked (17)", async () => {
      const t = setup();
      const org = await t.store.createOrg("user-owner", "owner@example.test", { name: "Acme", slug: "acme" });
      await t.store.addMembershipForTest({ orgId: org.id, userSub: "user-member", email: "member@example.test", role: "member", status: "active" });
      const { request } = await begin(t);
      const body = { request, scopeMode: "read_only" };
      expect((await approve(t, org.id, body, null)).status).toBe(401);
      expect((await approve(t, org.id, body, "layer-token")).status).toBe(401);
      expect((await approve(t, org.id, body, "member-token")).status).toBe(403);
      expect((await approve(t, org.id, { request: "forged-request-000000", scopeMode: "read_only" })).status).toBe(400);
      expect((await approve(t, org.id, { request })).status).toBe(400);
      expect(await t.store.listAgentGrants(org.id)).toEqual([]);

      // A link in the body is not read: the app is the one in the sealed request.
      const ok = await approve(t, org.id, { ...body, clientIdUrl: CLAUDE_CODE });
      expect(ok.status).toBe(201);
      const answer = (await ok.json()) as { grant: { clientIdUrl: string; scopeMode: string }; continueUrl: string };
      expect(answer.grant).toMatchObject({ clientIdUrl: CHATGPT, scopeMode: "read_only" });
      expect(answer.continueUrl).toBe(`${API}/oauth/continue?${new URLSearchParams({ request })}`);
      const call = await t.app.request(`${API}/mcp`, {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer layer-token" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_ping", arguments: {} } }),
      });
      expect(call.status).toBe(200);

      // An Admin may allow an app too.
      await t.store.addMembershipForTest({ orgId: org.id, userSub: "user-admin", email: "admin@example.test", role: "admin", status: "active" });
      expect((await approve(t, org.id, body, "admin-token")).status).toBe(200);

      t.tick(11 * 60_000);
      expect((await approve(t, org.id, body)).status).toBe(400);
    });

    it("keeps one record per app: the same choice adds nothing, another choice takes its place (18)", async () => {
      const t = setup();
      const org = await t.store.createOrg("user-owner", "owner@example.test", { name: "Acme", slug: "acme" });
      const { request } = await begin(t);
      const active = async () => (await t.store.listAgentGrants(org.id)).filter((g) => g.status === "active").map((g) => [g.id, g.scopeMode]);
      const first = await approve(t, org.id, { request, scopeMode: "read_only" });
      expect(first.status).toBe(201);
      const firstId = ((await first.json()) as { grant: { id: string } }).grant.id;
      // The same choice keeps the same record: nothing is revoked and made again.
      expect((await approve(t, org.id, { request, scopeMode: "read_only" })).status).toBe(200);
      expect(await active()).toEqual([[firstId, "read_only"]]);
      expect(await t.store.listAgentGrants(org.id)).toHaveLength(1);
      expect((await approve(t, org.id, { request, scopeMode: "owner_equivalent" })).status).toBe(201);
      const after = await active();
      expect(after).toHaveLength(1);
      expect(after[0]![1]).toBe("owner_equivalent");
      expect(after[0]![0]).not.toBe(firstId);

      // A second workspace can approve its own access without changing the first.
      const second = await t.store.createOrg("user-owner", "owner@example.test", { name: "Second", slug: "second" });
      const next = await begin(t);
      expect((await approve(t, second.id, { request: next.request, scopeMode: "read_only" })).status).toBe(201);
      expect(await t.store.listAgentGrants(second.id)).toMatchObject([{ status: "active", scopeMode: "read_only" }]);
      expect(await active()).toEqual(after);
    });
  });
});
