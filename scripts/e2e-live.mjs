#!/usr/bin/env node
/* global Buffer, fetch, setTimeout, URLSearchParams, sessionStorage, localStorage, window */
// Live end-to-end check of signed-in flows and an outside MCP client against a deployed stage.
// It creates one temporary Cognito user and one temporary app client, and removes both
// (and the test workspace) at the end. Needs AWS credentials for the target account.
//
//   PAPA_E2E_STACK=PapaDevStack AWS_PROFILE=... node scripts/e2e-live.mjs
//
// The steps that buy an image at fal.ai run only with PAPA_E2E_IMAGES=yes (and PAPA_E2E_FAL_KEY). Set it for a
// change to the image code, the checks or the export, and once before a production deploy (owner, 09-12-2026).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { openInbox } from "./e2e-inbox.mjs";
import { billingFetch } from "./e2e-billing-fetch.mjs";
import { fillCognitoForm, hostedUsername } from "./e2e-cognito.mjs";

const STACK = process.env.PAPA_E2E_STACK ?? "PapaDevStack";
const REGION = process.env.AWS_REGION ?? "ap-southeast-2";
const REPORT = process.env.PAPA_E2E_REPORT ?? "e2e-live-report.json";
const EXT_REDIRECT = "http://localhost:8976/callback";
// One of the links in MCP_CLIENT_LINKS (infra). Its document allows a loopback redirect, so the test can play the app.
const SELF_REGISTERED_APP = "https://claude.ai/oauth/claude-code-client-metadata";
if (STACK.includes("Prod") && process.env.PAPA_E2E_ALLOW_PROD !== "yes") {
  throw new Error("Refusing to run against a production stack without PAPA_E2E_ALLOW_PROD=yes");
}

// Checked before anything is made, so a run is never a short one and never stops half way and leaves test items
// behind. The sign-in for AWS renews itself for as long as its session lasts; a session that has ended fails here.
if (STACK === "PapaDevStack" && process.env.PAPA_E2E_SHORT !== "yes") {
  const lacks = ["PAPA_E2E_FAL_KEY", "PAPA_AGENTMAIL_API_KEY"].filter((name) => !process.env[name]);
  if (lacks.length) {
    throw new Error(`Not started: ${lacks.join(" and ")} not set, so the steps that need them would not run. PAPA_E2E_SHORT=yes starts the test without this check.`);
  }
}
try {
  execFileSync("aws", ["sts", "get-caller-identity", "--region", REGION, "--output", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
} catch {
  throw new Error("Not started: AWS refused the sign-in. Sign in to AWS again, then run the test.");
}

const aws = (...args) =>
  JSON.parse(execFileSync("aws", [...args, "--region", REGION, "--output", "json"], { encoding: "utf8" }) || "null");

const results = [];
async function step(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? null });
    console.log(`ok    ${name}`);
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err).slice(0, 400) });
    console.log(`FAIL  ${name}: ${String(err?.message ?? err).slice(0, 400)}`);
  }
}
// The steps that buy an image. Off unless asked for: each run with them makes 5 to 7 images at fal.ai.
const IMAGES = process.env.PAPA_E2E_IMAGES === "yes";
if (IMAGES && !process.env.PAPA_E2E_FAL_KEY) throw new Error("PAPA_E2E_IMAGES=yes needs PAPA_E2E_FAL_KEY: with no key no image step runs");
const skipped = [];
/** A step that buys an image, or needs one that was bought. Without PAPA_E2E_IMAGES=yes it is named and not run. */
async function paid(name, fn) {
  if (IMAGES) return step(name, fn);
  skipped.push(name);
  console.log(`skip  ${name}`);
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}

const outputs = Object.fromEntries(
  aws("cloudformation", "describe-stacks", "--stack-name", STACK).Stacks[0].Outputs.map((o) => [o.OutputKey, o.OutputValue]),
);
const WEB = process.env.PAPA_E2E_WEB_URL ?? outputs.WebUrl;
const API = outputs.ApiUrl;
const POOL = outputs.UserPoolId;
const COGNITO = outputs.CognitoDomainUrl;
const COGNITO_HOST = new URL(COGNITO).hostname;
const isCognitoHost = (hostname) => hostname === COGNITO_HOST || hostname.endsWith(".amazoncognito.com");

// A real mailbox, when there is one: the test then reads the codes and links that Papa. and the sign-in service
// mail. With none, the address is one the mail service accepts and drops, and the test puts its own codes in
// the database. The report names which it was.
const inbox = await openInbox();
const email = inbox.address("e2e-owner") ?? `success+e2e-owner-${Date.now()}@simulator.amazonses.com`;
const password = `E2e-${randomBytes(12).toString("base64url")}9aA`;
// Invites are mailed. The Amazon SES test mailbox takes the mail and does not count against the sending record.
const simulated = (label) => `success+${label}-${Date.now()}@simulator.amazonses.com`;
const guest = { email: inbox.address("e2e-guest") ?? simulated("e2e-guest"), password: `E2e-${randomBytes(12).toString("base64url")}9aA` };
let guestMade = false;
let extClientId;
let webToken;
let extToken;
let orgId;
let grantId;
let orgSlug;
// True on a stage where a workspace that never had a plan is locked. The first billing step reads it.
let lockOn = false;

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const jwtClaims = (t) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8"));

async function mcp(token, org, body) {
  const res = await fetch(`${API}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(org ? { "x-papa-org-id": org } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, headers: res.headers, json };
}
const rest = (token, path, init = {}, request = fetch) =>
  request(`${API}${path}`, {
    ...init,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });

async function fillHostedUi(page, as = { email, password }) {
  await page.waitForURL((url) => isCognitoHost(url.hostname), { waitUntil: "domcontentloaded", timeout: 45000 });
  const authUrl = new URL(page.url());
  await fillCognitoForm(page, as, as.email === email && ownerSecret ? freshCode : undefined);
  return authUrl;
}

/** The secret of the test Owner's authenticator app, once it is set up. */
let ownerSecret = null;
let recoveryCodes = [];
let lastCode = null;
/** RFC 6238: the 6-digit code an authenticator app shows for this secret now. */
function totp(secret, at = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const mac = createHmac("sha1", key).update(counter).digest();
  const offset = mac[19] & 15;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1e6).padStart(6, "0");
}
/** A code is good once. Wait for the next one when the current one is spent. */
async function freshCode() {
  while (totp(ownerSecret) === lastCode) await new Promise((r) => setTimeout(r, 1000));
  lastCode = totp(ownerSecret);
  return lastCode;
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const consoleErrors = [];
// The browser logs each failed request with no body ("Failed to load resource"). The response handler below
// judges every failed response instead, so those lines are left out here.
const bareStatus = (m) => /the server responded with a status of \d{3}/.test(m.text());
page.on("console", (m) => m.type() === "error" && !bareStatus(m) && consoleErrors.push(m.text().slice(0, 200)));
// With no mailbox the test proves that Papa. hands the mail to the mail service, then, as the database owner,
// puts a code or a link of its own in the person's row. Papa. keeps only hashes, so it cannot read theirs.
function asPerson(userSub, statement, parameters) {
  return inDb("app.user_sub", userSub, statement, parameters);
}
/** Runs one statement in the database with one setting of the row rules, and answers its rows. */
// `also` names more settings of the transaction, each as [name, value].
function inDb(setting, value, statement, parameters, also = []) {
  const db = ["--resource-arn", outputs.DbClusterArn, "--secret-arn", outputs.DbSecretArn];
  const tx = aws("rds-data", "begin-transaction", ...db, "--database", "papa").transactionId;
  const run = (sql, params) =>
    aws("rds-data", "execute-statement", ...db, "--transaction-id", tx, "--sql", sql, "--parameters", JSON.stringify(params));
  try {
    for (const [name, to] of [[setting, value], ...also]) {
      run("SELECT set_config(:setting, :value, true)", [
        { name: "setting", value: { stringValue: name } },
        { name: "value", value: { stringValue: to } },
      ]);
    }
    const out = run(statement, parameters.map(([name, stringValue]) => ({ name, value: { stringValue } })));
    aws("rds-data", "commit-transaction", ...db, "--transaction-id", tx);
    return out.records ?? [];
  } catch (err) {
    aws("rds-data", "rollback-transaction", ...db, "--transaction-id", tx);
    throw err;
  }
}
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// Who mails a test person: Papa. itself, and the sign-in service for a new password.
const PAPA_SENDER = "han@heypapa.pro";
// The sign-in service mails through Papa.'s own mail service where the stage has a mail domain, and from its own sender where not.
const SIGN_IN_SENDER = aws("cognito-idp", "describe-user-pool", "--user-pool-id", POOL).UserPool?.EmailConfiguration?.EmailSendingAccount === "DEVELOPER" ? PAPA_SENDER : "@verificationemail.com";
const papaHomes = () => [WEB, outputs.WebPublicUrl].filter(Boolean).map((u) => new URL(u).origin);
const isCodeMail = (subject) => /^\d{6} is your Papa\. code$/.test(subject);
/**
 * The six digits Papa. mailed to the owner. Read from the real mail when there is a mailbox; if not, or if the
 * mail does not come, the test puts `spare` in the person's row (`purpose` is "act" or "inbox") and says so.
 */
async function mailedCode(what, sub, purpose, spare) {
  const mail = await inbox.next(email, PAPA_SENDER, isCodeMail);
  const code = mail?.subject.slice(0, 6);
  if (code && mail.text.includes(`Your Papa. code is ${code}.`)) {
    inbox.fromMail(what);
    return code;
  }
  inbox.fellBack(what);
  asPerson(sub, "UPDATE mfa_inbox_codes SET code_hash = :hash, tries = 0 WHERE user_sub = :sub", [["hash", sha256(`${purpose}:${sub}:${spare}`)], ["sub", sub]]);
  return spare;
}
/** The "This was not me" link of the newest inbox-code mail, kept for the step that uses it. */
let notMeLink = null;

/** After "Turn it on": the server wants six digits from the inbox before it makes recovery codes. */
async function passInboxCode(page, token) {
  await page.getByRole("heading", { name: "Check your email" }).waitFor({ timeout: 30000 });
  await page.getByText("We sent 6 digits to your email.").waitFor({ timeout: 30000 });
  const size = page.viewportSize();
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `the inbox code screen scrolls sideways at ${width}px`);
  }
  if (size) await page.setViewportSize(size);
  const sub = jwtClaims(token).sub;
  const make = (body) => rest(token, "/v1/mfa/recovery-codes", { method: "POST", body: JSON.stringify(body) });
  const none = await make({});
  expect(none.status === 403 && (await none.json()).error === "inbox_code_required", `recovery codes with no inbox code -> ${none.status}`);
  const wrong = await make({ inboxCode: "not-a-code" });
  expect(wrong.status === 403 && (await wrong.json()).error === "inbox_code_wrong", `recovery codes with a guessed inbox code -> ${wrong.status}`);
  const mail = await inbox.next(email, PAPA_SENDER, isCodeMail);
  let code = mail?.subject.slice(0, 6);
  if (code && mail.text.includes(`Your Papa. code is ${code}.`)) {
    inbox.fromMail("the code before recovery codes");
    // The same mail carries the "This was not me" link. Only a link of the expected shape, on a Papa. address, is kept.
    const found = /(https:\/\/[^\s/]+)\/not-me#([0-9a-f-]{36}\.[A-Za-z0-9_-]{20,})\s/.exec(`${mail.text}\n`);
    notMeLink = found && papaHomes().includes(found[1]) ? found[2] : null;
  } else {
    inbox.fellBack("the code before recovery codes");
    code = String(randomBytes(4).readUInt32BE() % 1000000).padStart(6, "0");
    asPerson(sub, "UPDATE mfa_inbox_codes SET code_hash = :hash, tries = 0 WHERE user_sub = :sub", [["hash", sha256(`inbox:${sub}:${code}`)], ["sub", sub]]);
  }
  await page.locator("#inbox-code").fill(code);
  await page.getByRole("button", { name: "Show my recovery codes", exact: true }).click();
}

/** Settings, then the one row that offers the authenticator app. Returns the heading of the set-up screen. */
async function openAppSetup(page) {
  const heading = page.getByRole("heading", { name: "Add an authenticator app" });
  await page.getByRole("button", { name: "Settings", exact: true }).first().click();
  await page.getByRole("button", { name: "Turn on", exact: true }).first().click({ timeout: 30000 });
  // The heading shows for a moment before the round trip to the sign-in service, so wait for the key, which shows only after it.
  const ready = page.getByText("Cannot scan? Type this key");
  for (let i = 0; i < 90 && !(await ready.isVisible().catch(() => false)); i += 1) {
    if (i > 4 && isCognitoHost(new URL(page.url()).hostname) && await hostedUsername(page).isVisible()) await fillHostedUi(page);
    await page.waitForTimeout(500);
  }
  return heading;
}

// On a device the Owner has not proved from the inbox, the API refuses the sensitive acts by design.
// A page load can drop a body before it is read, so the steps also say when the Owner is expected to be refused.
const MFA_REFUSALS = new Set(["email_code_required", "email_code_wrong", "recovery_codes_required", "inbox_code_required"]);
let ownerRefused = true;
const responseChecks = [];
page.on("response", (r) => responseChecks.push(judgeResponse(r)));
async function judgeResponse(r) {
  if (r.status() < 400) return;
  const url = new URL(r.url());
  const where = `${r.status()} ${r.request().method()} ${url.hostname.endsWith(".amazonaws.com") || isCognitoHost(url.hostname) ? "cognito" : ""}${url.pathname}`;
  const expected = ownerRefused;
  // The Cognito hosted sign-in page has no favicon. That 404 is on Amazon's page, not ours.
  if (isCognitoHost(url.hostname) && url.pathname === "/favicon.ico") return;
  // The set-up step types one wrong code on purpose. Cognito answers 400.
  if (expected && r.status() === 400 && /^cognito-idp\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) return;
  if (r.status() === 403) {
    const body = await r.json().catch(() => null);
    // A page load can drop the body. Then only the API, in a window where the Owner is refused, is taken as expected.
    const ours = url.origin === new URL(API).origin;
    if (expected && ours && (!body || MFA_REFUSALS.has(body.error))) return;
    consoleErrors.push(`${where} ${String(body?.error ?? "body not read").slice(0, 60)}`);
    return;
  }
  consoleErrors.push(where);
}

try {
  await step("setup: temporary Cognito user", async () => {
    aws("cognito-idp", "admin-create-user", "--user-pool-id", POOL, "--username", email, "--message-action", "SUPPRESS",
      "--user-attributes", `Name=email,Value=${email}`, "Name=email_verified,Value=true");
    execFileSync("aws", ["cognito-idp", "admin-set-user-password", "--user-pool-id", POOL, "--username", email,
      "--password", password, "--permanent", "--region", REGION]);
  });

  await step("setup: temporary outside-client app registration", async () => {
    const res = aws("cognito-idp", "create-user-pool-client", "--user-pool-id", POOL, "--client-name", `e2e-mcp-${Date.now()}`,
      "--no-generate-secret", "--allowed-o-auth-flows", "code", "--allowed-o-auth-flows-user-pool-client",
      "--allowed-o-auth-scopes", "openid", "email", "papa/org", "--callback-urls", EXT_REDIRECT,
      "--supported-identity-providers", "COGNITO");
    extClientId = res.UserPoolClient.ClientId;
  });

  await step("web: signed-out workspace loads in demo mode", async () => {
    await page.goto(WEB, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor({ timeout: 20000 });
    expect(await page.getByText("Demo", { exact: true }).first().isVisible(), "Demo indicator missing");
    // Signed out, the logo goes home to the site, not to this sample again.
    const home = await page.getByRole("link", { name: "Papa. home", exact: true }).getAttribute("href");
    expect(home !== null && /^https:\/\//.test(home) && new URL(home).origin !== new URL(WEB).origin, `the logo opens ${home}`);
  });

  await step("web: both gateway modes open without the sample workspace and signup reaches Cognito", async () => {
    const ctx = await browser.newContext();
    try {
      // The workspace's top bar is watched from the first moment of each page, so a short flash is seen too.
      let sampleShown = false;
      await ctx.exposeBinding("papaSawWorkspace", () => void (sampleShown = true));
      await ctx.addInitScript((webOrigin) => {
        if (window.location.origin !== webOrigin) return;
        const look = () => document.querySelector("header") && window.papaSawWorkspace();
        new window.MutationObserver(look).observe(document, { childList: true, subtree: true });
        look();
      }, new URL(WEB).origin);
      const p = await ctx.newPage();
      // First the watch itself is proved: the plain address does show the sample workspace.
      await p.goto(WEB);
      await p.getByText("Demo", { exact: true }).first().waitFor({ timeout: 30000 });
      expect(sampleShown, "the watch missed the sample workspace on the plain address");
      sampleShown = false;
      for (const [path, heading, action] of [
        ["/sign-in", "Welcome back", "Sign in"],
        ["/sign-in?mode=signup", "Create your workspace", "Create"],
      ]) {
        const gateway = new URL(path, WEB);
        await p.goto(gateway.href);
        await p.getByRole("heading", { name: heading, exact: true }).waitFor();
        expect(p.url() === gateway.href, "the gateway changed its address");
        expect(!sampleShown, "the sample workspace showed before the gateway");
        const trust = p.getByRole("link", { name: "Secured by Amazon Cognito", exact: true });
        await trust.waitFor();
        expect(await trust.getAttribute("href") === "https://aws.amazon.com/cognito/", "wrong Cognito link");
        expect(await p.getByRole("button").first().innerText() === action, "wrong primary action");
      }
      // A fresh browser stops at the sign-up puzzle. Check the actual navigation without creating an account.
      const [signup] = await Promise.all([
        p.waitForResponse((res) => {
          const url = new URL(res.url());
          return res.request().isNavigationRequest() && url.origin === new URL(COGNITO).origin && url.pathname === "/signup";
        }),
        p.getByRole("button", { name: "Create", exact: true }).click(),
      ]);
      const params = new URL(signup.url()).searchParams;
      expect(params.get("client_id") === outputs.WebClientId && params.get("response_type") === "code", "wrong signup client or flow");
      expect(params.get("redirect_uri") === new URL("/auth/callback", WEB).href, "wrong signup callback");
      expect(params.get("code_challenge_method") === "S256" && /^[\w-]{43}$/.test(params.get("code_challenge") ?? ""), "missing signup PKCE");
      expect(params.has("state") && params.get("state"), "missing signup state");
      if (STACK !== "PapaDevStack") {
        expect(signup.status() === 405 && signup.headers()["x-amzn-waf-action"] === "captcha", "missing signup puzzle");
      }
    } finally {
      await ctx.close();
    }
  });

  await step("web: Cognito hosted sign-in returns to /auth/callback and goes live", async () => {
    await page.goto(new URL("/sign-in", WEB).href);
    await page.getByRole("heading", { name: "Welcome back" }).waitFor();
    await page.getByRole("button", { name: "Sign in", exact: true }).click({ timeout: 45000 });
    const authUrl = await fillHostedUi(page);
    await page.waitForURL((u) => u.origin === new URL(WEB).origin && !u.pathname.startsWith("/auth/callback"), { waitUntil: "commit", timeout: 45000 });
    await page.getByRole("button", { name: "Sign out", exact: true }).waitFor({ timeout: 30000 });
    return { pkce: authUrl.searchParams.get("code_challenge_method") ?? "see authorize redirect" };
  });

  await step("billing: a new workspace is locked until it has a plan: one screen, every change refused, and the free plan from Papa. opens it", async () => {
    const first = await page.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
    let mine;
    for (let i = 0; i < 30 && !mine; i += 1) {
      mine = (await (await rest(first, "/v1/orgs")).json()).orgs?.[0];
      if (!mine) await page.waitForTimeout(1000);
    }
    expect(mine, "a new Owner has no workspace");
    const billing = async () => (await rest(first, `/v1/orgs/${mine.id}/billing`)).json();
    const now = await billing();
    expect(typeof now.locked === "boolean", `the plan read has no lock state: ${JSON.stringify(now).slice(0, 200)}`);
    if (now.locked === false) {
      // a11-dev has the lock on. Off there is a fault, not a reason to leave the step out.
      expect(STACK !== "PapaDevStack", "the lock is off on a11-dev");
      return { skipped: "the lock is off on this stage" };
    }
    lockOn = true;
    expect(now.billing === null && now.house === null && now.trial === true, `a new workspace reads ${JSON.stringify(now)}`);
    // One screen, and no other part of the workspace.
    await page.getByRole("heading", { name: "Start your 30 days free" }).waitFor({ timeout: 30000 });
    expect(await page.getByText("One free trial per card.").isVisible(), "the screen does not say one free trial per card");
    for (const name of ["Start 30 days free", "Start Team", "Start Agency", "Sign out"]) {
      expect(await page.getByRole("button", { name, exact: true }).isVisible(), `the screen has no "${name}" button`);
    }
    for (const name of ["Settings", "Brands", "Studio", "Share"]) {
      expect(!(await page.getByRole("button", { name, exact: true }).first().isVisible().catch(() => false)), `a locked workspace shows "${name}"`);
    }
    // The server refuses each change, whatever the screen shows, and still lets the workspace be read.
    const changes = [
      ["POST", "/brands", { name: "E2E Locked", slug: "e2e-locked" }],
      ["PUT", "/byok/fal", { apiKey: "not-a-real-key-0123456789" }],
      ["POST", "/invites", { email: simulated("e2e-nobody"), role: "member" }],
      ["POST", "/agent-grants/approve", { request: "x", scopeMode: "read_only" }],
      ["POST", "/batches", {}],
      ["POST", "/billing/change", {}],
      ["POST", "/a-route-nobody-made", {}],
    ];
    const refusedAll = async () => {
      for (const [method, path, body] of changes) {
        const shut = await rest(first, `/v1/orgs/${mine.id}${path}`, { method, body: JSON.stringify(body) });
        expect(shut.status === 402 && (await shut.json()).error === "plan_required", `a locked workspace: ${method} ${path} -> ${shut.status}`);
      }
    };
    await refusedAll();
    const read = await rest(first, `/v1/orgs/${mine.id}/brands`);
    expect(read.status === 200 && (await read.json()).brands.length === 0, `a locked workspace reads its brands -> ${read.status}`);
    // No request of the Owner gives a plan: only Checkout, or the owner of Papa. by hand.
    const claim = await rest(first, `/v1/orgs/${mine.id}/billing`, { method: "POST", body: JSON.stringify({ house: { plan: "agency" }, locked: false, plan: "agency" }) });
    expect(claim.status === 402 && (await claim.json()).error === "plan_required", `a request that names a plan -> ${claim.status}`);
    expect((await billing()).locked === true, "a request of the Owner opened the workspace");
    await refusedAll();
    // The owner of Papa. gives the free plan with his script: the workspace opens, and the rest of this test runs in it.
    let given;
    try {
      given = execFileSync("node", ["scripts/house-plan.mjs", "--org", mine.id, "--plan", "solo", "--name", mine.name, "--apply"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      expect(false, `the script did not give the plan: ${`${err.stdout ?? ""}${err.stderr ?? ""}`.slice(0, 200)}`);
    }
    const open = await billing();
    expect(open.locked === false && open.house?.plan === "solo" && open.trial === false, `with the free plan the workspace reads ${JSON.stringify(open)}`);
    await page.reload();
    await page.getByRole("button", { name: "Settings", exact: true }).first().waitFor({ timeout: 30000 });
    expect(!(await page.getByRole("heading", { name: "Start your 30 days free" }).isVisible().catch(() => false)), "a workspace with a plan shows the lock screen");
    return { given: given.trim().split("\n").at(-1) };
  });

  await step("web owner: a workspace with no ad opens on three steps, and the first is the fal.ai key", async () => {
    await page.getByRole("heading", { name: "Add your fal.ai key" }).waitFor({ timeout: 30000 });
    const steps = await page.getByRole("list", { name: "First steps" }).getByRole("listitem").allTextContents();
    expect(
      steps.length === 3 && steps[0].includes("Add your fal.ai key") && steps[1].includes("Add a brand") && steps[2].includes("Make your first drafts"),
      `the first steps read ${JSON.stringify(steps)}`,
    );
    const next = await page.getByRole("list", { name: "First steps" }).locator('[aria-current="step"]').allTextContents();
    expect(next.length === 1 && next[0].includes("Add your fal.ai key"), `the next step reads ${JSON.stringify(next)}`);
    expect(await page.getByRole("button", { name: "Add your key", exact: true }).isVisible(), 'the screen has no "Add your key" button');
  });

  await step("web and site: the main screens open in WebKit and Firefox at five widths, with nothing sideways, broken or in error", async () => {
    // WebKit is the engine inside Safari, not Safari itself. A machine with no such browser leaves the step out.
    const SITE = outputs.MarketingPublicUrl ?? outputs.MarketingUrl;
    // The sign-in is this browser's own. The other engines get a copy of what it keeps, as a second tab would.
    const kept = await page.evaluate(() => {
      const copy = (st) => Object.fromEntries(Array.from({ length: st.length }, (_, i) => [st.key(i), st.getItem(st.key(i))]));
      return { origin: window.location.origin, session: copy(sessionStorage), local: copy(localStorage) };
    });
    // Its own process for each engine: a fault inside one must fail this step, not end the test with its clean-up undone.
    const ran = [];
    const faults = [];
    for (const engine of ["webkit", "firefox"]) {
      const run = spawnSync(process.execPath, [fileURLToPath(new URL("./e2e-engines.mjs", import.meta.url)), engine], {
        input: JSON.stringify({ web: WEB, site: SITE, kept, must: process.env.PAPA_E2E_ENGINES === "yes" }),
        encoding: "utf8",
        timeout: 300_000,
      });
      if (process.env.PAPA_E2E_ENGINES_TRACE) console.error(run.stderr);
      if (run.status !== 0) {
        faults.push(`${engine} stopped: ${String(run.stderr).split("\n").filter((line) => /Error|error/.test(line)).slice(0, 2).join(" ").trim().slice(0, 300)}`);
        continue;
      }
      const seen = JSON.parse(run.stdout);
      ran.push(...seen.ran);
      faults.push(...seen.faults);
    }
    expect(faults.length === 0, faults.slice(0, 8).join(" | "));
    if (ran.length === 0) return { skipped: "no WebKit or Firefox on this machine (npx playwright install webkit firefox)" };
  });

  await step("site: Sign in reads Open workspace for a person who is signed in, and Sign in again after Sign out", async () => {
    const SITE = outputs.MarketingPublicUrl;
    const APP = outputs.WebPublicUrl;
    // The mark needs a workspace on "app." of the site's own address. A stage with bare addresses has none.
    if (!SITE || !APP || new URL(APP).hostname !== `app.${new URL(SITE).hostname}`) return { skipped: "no shared address" };
    const ctx = await browser.newContext();
    try {
      const p = await ctx.newPage();
      const top = (name) => p.locator("header").getByRole("link", { name, exact: true }).first();
      await p.goto(SITE);
      await top("Sign in").waitFor({ timeout: 30000 });
      expect(!(await top("Open workspace").isVisible()), "a signed-out visitor saw Open workspace");
      await top("Sign in").click();
      await p.waitForURL(new URL("/sign-in", APP).href);
      await p.getByRole("button", { name: "Sign in", exact: true }).click();
      await fillHostedUi(p);
      await p.getByRole("button", { name: "Sign out", exact: true }).waitFor({ timeout: 45000 });
      const mark = (await ctx.cookies(SITE)).find((c) => c.name === "papa_signed_in");
      expect(mark?.value === "1" && mark.secure && mark.sameSite === "Lax", "the site got no signed-in mark");
      await p.goto(SITE);
      await top("Open workspace").waitFor({ timeout: 30000 });
      expect(!(await top("Sign in").isVisible()), "a signed-in person saw Sign in");
      expect(!(await top("Get started").isVisible()), "a signed-in person saw Get started in the top bar");
      // On a phone the same link is a round mark of tap size, with the words kept as its name.
      await p.setViewportSize({ width: 390, height: 844 });
      const markBox = await top("Open workspace").boundingBox();
      expect(markBox && Math.round(markBox.width) === 44 && Math.round(markBox.height) === 44, `the phone mark is not 44 by 44: ${JSON.stringify(markBox)}`);
      await p.setViewportSize({ width: 1440, height: 900 });
      // The same link, in the same tab, opens the workspace with no second sign-in.
      await top("Open workspace").click();
      await p.getByRole("button", { name: "Sign out", exact: true }).waitFor({ timeout: 45000 });
      await p.getByRole("button", { name: "Sign out", exact: true }).click();
      await p.getByRole("button", { name: "Sign in", exact: true }).waitFor({ timeout: 30000 });
      await p.goto(SITE);
      await top("Sign in").waitFor({ timeout: 30000 });
      expect(!(await top("Open workspace").isVisible()), "Open workspace stayed after Sign out");
      expect(await top("Get started").isVisible(), "Get started did not come back after Sign out");
      return { markSeconds: Math.round(mark.expires - Date.now() / 1000) };
    } finally {
      await ctx.close();
    }
  });

  await step("web owner: a new workspace opens with no set-up; a key, an AI app and people wait for a code from the inbox, once per device; the authenticator app is a choice", async () => {
    const first = await page.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
    let mine;
    for (let i = 0; i < 30 && !mine; i += 1) {
      mine = (await (await rest(first, "/v1/orgs")).json()).orgs?.[0]?.id;
      if (!mine) await page.waitForTimeout(1000);
    }
    expect(mine, "a new Owner has no workspace");
    const open = await rest(first, `/v1/orgs/${mine}/brands`);
    expect(open.status === 200, `a new Owner with no app cannot read the workspace -> ${open.status}`);
    expect(!(await page.getByRole("heading", { name: "Add an authenticator app" }).isVisible().catch(() => false)), "sign-up asks for an authenticator app");
    for (const [method, path, body] of [
      ["PUT", "/byok/fal", { apiKey: "not-a-real-key-0123456789" }],
      ["POST", "/invites", { email: simulated("e2e-nobody"), role: "member" }],
      ["POST", "/agent-grants/approve", { request: "x", scopeMode: "read_only" }],
    ]) {
      const shut = await rest(first, `/v1/orgs/${mine}${path}`, { method, body: JSON.stringify(body) });
      expect(shut.status === 403 && (await shut.json()).error === "email_code_required", `an Owner on a new device: ${method} ${path} -> ${shut.status}`);
    }
    // The forms are open. The first sensitive act asks for six digits from the inbox, then goes on by itself.
    const sub = jwtClaims(first).sub;
    // Exercise both path parameters and the web token on the separate recovery integration.
    const selfReset = await rest(first, `/v1/orgs/${mine}/members/${sub}/reset-mfa`, {
      method: "POST", body: JSON.stringify({ action: "send_code" }),
    });
    expect(selfReset.status === 403 && (await selfReset.json()).error === "forbidden", `Owner self-reset -> ${selfReset.status}`);
    const guess = await rest(first, "/v1/security/email-code/verify", { method: "POST", body: JSON.stringify({ code: "000000" }) });
    expect(guess.status === 403 && (await guess.json()).error === "email_code_wrong", `a code nobody asked for -> ${guess.status}`);
    await page.getByRole("button", { name: "Settings", exact: true }).first().click();
    const invited = simulated("e2e-nobody");
    await page.getByLabel("Email address to invite").fill(invited);
    ownerRefused = true;
    await inbox.skipOld(email);
    await page.getByLabel("Email address to invite").press("Enter");
    await page.getByText("We sent 6 digits to your email.").waitFor({ timeout: 30000 });
    const size = page.viewportSize();
    for (const width of [320, 390, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `the email code box scrolls sideways at ${width}px`);
    }
    if (size) await page.setViewportSize(size);
    const actCode = await mailedCode("the email code for a sensitive act", sub, "act", String(randomBytes(4).readUInt32BE() % 1000000).padStart(6, "0"));
    await page.locator("#email-code").fill(actCode === "000000" ? "000001" : "000000");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByText("That code did not match or is too old.").waitFor({ timeout: 15000 });
    // A wrong try does not spend the code.
    await page.locator("#email-code").fill(actCode);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    // The invite the person started goes on with no second click.
    let invite;
    for (let i = 0; i < 30 && !invite; i += 1) {
      await page.waitForTimeout(1000);
      const device = await page.evaluate(() => localStorage.getItem("papa_device"));
      if (!device) continue;
      invite = (await (await rest(first, `/v1/orgs/${mine}/members`)).json()).invites?.find((x) => x.email === invited);
    }
    expect(invite, "the invite did not go on after the code");
    const device = await page.evaluate(() => localStorage.getItem("papa_device"));
    const withDevice = (value) => rest(first, `/v1/orgs/${mine}/byok/fal`, { method: "PUT", body: "{}", headers: { "x-papa-device": value } });
    expect((await withDevice(device)).status === 400, "a proved device is still asked for a code");
    expect((await withDevice(`${device.slice(0, -1)}${device.endsWith("A") ? "B" : "A"}`)).status === 403, "a made-up device is let through");
    expect((await rest(first, `/v1/orgs/${mine}/byok/fal`, { method: "PUT", body: "{}" })).status === 403, "no device is let through");
    const again = await rest(first, "/v1/security/email-code/verify", { method: "POST", body: JSON.stringify({ code: actCode }) });
    expect(again.status === 403, `the code worked twice -> ${again.status}`);
    expect((await rest(first, `/v1/orgs/${mine}/invites/${invite.id}`, { method: "DELETE" })).status === 200, "the test invite stays");
    // "Forget devices" ends it, and a second code proves the device again.
    expect((await rest(first, "/v1/security/devices", { method: "DELETE" })).status === 200, "devices are not forgotten");
    expect((await withDevice(device)).status === 403, "a forgotten device is let through");

    // A new password forgets the devices by itself. With a mailbox the test ends "Forgot your password?" for
    // real, with the code the sign-in service mails. With none it proves the two halves: the sign-in service
    // calls the function after a confirmation, and the function, called that way, forgets a proved device.
    const resetFn = outputs.PasswordResetFunctionName;
    const wired = aws("cognito-idp", "describe-user-pool", "--user-pool-id", POOL).UserPool.LambdaConfig?.PostConfirmation ?? "";
    expect(resetFn && wired.endsWith(`:function:${resetFn}`), "the sign-in service does not call the new-password function");
    await inbox.skipOld(email);
    expect((await rest(first, "/v1/security/email-code", { method: "POST" })).status === 200, "a second code is not sent");
    const secondCode = await mailedCode("a second email code", sub, "act", actCode === "135790" ? "135791" : "135790");
    const proved = await rest(first, "/v1/security/email-code/verify", { method: "POST", body: JSON.stringify({ code: secondCode }) });
    const secondDevice = (await proved.json()).deviceToken;
    expect(proved.status === 200 && secondDevice, `a second code does not prove the device -> ${proved.status}`);
    expect((await withDevice(secondDevice)).status === 400, "the device proved again is still asked for a code");
    const call = (triggerSource) => {
      const out = path.join(tmpdir(), `papa-e2e-reset-${process.pid}.json`);
      const payload = JSON.stringify({ triggerSource, request: { userAttributes: { sub } } });
      try {
        const res = aws("lambda", "invoke", "--function-name", resetFn, "--cli-binary-format", "raw-in-base64-out", "--payload", payload, out);
        const why = res.FunctionError ? (JSON.parse(readFileSync(out, "utf8") || "{}").errorMessage ?? res.FunctionError) : "";
        expect(!res.FunctionError, `the new-password function failed at ${triggerSource}: ${why}`);
      } finally {
        rmSync(out, { force: true });
      }
    };
    // Sign-up ends in the same step of the sign-in service, and must forget nothing.
    call("PostConfirmation_ConfirmSignUp");
    await page.waitForTimeout(8000);
    expect((await withDevice(secondDevice)).status === 400, "sign-up forgot a proved device");
    // "Forgot your password?", as a person does it: ask, read the code from the mail, set the password. The
    // test sets the same password again, so the later steps sign in as before.
    const forgot = async () => {
      if (inbox.mode !== "agentmail") return false;
      await inbox.skipOld(email);
      const client = ["--client-id", outputs.WebClientId, "--username", email];
      aws("cognito-idp", "forgot-password", ...client);
      const mail = await inbox.next(email, SIGN_IN_SENDER, (s) => !isCodeMail(s));
      const code = /\bThe verification code to your new account is (\d{6})\b/.exec(mail?.text ?? "")?.[1];
      if (!code) return false;
      inbox.fromMail("Forgot your password?");
      execFileSync("aws", ["cognito-idp", "confirm-forgot-password", ...client, "--confirmation-code", code, "--password", password, "--region", REGION]);
      return true;
    };
    if (!(await forgot())) {
      inbox.fellBack("Forgot your password?");
      call("PostConfirmation_ConfirmForgotPassword");
    }
    let forgotten = false;
    for (let i = 0; i < 45 && !forgotten; i += 1) {
      await page.waitForTimeout(2000);
      forgotten = (await withDevice(secondDevice)).status === 403;
    }
    expect(forgotten, "a new password did not forget the proved device");

    // The authenticator app is a choice, in Settings. The everyday token cannot change the sign-in, so the app
    // asks once for one that can.
    await page.reload();
    const heading = await openAppSetup(page);
    await heading.waitFor({ timeout: 5000 });
    const token = await page.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
    expect(jwtClaims(token).scope.split(" ").includes("aws.cognito.signin.user.admin"), "the set-up token cannot change the sign-in");
    await page.getByText("Cannot scan? Type this key").click();
    const secret = (await page.getByTestId("mfa-secret").innerText()).trim();
    expect(/^[A-Z2-7]{16,}$/.test(secret), "the set-up screen shows no key");
    expect((await page.getByTestId("mfa-qr").locator("svg path").count()) === 1, "the set-up screen shows no QR code");
    await page.locator("#mfa-code").fill(totp(secret) === "000000" ? "000001" : "000000");
    await page.getByRole("button", { name: "Turn it on", exact: true }).click();
    await page.getByText("That code did not match. Try the next one.").waitFor({ timeout: 15000 });
    const still = await rest(token, `/v1/orgs/${mine}/byok/fal`, { method: "PUT", body: JSON.stringify({ apiKey: "not-a-real-key-0123456789" }) });
    expect(still.status === 403 && (await still.json()).error === "email_code_required", `a wrong code let the Owner store a key -> ${still.status}`);
    lastCode = totp(secret);
    await page.locator("#mfa-code").fill(lastCode);
    await page.getByRole("button", { name: "Turn it on", exact: true }).click();
    await passInboxCode(page, token);
    // Ten recovery codes, shown once. The workspace opens only after the person says they saved them.
    await page.getByRole("heading", { name: "Save your recovery codes" }).waitFor({ timeout: 30000 });
    await page.getByTestId("recovery-codes").waitFor({ timeout: 30000 });
    recoveryCodes = await page.getByTestId("recovery-codes").locator("li").allInnerTexts();
    expect(recoveryCodes.length === 10 && new Set(recoveryCodes).size === 10, `not ten codes: ${recoveryCodes.length}`);
    expect(await page.getByRole("button", { name: "Open the workspace", exact: true }).isDisabled(), "the workspace opens before the codes are saved");
    await page.getByText("I saved these codes").click();
    await page.getByRole("button", { name: "Open the workspace", exact: true }).click();
    ownerRefused = false;
    await page.getByText("Live", { exact: true }).first().waitFor({ timeout: 45000 });
    ownerSecret = secret;
    expect((await rest(token, `/v1/orgs/${mine}/brands`)).status === 200, "the workspace is shut after set-up");
    // A new browser has no session with the sign-in service, so the service must ask for the code.
    const fresh = await browser.newContext();
    try {
      const p = await fresh.newPage();
      await p.goto(WEB);
      await p.getByRole("button", { name: "Sign in", exact: true }).click();
      await fillHostedUi(p);
      await p.waitForURL((u) => u.origin === new URL(WEB).origin && !u.pathname.startsWith("/auth/callback"), { waitUntil: "commit", timeout: 45000 });
      await p.getByText("Live", { exact: true }).first().waitFor({ timeout: 30000 });
      const everyday = await p.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
      expect(!jwtClaims(everyday).scope.split(" ").includes("aws.cognito.signin.user.admin"), "an everyday token can change the sign-in");
    } finally {
      await fresh.close();
    }
    return { codeAskedAtSignIn: true };
  });

  await step("web owner: a recovery code switches a lost authenticator app off once; a new app from Settings gets new codes", async () => {
    const token = await page.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
    const mine = (await (await rest(token, "/v1/orgs")).json()).orgs[0].id;
    const recover = (body) => fetch(`${API}/v1/mfa/recover`, { method: "POST", headers: { "content-type": "application/json", origin: new URL(WEB).origin }, body: JSON.stringify(body) });
    const wrong = await recover({ email, code: "AAAA-AAAA-AAAA-AAAA" });
    const unknown = await recover({ email: simulated("e2e-nobody"), code: recoveryCodes[0] });
    expect(wrong.status === 400 && unknown.status === 400, `a wrong code -> ${wrong.status}, an unknown address -> ${unknown.status}`);
    expect((await wrong.text()) === (await unknown.text()), "the answer tells an unknown address from a wrong code");
    expect((await rest(token, `/v1/orgs/${mine}/brands`)).status === 200, "a refused code changed the sign-in");

    // The page a person with no phone uses: no sign-in.
    const lost = await browser.newContext();
    try {
      const p = await lost.newPage();
      ownerRefused = true;
      await p.goto(`${WEB}/recover`);
      await p.locator("#recover-email").fill(email);
      await p.locator("#recover-code").fill(recoveryCodes[0].toLowerCase());
      await p.getByRole("button", { name: "Switch it off", exact: true }).click();
      await p.getByRole("heading", { name: "Your authenticator app is off" }).waitFor({ timeout: 30000 });
    } finally {
      await lost.close();
    }
    expect((await recover({ email, code: recoveryCodes[0] })).status === 400, "a recovery code worked twice");
    const left = await rest(token, "/v1/mfa/recovery-codes");
    expect((await left.json()).remaining === 0, "the other codes of the old list still work");
    // The app is off, so the Owner is asked for a code from the inbox again. A "yes" may be kept for a minute by a warm function.
    let shut;
    for (let i = 0; i < 40; i += 1) {
      shut = await rest(token, `/v1/orgs/${mine}/byok/fal`, { method: "PUT", body: "{}" });
      if (shut.status === 403) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    expect(shut.status === 403 && (await shut.json()).error === "email_code_required", `after recovery the Owner still stores a key -> ${shut.status}`);
    expect((await rest(token, `/v1/orgs/${mine}/brands`)).status === 200, "after recovery the everyday workspace is shut");

    // Nothing asks for a new app. The person turns one on in Settings and gets new codes.
    ownerSecret = null;
    await page.reload();
    const heading = await openAppSetup(page);
    await heading.waitFor({ timeout: 5000 }).catch(async () => {
      // Name the screen by its headings only: the body may hold recovery codes.
      const seen = (await page.getByRole("heading").allInnerTexts().catch(() => [])).join(" / ").slice(0, 200);
      throw new Error(`no set-up screen after recovery. Page: ${new URL(page.url()).pathname} "${seen}"`);
    });
    await page.getByText("Cannot scan? Type this key").click();
    const secret = (await page.getByTestId("mfa-secret").innerText()).trim();
    lastCode = totp(secret);
    await page.locator("#mfa-code").fill(lastCode);
    await page.getByRole("button", { name: "Turn it on", exact: true }).click();
    await passInboxCode(page, await page.evaluate(() => sessionStorage.getItem("papa.auth.access_token")));
    await page.getByTestId("recovery-codes").waitFor({ timeout: 30000 });
    ownerSecret = secret;
    const fresh = await page.getByTestId("recovery-codes").locator("li").allInnerTexts();
    expect(fresh.length === 10 && !fresh.includes(recoveryCodes[1]), "a new app kept the old codes");
    expect((await recover({ email, code: recoveryCodes[1] })).status === 400, "an old code works after new codes");
    await page.getByText("I saved these codes").click();
    await page.getByRole("button", { name: "Open the workspace", exact: true }).click();
    ownerRefused = false;
    await page.getByText("Live", { exact: true }).first().waitFor({ timeout: 45000 });
    const now = await page.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
    expect((await rest(now, `/v1/orgs/${mine}/brands`)).status === 200, "the workspace does not open after a new app");
    const activity = JSON.stringify(await (await rest(now, `/v1/orgs/${mine}/audit`)).json());
    expect(activity.includes("mfa.recovery_code_used") && activity.includes("mfa.recovery_codes_made"), "Activity does not name the recovery code");
    return { codesAfterNewApp: fresh.length };
  });

  await step("web: session token is a Cognito access token with the org scope", async () => {
    const values = await page.evaluate(() => {
      const out = [];
      for (const s of [sessionStorage, localStorage]) {
        for (let i = 0; i < s.length; i += 1) out.push(s.getItem(s.key(i)) ?? "");
      }
      return out;
    });
    const jwts = values.flatMap((v) => v.match(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g) ?? []);
    webToken = jwts.find((t) => {
      try {
        return jwtClaims(t).token_use === "access";
      } catch {
        return false;
      }
    });
    expect(webToken, "no access token found in browser storage");
    const claims = jwtClaims(webToken);
    expect(claims.client_id === outputs.WebClientId, "token client_id is not the web client");
    expect(String(claims.scope).split(" ").includes("papa/org"), "papa/org scope missing");
  });

  await step("api: signed-in user has an auto-made workspace", async () => {
    // The workspace is made by the web app right after the first sign-in, so allow it a moment.
    let orgs = [];
    for (let i = 0; i < 20 && orgs.length === 0; i += 1) {
      if (i) await new Promise((r) => setTimeout(r, 1500));
      const res = await rest(webToken, "/v1/orgs");
      expect(res.status === 200, `GET /v1/orgs -> ${res.status}`);
      const body = await res.json();
      orgs = body.orgs ?? body.organisations ?? body;
    }
    expect(Array.isArray(orgs) && orgs.length >= 1, "no workspace returned");
    orgId = orgs[0].id ?? orgs[0].orgId;
    orgSlug = orgs[0].slug;
    expect(orgId, "workspace id missing");
  });

  await step("activity: a sign-in is on record, and the daily clean-up removes only entries older than 12 months", async () => {
    const signInFn = outputs.PasswordResetFunctionName;
    const wired = aws("cognito-idp", "describe-user-pool", "--user-pool-id", POOL).UserPool.LambdaConfig?.PostAuthentication ?? "";
    expect(signInFn && wired.endsWith(`:function:${signInFn}`), "the sign-in service does not call the function after a sign-in");
    // The sign-in is written from a queue, so allow it a moment.
    let signIns = [];
    for (let i = 0; i < 30 && signIns.length === 0; i += 1) {
      if (i) await new Promise((r) => setTimeout(r, 3000));
      const res = await rest(webToken, `/v1/orgs/${orgId}/audit`);
      expect(res.status === 200, `GET audit -> ${res.status}`);
      signIns = (await res.json()).events.filter((e) => e.action === "auth.sign_in");
    }
    expect(signIns.length >= 1, "Activity does not name a sign-in");
    expect(signIns.every((e) => e.metadata?.actorSub === jwtClaims(webToken).sub), "a sign-in in Activity names another person");

    // The clean-up runs by itself once a day: an enabled schedule calls the function.
    const fn = outputs.ActivityRetentionFunctionName;
    expect(fn && fn !== signInFn, "Activity clean-up needs its own function");
    const config = aws("lambda", "get-function-configuration", "--function-name", fn);
    expect(config.Environment?.Variables?.DB_HOST && !config.Environment.Variables.DB_SECRET_ARN, "Activity clean-up needs IAM sign-in");
    const fnArn = config.FunctionArn;
    const rules = aws("events", "list-rule-names-by-target", "--target-arn", fnArn).RuleNames ?? [];
    const expectedState = STACK === "PapaDevStack" ? "DISABLED" : "ENABLED";
    const daily = rules.map((name) => aws("events", "describe-rule", "--name", name)).filter((rule) => rule.State === expectedState && rule.ScheduleExpression === "cron(2 18 * * ? *)");
    expect(daily.length === 1, `the daily clean-up schedule is not there: ${rules.length} rule(s) call the function`);
    const input = aws("events", "list-targets-by-rule", "--rule", daily[0].Name).Targets?.find((target) => target.Arn === fnArn)?.Input;
    expect(input && JSON.parse(input).prune === true, "the daily schedule does not ask for the clean-up");

    // One made-up entry of 13 months and one of 11 months. The clean-up must take the first and leave the second.
    const add = (action, months) =>
      inDb("app.org_id", orgId, `INSERT INTO audit_events (org_id, action, target_type, target_id, outcome, created_at) VALUES (:org::uuid, :action, 'e2e', 'e2e', 'ok', now() - make_interval(months => ${months}))`, [["org", orgId], ["action", action]]);
    add("e2e.old", 13);
    add("e2e.kept", 11);
    const out = path.join(tmpdir(), `papa-e2e-prune-${process.pid}.json`);
    try {
      const res = aws("lambda", "invoke", "--function-name", fn, "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify({ prune: true }), out);
      expect(!res.FunctionError, `the clean-up failed: ${res.FunctionError}`);
    } finally {
      rmSync(out, { force: true });
    }
    const left = inDb("app.org_id", orgId, "SELECT action FROM audit_events WHERE org_id = :org::uuid AND action IN ('e2e.old', 'e2e.kept')", [["org", orgId]]).map((row) => row[0].stringValue);
    expect(left.length === 1 && left[0] === "e2e.kept", `after the clean-up these are left: ${left.join(", ") || "none"}`);
    return { signIns: signIns.length };
  });

  await step("web: session survives a reload, and the sample workspace never shows", async () => {
    // Watches the page from its first paint: the sample brand must not appear to a signed-in person.
    await page.addInitScript(() => {
      const look = () => {
        if (document.body?.innerText.includes("Kopi Lab")) window.__sawSample = true;
      };
      new window.MutationObserver(look).observe(document, { childList: true, subtree: true, characterData: true });
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Sign out", exact: true }).waitFor({ timeout: 30000 });
    expect(!(await page.evaluate(() => window.__sawSample)), "the sample workspace showed after a reload");
  });

  await step("api: no token and a forged token are both refused", async () => {
    const none = await fetch(`${API}/v1/orgs`);
    const forged = await rest(`${webToken.slice(0, -6)}AAAAAA`, "/v1/orgs");
    expect(none.status === 401 && forged.status === 401, `got ${none.status} and ${forged.status}`);
  });

  await step("billing: Stripe's route refuses a message with no signature or a wrong one, takes a signed one once, and keeps only its id and type", async () => {
    // Sandbox only: production has no Stripe secret until go-live, and the route answers 503 there.
    if (STACK !== "PapaDevStack") return { skipped: "sandbox only" };
    const url = `${API}/v1/stripe/webhook`;
    const id = `evt_e2e${randomBytes(12).toString("hex")}`;
    const body = JSON.stringify({ id, type: "papa.e2e", livemode: false, data: { object: { object: "customer", id: "cus_e2e" } } });
    const at = Math.floor(Date.now() / 1000);
    const post = (signature) => fetch(url, { method: "POST", body, headers: signature ? { "stripe-signature": signature } : {} });
    const none = await post();
    const wrong = await post(`t=${at},v1=${"a".repeat(64)}`);
    expect(none.status === 400 && wrong.status === 400, `no signature gave ${none.status}, a wrong one ${wrong.status}`);
    const secret = aws("secretsmanager", "get-secret-value", "--secret-id", "STRIPE_PAPA_SANDBOX_WEBHOOK_SECRET").SecretString.trim();
    const signature = `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${body}`).digest("hex")}`;
    const first = await post(signature);
    const again = await post(signature);
    expect(first.status === 200 && again.status === 200, `a signed message gave ${first.status}, then ${again.status}`);
    const find = "SELECT type FROM stripe_events WHERE event_id = :id";
    const kept = inDb("app.stripe_webhook", "on", find, [["id", id]]);
    expect(kept.length === 1 && kept[0][0].stringValue === "papa.e2e", `the message is kept ${kept.length} times`);
    // A request of a workspace cannot see the table.
    const asWorkspace = inDb("app.org_id", randomUUID(), find, [["id", id]]);
    expect(asWorkspace.length === 0, "a workspace can read Stripe's messages");
    // The row stays: the app's database user can add to this table and read it, never delete.
  });

  await step("billing: the cards that had a free trial are kept where no workspace can read them, and a card has one first trial", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "sandbox only" };
    // Made-up rows that no real card can match. One fixed row is kept for every run, since the app's database
    // user can add to this table and read it, never change or delete; every other insert here must fail.
    const hash = sha256("papa e2e: not a card");
    const add = (repeat) => `INSERT INTO trial_cards (subscription_id, card_hash, org_id, repeat) VALUES (:sub, :hash, :org::uuid, ${repeat})`;
    const row = (sub, org = orgId) => [["sub", sub], ["hash", hash], ["org", org]];
    const fails = (setting, value, statement, values) => {
      try {
        inDb(setting, value, statement, values);
        return false;
      } catch {
        return true;
      }
    };
    const other = `sub_e2e${randomBytes(12).toString("hex")}`;
    // A workspace cannot add a row, also not one that names itself.
    expect(fails("app.org_id", orgId, add(false), row(other)), "a workspace can add a trial card");
    inDb("app.stripe_webhook", "on", `${add(false)} ON CONFLICT DO NOTHING`, row("sub_e2ekept"));
    // The database allows one first trial per card: a second subscription with the same card cannot be a first one.
    expect(fails("app.stripe_webhook", "on", add(false), row(other)), "one card can have two first trials");
    const find = "SELECT org_id::text FROM trial_cards WHERE subscription_id = 'sub_e2ekept' AND card_hash = :hash";
    const kept = inDb("app.stripe_webhook", "on", find, [["hash", hash]]);
    expect(kept.length === 1, "the route for Stripe's messages cannot read its own row");
    // The workspace the row names cannot read it, and this run's workspace cannot either.
    for (const org of [kept[0][0].stringValue, orgId]) {
      expect(inDb("app.org_id", org, find, [["hash", hash]]).length === 0, "a workspace can read the trial cards");
    }
  });

  await step("billing: the free plan from Papa. is given only by the owner's script, is on record in Activity, stops Checkout, and no workspace can write or read another's", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "a11-dev only" };
    const script = (...args) => {
      try {
        return { code: 0, out: execFileSync("node", ["scripts/house-plan.mjs", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
      } catch (err) {
        return { code: err.status, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
      }
    };
    const fails = (statement, org = orgId) => {
      try {
        inDb("app.org_id", org, statement, [["org", orgId]]);
        return false;
      } catch (err) {
        // Only the database's own "no" counts. Any other failure (AWS, the network) is not a proof.
        if (/permission denied|row-level security/i.test(`${err.stderr ?? ""}${err.message ?? ""}`)) return true;
        throw err;
      }
    };
    const billing = async () => (await rest(webToken, `/v1/orgs/${orgId}/billing`)).json();
    const rows = (org) => inDb("app.org_id", org, "SELECT plan FROM org_house_plan WHERE ended_at IS NULL", []).length;
    const name = inDb("app.org_id", orgId, "SELECT name FROM organisations WHERE id = :org::uuid", [["org", orgId]])[0][0].stringValue;
    const add = "INSERT INTO org_house_plan (org_id, plan) VALUES (:org::uuid, 'agency')";
    const brandTry = () => rest(webToken, `/v1/orgs/${orgId}/brands`, { method: "POST", body: JSON.stringify({ name: "E2E Locked", slug: "e2e-locked" }) });
    if (lockOn) {
      // This run's workspace has the free plan from the first billing step. Taken away, with nothing from Stripe, it is locked again.
      const removed = script("--org", orgId, "--remove", "--name", name, "--apply");
      expect(removed.code === 0, `the script did not take the first free plan away: ${removed.out.slice(0, 200)}`);
      const now = await billing();
      expect(now.locked === true && now.house === null && now.trial === false, `with the free plan taken away the workspace reads ${JSON.stringify(now)}`);
      expect((await brandTry()).status === 402, "a workspace whose free plan was taken away can make a brand");
    }
    try {
      expect((await billing()).house === null, "a new workspace has a free plan");
      // The app's database user, as this workspace and as any other, cannot give the plan.
      expect(fails(add) && fails(add, randomUUID()), "the app's database user can give a free plan");
      // The script changes nothing without --apply, with a wrong name, or for a plan it does not know.
      expect(script("--org", orgId, "--plan", "team").code === 0 && rows(orgId) === 0, "a dry run gave a plan");
      expect(script("--org", orgId, "--plan", "team", "--name", `${name}.`, "--apply").code === 1 && rows(orgId) === 0, "a wrong name gave a plan");
      expect(script("--org", orgId, "--plan", "house", "--name", name, "--apply").code === 2 && rows(orgId) === 0, "an unknown plan was taken");
      const given = script("--org", orgId, "--plan", "team", "--brands", "7", "--name", name, "--apply");
      expect(given.code === 0, `the script did not give the plan: ${given.out.slice(0, 200)}`);
      const seen = (await billing()).house;
      expect(seen?.plan === "team" && seen.brandLimit === 7, `the workspace reads ${JSON.stringify(seen)}`);
      if (lockOn) expect((await billing()).locked === false, "a workspace with the free plan is locked");
      expect(rows(randomUUID()) === 0, "another workspace can read this free plan");
      // What is given stays as given: the app's database user cannot raise it or remove it.
      expect(fails("UPDATE org_house_plan SET plan = 'agency', brand_limit = 9999 WHERE org_id = :org::uuid"), "the app's database user can change a free plan");
      expect(fails("DELETE FROM org_house_plan WHERE org_id = :org::uuid"), "the app's database user can remove a free plan");
      const buy = await rest(webToken, `/v1/orgs/${orgId}/billing/checkout`, { method: "POST", body: '{"plan":"solo"}' });
      expect(buy.status === 409 && (await buy.json()).error === "plan_exists", `Checkout on a free plan -> ${buy.status}`);
      expect(script("--org", orgId, "--plan", "team", "--brands", "7", "--name", name, "--apply").code === 1, "the same plan was given twice");
    } finally {
      if (rows(orgId) > 0) {
        const removed = script("--org", orgId, "--remove", "--name", name, "--apply");
        expect(removed.code === 0, `the script did not take the free plan away: ${removed.out.slice(0, 200)}`);
      }
    }
    expect((await billing()).house === null && rows(orgId) === 0, "the free plan was not taken away");
    const acts = (await (await rest(webToken, `/v1/orgs/${orgId}/audit`)).json()).events.filter((e) => e.action.startsWith("billing.house_plan_"));
    expect(
      acts.length === (lockOn ? 4 : 2) && acts.some((e) => e.action === "billing.house_plan_set" && e.metadata.plan === "team" && e.metadata.brandLimit === 7) && acts.some((e) => e.action === "billing.house_plan_removed"),
      `Activity holds ${JSON.stringify(acts.map((e) => e.action))}`,
    );
  });

  await step("billing: the Owner is sent to Stripe's Checkout in the sandbox, a second press ends the first, and no plan is given", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "sandbox only" };
    const none = await fetch(`${API}/v1/orgs/${orgId}/billing/checkout`, { method: "POST", body: '{"plan":"solo"}' });
    expect(none.status === 401, `no sign-in gave ${none.status}`);
    const buy = (plan) => rest(webToken, `/v1/orgs/${orgId}/billing/checkout`, { method: "POST", body: JSON.stringify({ plan }) });
    const bad = await buy("house");
    expect(bad.status === 400, `an unknown plan gave ${bad.status}`);
    if (lockOn) {
      // The workspace is locked here: Checkout is its one way out, and it stays locked until Stripe's message.
      const now = await (await rest(webToken, `/v1/orgs/${orgId}/billing`)).json();
      expect(now.locked === true, "the workspace is not locked before Checkout");
    }
    const key = aws("secretsmanager", "get-secret-value", "--secret-id", "STRIPE_PAPA_SANDBOX_SECRET_KEY").SecretString.trim();
    expect(key.startsWith("sk_test_"), "the key is not a sandbox key");
    const stripe = async (method, path) => {
      const res = await fetch(`https://api.stripe.com/v1/${path}`, { method, headers: { authorization: `Bearer ${key}` } });
      return { status: res.status, ...(await res.json()) };
    };
    const setupRow = () =>
      inDb("app.org_id", orgId, "SELECT stripe_customer_id, checkout_session_id FROM org_billing_setup WHERE org_id = :org::uuid", [["org", orgId]]).map((r) => r.map((f) => f.stringValue))[0] ?? [];
    const sessions = new Set();
    let customer;
    const note = () => {
      const [c, s] = setupRow();
      customer = c ?? customer;
      if (s) sessions.add(s);
      return [c, s];
    };
    try {
      const first = await buy("solo");
      const [, firstSession] = note();
      expect(first.status === 200, `Checkout gave ${first.status}`);
      expect(new URL((await first.json()).url).hostname === "checkout.stripe.com", "the address is not Stripe's Checkout");
      const firstCustomer = customer;
      const second = await buy("team");
      const [sameCustomer, secondSession] = note();
      expect(second.status === 200, `a second Checkout gave ${second.status}`);
      expect(sameCustomer === firstCustomer && secondSession !== firstSession, "a second press made a new customer or kept the old Checkout");

      // Read Stripe itself with the sandbox key: the first Checkout is ended, the second is open and names this workspace.
      const [one, two] = [await stripe("GET", `checkout/sessions/${firstSession}`), await stripe("GET", `checkout/sessions/${secondSession}`)];
      expect(one.status === "expired" && two.status === "open", `the Checkouts are ${one.status} and ${two.status}`);
      expect(two.livemode === false && two.mode === "subscription" && two.client_reference_id === orgId, "the Checkout is not a sandbox subscription of this workspace");
      // No plan from a Checkout that nobody paid, and no Stripe's page without a plan.
      const plan = await rest(webToken, `/v1/orgs/${orgId}/billing`);
      const planBody = await plan.text();
      expect(plan.status === 200 && JSON.parse(planBody).billing === null && !/cus_|cs_/.test(planBody), `the plan read ${plan.status} ${planBody.slice(0, 80)}`);
      if (lockOn) {
        expect(JSON.parse(planBody).locked === true, "a Checkout that nobody paid opened the workspace");
        const shut = await rest(webToken, `/v1/orgs/${orgId}/brands`, { method: "POST", body: JSON.stringify({ name: "E2E Locked", slug: "e2e-locked" }) });
        expect(shut.status === 402, `with an open Checkout a brand gave ${shut.status}`);
      }
      const portal = await rest(webToken, `/v1/orgs/${orgId}/billing/portal`, { method: "POST" });
      expect(portal.status === 409, `Stripe's page gave ${portal.status}`);
    } finally {
      // Leave nothing in the sandbox: end each Checkout that is still open and delete the test customer.
      note();
      const left = [];
      for (const id of sessions) {
        const now = await stripe("GET", `checkout/sessions/${id}`);
        if (now.status !== "open") continue;
        const ended = await stripe("POST", `checkout/sessions/${id}/expire`);
        if (ended.status !== "expired") left.push("a Checkout");
      }
      if (customer && (await stripe("DELETE", `customers/${customer}`)).deleted !== true) left.push("the customer");
      expect(left.length === 0, `left in the Stripe sandbox: ${left.join(", ")}`);
    }
  });

  await step("billing: a card that had a free trial gets no second one and is charged at once; then the Owner changes the plan for the amount Stripe showed, and undoes a change that waits; then a dispute makes the workspace read-only until it closes; the Owner gets an email for the change and for the dispute", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "sandbox only" };
    const key = aws("secretsmanager", "get-secret-value", "--secret-id", "STRIPE_PAPA_SANDBOX_SECRET_KEY").SecretString.trim();
    expect(key.startsWith("sk_test_"), "the key is not a sandbox key");
    const stripe = async (method, path, form) => {
      const res = await billingFetch(`https://api.stripe.com/v1/${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
        body: form ? new URLSearchParams(form).toString() : undefined,
      });
      expect(res.ok, `Stripe ${method} returned ${res.status}`);
      return { ...(await res.json()), http: res.status };
    };
    const request = (path, init) => rest(webToken, `/v1/orgs/${orgId}${path}`, init, billingFetch);
    const state = async () => {
      const res = await request("/billing");
      expect(res.status === 200, `billing state returned ${res.status}`);
      return res.json();
    };
    let customer;
    try {
      // The note that names the workspace is the one Checkout puts on a customer: a dispute is matched by it.
      customer = (await stripe("POST", "customers", { name: "Papa. live test", "metadata[papa_e2e]": "trial card", "metadata[papa_org_id]": orgId })).id;
      expect(customer, "Stripe made no customer");
      // Stripe's own test card. Its fingerprint is the same on every customer of this sandbox.
      const card = await stripe("POST", "payment_methods/pm_card_visa/attach", { customer });
      const fingerprint = card.card?.fingerprint;
      expect(card.http === 200 && fingerprint, `the test card gave ${card.http}`);
      // The card had its trial: after the first run that is a real row, and before it this row says so.
      const hash = sha256(`papa.trial_card:${fingerprint}`);
      inDb(
        "app.stripe_webhook",
        "on",
        "INSERT INTO trial_cards (subscription_id, card_hash, org_id, repeat) VALUES ('sub_e2ecard', :hash, :org::uuid, false) ON CONFLICT DO NOTHING",
        // Another workspace than this run's: the rule is per card, across workspaces.
        [["hash", hash], ["org", randomUUID()]],
      );
      const price = (await stripe("GET", "prices?lookup_keys[]=papa_solo_monthly_usd&active=true")).data?.[0];
      expect(price?.unit_amount === 4900 && price.currency === "usd", "the Solo price is not US$49");
      // A new 30-day trial of Solo for this run's workspace, with that card. Stripe then tells a11-dev.
      const made = await stripe("POST", "subscriptions", {
        customer,
        "items[0][price]": price.id,
        trial_period_days: "30",
        default_payment_method: card.id,
        "metadata[papa_org_id]": orgId,
      });
      expect(made.http === 200 && made.status === "trialing", `the trial gave ${made.http} ${made.status}`);
      let plan = null;
      const until = Date.now() + 90_000;
      while (Date.now() < until && plan?.status !== "active") {
        await new Promise((r) => setTimeout(r, 3000));
        plan = (await state()).billing;
      }
      expect(plan?.status === "active" && plan.plan === "solo", `the plan is ${plan?.status ?? "not there"} after 90 seconds`);
      // Stripe's message brought the plan: the workspace is open, and stays open for the rest of this test.
      if (lockOn) expect((await state()).locked === false, "a workspace with a paid plan is locked");
      // Stripe itself: the trial is over and the first month is paid.
      const now = await stripe("GET", `subscriptions/${made.id}?expand[]=latest_invoice`);
      expect(now.status === "active" && now.trial_end <= Math.floor(Date.now() / 1000), `at Stripe the subscription is ${now.status}`);
      expect(now.latest_invoice?.status === "paid" && now.latest_invoice.amount_paid >= 4900, `the first month is ${now.latest_invoice?.status}, ${now.latest_invoice?.amount_paid}`);
      const kept = inDb("app.stripe_webhook", "on", "SELECT repeat, org_id::text FROM trial_cards WHERE subscription_id = :sub AND card_hash = :hash", [["sub", made.id], ["hash", hash]]);
      expect(kept.length === 1 && kept[0][0].booleanValue === true && kept[0][1].stringValue === orgId, "the repeat is not flagged for the owner");

      // The Owner changes the plan. Each amount comes from Stripe, and the change is made for the amount shown.
      const ask = async (path, body) => {
        const res = await request(`/billing/change${path}`, { method: "POST", body: JSON.stringify(body ?? {}) });
        return { ...(await res.json()), http: res.status };
      };
      const lines = async () => {
        const at = await stripe("GET", `subscriptions/${made.id}?expand[]=latest_invoice`);
        return { at, items: at.items.data.map((i) => `${i.price.lookup_key} x${i.quantity}`).sort().join(", ") };
      };
      const none = await billingFetch(`${API}/v1/orgs/${orgId}/billing/change/preview`, { method: "POST", body: '{"plan":"team","extraBrands":1}' });
      expect(none.status === 401, `a preview with no sign-in gave ${none.status}`);
      const more = { plan: "team", extraBrands: 1 };
      const seen = await ask("/preview", more);
      expect(seen.http === 200 && seen.when === "now" && seen.amount > 0 && seen.currency === "usd", `the preview of more gave ${seen.http} ${seen.error ?? seen.when}`);
      expect(typeof seen.paymentMethodToken === "string" && seen.paymentMethodToken.length > 0, "the upgrade preview has no payment method token");
      expect(typeof seen.subtotal === "number", "the upgrade preview has no numeric subtotal");
      expect(typeof seen.tax === "number", "the upgrade preview has no numeric tax");
      const upgrade = { ...more, when: seen.when, amount: seen.amount, prorationDate: seen.prorationDate, paymentMethodToken: seen.paymentMethodToken };
      const wrong = await ask("", { ...upgrade, amount: seen.amount - 1 });
      expect(wrong.http === 409 && wrong.error === "amount_changed", `another amount than the one shown gave ${wrong.http} ${wrong.error}`);
      const changed = await ask("", upgrade);
      expect(changed.http === 200 && changed.billing?.plan === "team" && changed.billing.extraBrands === 1, `more gave ${changed.http} ${changed.error ?? changed.billing?.plan}`);
      expect(!/cus_|sub_|si_/.test(JSON.stringify(changed)), "the answer names a Stripe id");
      const after = await lines();
      expect(after.items === "papa_extra_brand_monthly_usd x1, papa_team_monthly_usd x1", `at Stripe the plan is ${after.items}`);
      expect(after.at.latest_invoice.status === "paid" && after.at.latest_invoice.amount_paid === seen.amount, `Stripe charged ${after.at.latest_invoice.amount_paid}, the Owner saw ${seen.amount}`);
      // Less waits for the end of the paid month, and can be undone.
      const less = { plan: "team", extraBrands: 0 };
      const next = await ask("/preview", less);
      // Team alone for a month, in US dollars. Stripe adds the tax of the test customer's place, so the sum is a
      // range: under the price of Team with one extra brand, which is what a wrong change would cost.
      expect(next.http === 200 && next.when === "period_end" && next.currency === "usd" && next.amount >= 12900 && next.amount < 12900 + 2500, `the preview of less gave ${next.http} ${next.error ?? next.when} ${next.amount} ${next.currency}`);
      const waits = await ask("", { ...less, when: next.when, amount: next.amount, prorationDate: next.prorationDate, at: next.at });
      expect(waits.http === 200 && waits.billing?.extraBrands === 1 && waits.billing.pending?.extraBrands === 0 && waits.billing.pending.at === next.at, `less gave ${waits.http} ${waits.error ?? JSON.stringify(waits.billing?.pending)}`);
      const scheduled = await lines();
      expect(scheduled.at.schedule && scheduled.items === after.items, "at Stripe nothing waits, or the plan changed at once");
      // Stripe's own next invoice is the amount the Owner saw.
      const upcoming = await stripe("POST", "invoices/create_preview", { subscription: made.id });
      expect(upcoming.amount_due === next.amount && upcoming.currency === "usd", `Stripe's next invoice is ${upcoming.amount_due} ${upcoming.currency}, the Owner saw ${next.amount}`);
      const second = await ask("/preview", { plan: "agency", extraBrands: 1 });
      expect(second.http === 409 && second.error === "pending_change", `a change on top of one that waits gave ${second.http} ${second.error}`);
      const undone = await ask("/undo");
      expect(undone.http === 200 && undone.billing?.pending === null, `the undo gave ${undone.http} ${undone.error ?? ""}`);
      expect((await lines()).at.schedule === null, "at Stripe the change still waits");

      // The emails about the plan. Each is owed in the same unit as Stripe's message and sent right after it.
      const planMailOf = async (kind, subject, parts) => {
        const row = () => inDb("app.org_id", orgId, "SELECT COALESCE(sent_at::text, '') FROM plan_mail WHERE org_id = :org::uuid AND kind = :kind", [["org", orgId], ["kind", kind]]).map((r) => r[0].stringValue);
        let rows = row();
        for (const until = Date.now() + 90_000; Date.now() < until && !(rows.length === 1 && rows[0] !== ""); rows = row()) await new Promise((r) => setTimeout(r, 3000));
        expect(rows.length === 1 && rows[0] !== "", `the "${kind}" email: ${rows.length} owed, ${rows.filter(Boolean).length} sent`);
        const mail = await inbox.next(email, PAPA_SENDER, (s) => s === subject, 180);
        if (inbox.mode !== "agentmail") return inbox.fellBack(`"${kind}" email`);
        expect(mail, `the "${kind}" email did not reach the Owner's mailbox in 180 seconds${inbox.lastFault ? ` (the mailbox service: ${inbox.lastFault})` : ""}`);
        expect([...parts, new URL(outputs.WebPublicUrl ?? WEB).origin].every((part) => mail.text.includes(part)), `the "${kind}" email lacks a fact or the link to the app`);
        inbox.fromMail(`"${kind}" email`);
      };
      await planMailOf("plan_changed", "Your Papa. plan has changed", ["Team plan with 1 extra brand: US$154 a month"]);
      // This card had a trial before, so the trial ended at once: no "trial started" email is owed.
      expect(inDb("app.org_id", orgId, "SELECT 1 FROM plan_mail WHERE org_id = :org::uuid AND kind = 'trial_started'", [["org", orgId]]).length === 0, "a trial that was ended at once owed a \"trial started\" email");
      // Flexible billing / Customer Portal cancels via `cancel_at` with `cancel_at_period_end: false`:
      // verify Papa. saves `cancel_at_period_end = true` and emails the Owner, then restore the subscription.
      const beforeCancel = await stripe("GET", `subscriptions/${made.id}`);
      const cancelAt = beforeCancel.items?.data?.[0]?.current_period_end;
      expect(beforeCancel.http === 200 && typeof cancelAt === "number", "could not read subscription period end for cancel_at check");
      expect((await stripe("POST", `subscriptions/${made.id}`, { cancel_at: String(cancelAt) })).http === 200, "could not set cancel_at at Stripe");
      let canceledFlag = "";
      for (const until = Date.now() + 90_000; Date.now() < until && canceledFlag !== "true"; ) {
        canceledFlag = inDb("app.org_id", orgId, "SELECT cancel_at_period_end::text FROM org_billing WHERE org_id = :org::uuid", [["org", orgId]])[0]?.[0]?.stringValue ?? "";
        if (canceledFlag !== "true") await new Promise((r) => setTimeout(r, 3000));
      }
      expect(canceledFlag === "true", `Stripe cancel_at did not set cancel_at_period_end = true (got "${canceledFlag}")`);
      const endsOn = new Date(cancelAt * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
      await planMailOf("plan_canceled", "Your Papa. plan is set to end", [`set to end on ${endsOn}.`, "It will not renew after that date.", "Any overdue invoices still need to be paid."]);
      expect((await stripe("POST", `subscriptions/${made.id}`, { cancel_at: "" })).http === 200, "could not clear cancel_at at Stripe");
      for (const until = Date.now() + 90_000; Date.now() < until && canceledFlag !== "false"; ) {
        canceledFlag = inDb("app.org_id", orgId, "SELECT cancel_at_period_end::text FROM org_billing WHERE org_id = :org::uuid", [["org", orgId]])[0]?.[0]?.stringValue ?? "";
        if (canceledFlag !== "false") await new Promise((r) => setTimeout(r, 3000));
      }
      expect(canceledFlag === "false", `clearing cancel_at did not reset cancel_at_period_end = false (got "${canceledFlag}")`);
      // An enabled hourly schedule asks the API function for these emails, and the function takes that event
      // without a fault. Nothing is owed by now, so this proves the schedule and not a second try.
      const fn = outputs.ApiFunctionName;
      const fnArn = aws("lambda", "get-function-configuration", "--function-name", fn).FunctionArn;
      const asks = (aws("events", "list-rule-names-by-target", "--target-arn", fnArn).RuleNames ?? []).filter((name) => {
        const rule = aws("events", "describe-rule", "--name", name);
        const input = aws("events", "list-targets-by-rule", "--rule", name).Targets?.find((target) => target.Arn === fnArn)?.Input;
        const expectedState = STACK === "PapaDevStack" ? "DISABLED" : "ENABLED";
        return rule.State === expectedState && rule.ScheduleExpression === "cron(2 * * * ? *)" && Boolean(input) && JSON.parse(input).planMail === true;
      });
      expect(asks.length === 1, `${asks.length} hourly rule(s) ask the function for the emails about a plan`);
      const out = path.join(tmpdir(), `papa-e2e-plan-mail-${process.pid}.json`);
      try {
        const res = aws("lambda", "invoke", "--function-name", fn, "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify({ planMail: true, force: true }), out);
        expect(!res.FunctionError, `the step for the emails about a plan failed: ${res.FunctionError}`);
      } finally {
        rmSync(out, { force: true });
      }

      // The check against Stripe. The plan on record is made wrong by hand; the check of this one workspace
      // reads Stripe and puts it right, and a second check changes nothing. The check of one workspace logs
      // another word than the hourly run, so this sets off no alarm. An enabled hourly rule asks for the run.
      const planFn = outputs.PlanCheckFunctionName;
      const planArn = aws("lambda", "get-function-configuration", "--function-name", planFn).FunctionArn;
      const checks = (aws("events", "list-rule-names-by-target", "--target-arn", planArn).RuleNames ?? []).filter((name) => {
        const rule = aws("events", "describe-rule", "--name", name);
        const input = aws("events", "list-targets-by-rule", "--rule", name).Targets?.find((target) => target.Arn === planArn)?.Input;
        const expectedState = STACK === "PapaDevStack" ? "DISABLED" : "ENABLED";
        return rule.State === expectedState && rule.ScheduleExpression === "cron(0 * * * ? *)" && Boolean(input) && JSON.parse(input).planCheck === true;
      });
      expect(checks.length === 1, `${checks.length} hourly rule(s) ask the function for the check against Stripe`);
      const planNow = () =>
        inDb("app.org_id", orgId, "SELECT cancel_at_period_end::text, COALESCE(plan_checked_at::text, ''), updated_at::text FROM org_billing WHERE org_id = :org::uuid", [["org", orgId]])[0].map((f) => f.stringValue);
      const checkPlan = (payload = { planCheck: true, only: orgId }) => {
        const file = path.join(tmpdir(), `papa-e2e-plan-check-${process.pid}.json`);
        try {
          const res = aws("lambda", "invoke", "--function-name", planFn, "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify(payload), file);
          expect(!res.FunctionError, `the check against Stripe failed: ${res.FunctionError}`);
        } finally {
          rmSync(file, { force: true });
        }
      };
      const right = planNow();
      const atStripe = await stripe("GET", `subscriptions/${made.id}`);
      expect(atStripe.http === 200 && String(atStripe.cancel_at_period_end) === right[0], `before the check Stripe has ends ${atStripe.cancel_at_period_end} and Papa. ${right[0]}`);
      inDb("app.org_id", orgId, "UPDATE org_billing SET cancel_at_period_end = NOT cancel_at_period_end WHERE org_id = :org::uuid", [["org", orgId]]);
      checkPlan();
      const corrected = planNow();
      expect(corrected[0] === String(atStripe.cancel_at_period_end) && corrected[1] !== "" && corrected[2] !== right[2], `after the check the plan reads ends ${corrected[0]} (Stripe has ${atStripe.cancel_at_period_end}), checked "${corrected[1]}"`);
      checkPlan();
      const again = planNow();
      expect(again[2] === corrected[2] && again[1] !== corrected[1], `a second check wrote a plan that was right, or did not finish (checked "${corrected[1]}" then "${again[1]}")`);
      // The hourly run. The plan is right, so nothing is corrected and no alarm goes off; it is made to look
      // not checked and not just written, and the run must find it by its own list and mark it.
      inDb("app.org_id", orgId, "UPDATE org_billing SET plan_checked_at = NULL, updated_at = now() - interval '2 hours' WHERE org_id = :org::uuid", [["org", orgId]]);
      checkPlan({ planCheck: true, force: true });
      const hourly = planNow();
      expect(hourly[1] !== "" && hourly[0] === again[0], `the hourly run left the plan checked "${hourly[1]}", ends ${hourly[0]}`);

      // A dispute. Stripe's test card for one: the bank takes a payment of this customer back at once. The
      // workspace is read-only while it is open, with its plan still on, and open again when Stripe closes it.
      if (lockOn) {
        const waitFor = async (want, seconds) => {
          let now = await state();
          for (const until = Date.now() + seconds * 1000; Date.now() < until && now.disputed !== want; now = await state()) await new Promise((r) => setTimeout(r, 3000));
          return now;
        };
        const disputeCard = await stripe("POST", "payment_methods/pm_card_createDispute/attach", { customer });
        expect(disputeCard.http === 200, `the dispute card gave ${disputeCard.http}`);
        const paid = await stripe("POST", "payment_intents", { customer, amount: "100", currency: "usd", payment_method: disputeCard.id, confirm: "true", off_session: "true" });
        expect(paid.http === 200 && paid.status === "succeeded", `the payment to dispute gave ${paid.http} ${paid.status}`);
        const during = await waitFor(true, 90);
        expect(during.disputed === true && during.readOnly === true && during.locked === false && during.billing?.status === "active", `after 90 seconds a dispute reads disputed ${during.disputed}, readOnly ${during.readOnly}, plan ${during.billing?.status}`);
        const refused = await request("/brands", { method: "POST", body: JSON.stringify({ name: "E2E dispute", slug: `e2e-dispute-${Date.now()}` }) });
        expect(refused.status === 402 && (await refused.json()).error === "payment_disputed", `a new brand in a disputed workspace -> ${refused.status}`);
        await planMailOf("dispute_opened", "A payment for Papa. is in dispute", ["is in dispute", "read-only"]);
        expect((await request("/brands")).status === 200, "a disputed workspace could not read its brands");
        // Stripe's test words for evidence that wins: the dispute closes.
        const dispute = (await stripe("GET", `disputes?payment_intent=${paid.id}`)).data?.[0];
        expect(dispute?.id, "Stripe shows no dispute for the payment");
        const answered = await stripe("POST", `disputes/${dispute.id}`, { "evidence[uncategorized_text]": "winning_evidence", submit: "true" });
        expect(answered.http === 200, `the evidence gave ${answered.http}`);
        const after = await waitFor(false, 180);
        expect(after.disputed === false && after.readOnly === false, `180 seconds after the dispute closed the workspace reads disputed ${after.disputed}, readOnly ${after.readOnly}`);
      }
    } finally {
      // Leave nothing in the sandbox: deleting the customer ends its subscription.
      // A dispute that a failed check left open could not be matched once its customer is gone: the row is
      // cleared here, so the steps after this one can write.
      if (customer) {
        try {
          expect((await stripe("DELETE", `customers/${customer}`)).deleted === true, "left in the Stripe sandbox: the customer");
        } finally {
          inDb("app.org_id", orgId, "UPDATE org_billing SET open_disputes = '{}' WHERE org_id = :org::uuid", [["org", orgId]]);
        }
      }
    }
  });

  await step("billing: on day 3 of a free trial a workspace with no image gets one email, and a second run sends none", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "sandbox only" };
    const fn = outputs.ApiFunctionName;
    const fnArn = aws("lambda", "get-function-configuration", "--function-name", fn).FunctionArn;
    // An enabled daily schedule asks the API function for this email.
    const asks = (aws("events", "list-rule-names-by-target", "--target-arn", fnArn).RuleNames ?? []).filter((name) => {
      const rule = aws("events", "describe-rule", "--name", name);
      const input = aws("events", "list-targets-by-rule", "--rule", name).Targets?.find((target) => target.Arn === fnArn)?.Input;
      const expectedState = STACK === "PapaDevStack" ? "DISABLED" : "ENABLED";
      return rule.State === expectedState && rule.ScheduleExpression === "cron(2 18 * * ? *)" && Boolean(input) && JSON.parse(input).trialMail === true;
    });
    expect(asks.length === 1, `${asks.length} daily rule(s) ask the function for the day-3 email`);
    const run = () => {
      const out = path.join(tmpdir(), `papa-e2e-trial-mail-${process.pid}.json`);
      try {
        const res = aws("lambda", "invoke", "--function-name", fn, "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify({ trialMail: true }), out);
        expect(!res.FunctionError, `the day-3 email step failed: ${res.FunctionError}`);
      } finally {
        rmSync(out, { force: true });
      }
    };
    const asOrg = (statement, more = []) => inDb("app.org_id", orgId, statement, [["org", orgId], ...more]);
    const row = () => asOrg("SELECT status, COALESCE(trial_end::text, ''), COALESCE(first_drafts_mail_at::text, '') FROM org_billing WHERE org_id = :org::uuid")[0]?.map((f) => f.stringValue);
    // The step before ended this workspace's plan at Stripe. Wait for that message, so it cannot land in the middle.
    let before = row();
    const until = Date.now() + 60_000;
    while (Date.now() < until && before?.[0] !== "canceled") {
      await new Promise((r) => setTimeout(r, 3000));
      before = row();
    }
    expect(before?.[0] === "canceled", `the workspace's plan reads ${before?.[0]}, not "canceled"`);
    const hasImage = asOrg("SELECT 1 FROM creatives WHERE org_id = :org::uuid AND media_key IS NOT NULL LIMIT 1").length > 0;
    const subject = "Your first drafts on Papa. are 3 steps away";
    try {
      // Day 2: the trial has 28 days left. No email yet.
      asOrg("UPDATE org_billing SET status = 'trialing', trial_end = now() + interval '28 days', first_drafts_mail_at = NULL WHERE org_id = :org::uuid");
      run();
      expect(row()[2] === "", "the email was taken on day 2 of the trial");
      // Day 4: 26 days left.
      asOrg("UPDATE org_billing SET trial_end = now() + interval '26 days' WHERE org_id = :org::uuid");
      run();
      const taken = row()[2];
      if (hasImage) {
        expect(taken === "", "a workspace that has made an image got the day-3 email");
        return;
      }
      expect(taken !== "", "the email was not taken for the workspace on day 4 of its trial");
      // No code in the database can stand in for this mail, so it gets twice the usual wait.
      const mail = await inbox.next(email, PAPA_SENDER, (s) => s === subject, 180);
      if (inbox.mode === "agentmail") {
        expect(mail, `the day-3 email did not reach the Owner's mailbox in 180 seconds${inbox.lastFault ? ` (the mailbox service: ${inbox.lastFault})` : ""}`);
        expect(
          ["1. Add your fal.ai key.", "2. Add a brand.", "3. Make your first drafts.", new URL(outputs.WebPublicUrl ?? WEB).origin].every((part) => mail.text.includes(part)),
          "the day-3 email lacks a step or the link to the app",
        );
        inbox.fromMail("day-3 email");
      } else inbox.fellBack("day-3 email");
      // A second run takes nothing and sends nothing: the moment it was taken does not change.
      run();
      expect(row()[2] === taken, "a second run took the email again");
    } finally {
      asOrg(
        "UPDATE org_billing SET status = :status, trial_end = NULLIF(:trialEnd, '')::timestamptz, first_drafts_mail_at = NULL WHERE org_id = :org::uuid",
        [["status", before[0]], ["trialEnd", before[1]]],
      );
    }
  });

  await step("billing: the Owner gets an email 3 days before the first charge of a trial, and one 2 days before an open payment makes the workspace read-only, each once", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "sandbox only" };
    const fn = outputs.ApiFunctionName;
    const run = () => {
      const out = path.join(tmpdir(), `papa-e2e-plan-date-mail-${process.pid}.json`);
      try {
        const res = aws("lambda", "invoke", "--function-name", fn, "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify({ planMail: true, force: true }), out);
        expect(!res.FunctionError, `the hourly step for the emails about a plan failed: ${res.FunctionError}`);
      } finally {
        rmSync(out, { force: true });
      }
    };
    const asOrg = (statement, more = []) => inDb("app.org_id", orgId, statement, [["org", orgId], ...more]);
    const before = asOrg("SELECT status, COALESCE(trial_end::text, ''), cancel_at_period_end::text FROM org_billing WHERE org_id = :org::uuid")[0]?.map((f) => f.stringValue);
    expect(before, "the workspace has no plan on record");
    const rows = (kind) => asOrg("SELECT COALESCE(sent_at::text, '') FROM plan_mail WHERE org_id = :org::uuid AND kind = :kind", [["kind", kind]]).map((r) => r[0].stringValue);
    const read = async (kind, subject, parts) => {
      expect(rows(kind).length === 1 && rows(kind)[0] !== "", `the "${kind}" email: ${rows(kind).length} owed, ${rows(kind).filter(Boolean).length} sent`);
      const mail = await inbox.next(email, PAPA_SENDER, (s) => subject(s), 180);
      if (inbox.mode !== "agentmail") return inbox.fellBack(`"${kind}" email`);
      expect(mail, `the "${kind}" email did not reach the Owner's mailbox in 180 seconds${inbox.lastFault ? ` (the mailbox service: ${inbox.lastFault})` : ""}`);
      expect([...parts, new URL(outputs.WebPublicUrl ?? WEB).origin].every((part) => mail.text.includes(part)), `the "${kind}" email lacks a fact or the link to the app`);
      inbox.fromMail(`"${kind}" email`);
    };
    try {
      // A trial with 4 days left owes nothing; with 2 days left it owes the email, and a second run owes no second.
      asOrg("UPDATE org_billing SET status = 'trialing', cancel_at_period_end = false, trial_end = now() + interval '4 days' WHERE org_id = :org::uuid");
      run();
      expect(rows("charge_soon").length === 0, "a trial with 4 days left owed the email before the first charge");
      asOrg("UPDATE org_billing SET trial_end = now() + interval '2 days' WHERE org_id = :org::uuid");
      run();
      run();
      await read("charge_soon", (s) => s.startsWith("Your free trial on Papa. ends on "), ["plus tax where it applies", "cancel before that day"]);
      // An open payment. Papa. counts from the moment the newest "payment failed" email was owed: 4 days owe
      // nothing, 6 days the email. The row stays; the clean-up removes it with the workspace.
      asOrg("INSERT INTO plan_mail (org_id, kind, key, facts, created_at, sent_at) VALUES (:org::uuid, 'payment_failed', 'payment_failed:e2e', '{}'::jsonb, now() + interval '1 minute' - interval '4 days', now()) ON CONFLICT (org_id, key) DO UPDATE SET created_at = EXCLUDED.created_at");
      asOrg("UPDATE org_billing SET status = 'past_due', trial_end = NULL WHERE org_id = :org::uuid");
      run();
      expect(rows("read_only_soon").length === 0, "an open payment of 4 days owed the email before read-only");
      asOrg("UPDATE plan_mail SET created_at = now() - interval '6 days' WHERE org_id = :org::uuid AND key = 'payment_failed:e2e'");
      run();
      run();
      await read("read_only_soon", (s) => s.startsWith("Your Papa. workspace becomes read-only on "), ["If it is not paid by ", "the workspace becomes read-only"]);
    } finally {
      asOrg(
        "UPDATE org_billing SET status = :status, trial_end = NULLIF(:trialEnd, '')::timestamptz, cancel_at_period_end = :ends::boolean WHERE org_id = :org::uuid",
        [["status", before[0]], ["trialEnd", before[1]], ["ends", before[2]]],
      );
    }
  });

  await step("billing: a read-only workspace is kept 90 days: its Owner gets an email on day 60 and day 83, a dispute stops the days, and after day 90 it is deleted and can be restored", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "sandbox only" };
    const fn = outputs.ApiFunctionName;
    const fnArn = aws("lambda", "get-function-configuration", "--function-name", fn).FunctionArn;
    const asks = (aws("events", "list-rule-names-by-target", "--target-arn", fnArn).RuleNames ?? []).filter((name) => {
      const rule = aws("events", "describe-rule", "--name", name);
      const input = aws("events", "list-targets-by-rule", "--rule", name).Targets?.find((target) => target.Arn === fnArn)?.Input;
      const expectedState = STACK === "PapaDevStack" ? "DISABLED" : "ENABLED";
      return rule.State === expectedState && rule.ScheduleExpression === "cron(2 18 * * ? *)" && Boolean(input) && JSON.parse(input).readOnlyKeep === true;
    });
    expect(asks.length === 1, `${asks.length} daily rule(s) ask the function for the 90 days of a read-only workspace`);
    const run = () => {
      const out = path.join(tmpdir(), `papa-e2e-read-only-keep-${process.pid}.json`);
      try {
        const res = aws("lambda", "invoke", "--function-name", fn, "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify({ readOnlyKeep: true }), out);
        expect(!res.FunctionError, `the daily step for read-only workspaces failed: ${res.FunctionError}`);
      } finally {
        rmSync(out, { force: true });
      }
    };
    const asOrg = (statement, more = []) => inDb("app.org_id", orgId, statement, [["org", orgId], ...more]);
    const row = () =>
      asOrg(
        "SELECT status, COALESCE(read_only_since::text, ''), COALESCE(read_only_first_mail_at::text, ''), COALESCE(read_only_last_mail_at::text, '') FROM org_billing WHERE org_id = :org::uuid",
      )[0]?.map((f) => f.stringValue);
    const before = row();
    if (before?.[0] !== "canceled") return { skipped: "needs the Stripe steps of this run" };
    const base = `/v1/orgs/${orgId}`;
    const billingNow = await rest(webToken, `${base}/billing`);
    expect(billingNow.status === 200, `the plan could not be read -> ${billingNow.status}`);
    if ((await billingNow.json()).house) return { skipped: "the workspace has a free plan" };
    const origin = new URL(outputs.WebPublicUrl ?? WEB).origin;
    const read = async (subject, what) => {
      const mail = await inbox.next(email, PAPA_SENDER, (s) => s.startsWith(subject), 180);
      if (inbox.mode !== "agentmail") return inbox.fellBack(what);
      expect(mail, `the ${what} did not reach the Owner's mailbox in 180 seconds${inbox.lastFault ? ` (the mailbox service: ${inbox.lastFault})` : ""}`);
      expect(["is read-only", "start a plan again in Settings", "restore it for 30 days", origin].every((part) => mail.text.includes(part)), `the ${what} lacks a line or the link to the app`);
      inbox.fromMail(what);
    };
    const since = (days) => asOrg(`UPDATE org_billing SET read_only_since = now() - interval '${Number(days)} days' WHERE org_id = :org::uuid`);
    let closed = false;
    try {
      // The first run starts the days; on day 59 nothing is sent.
      run();
      expect(row()[1] !== "", "the 90 days did not start for a workspace whose plan ended");
      since(59);
      run();
      expect(row()[2] === "", "an email was taken on day 59");
      // Day 61: the first email, once.
      since(61);
      run();
      const first = row()[2];
      expect(first !== "" && row()[3] === "", "the email of day 60 was not taken, or the last one was");
      await read("Your Papa. workspace will be deleted on ", "day-60 email");
      run();
      expect(row()[2] === first, "a second run took the email of day 60 again");
      // Day 84: the last email, once.
      since(84);
      run();
      const last = row()[3];
      expect(last !== "", "the email of day 83 was not taken");
      await read("Your Papa. workspace is deleted on ", "day-83 email");
      // Day 91, but the last email went out a moment ago: not deleted before 7 days after it.
      since(91);
      run();
      expect(row()[3] === last && (await rest(webToken, `${base}/brands`)).status === 200, "the workspace was deleted less than 7 days after its last email");
      // A dispute stops the days, and they start from the top when it closes.
      asOrg("UPDATE org_billing SET open_disputes = '{dp_e2e_keep}' WHERE org_id = :org::uuid");
      run();
      expect(row().slice(1).join("") === "", "the 90 days ran on while a payment was in dispute");
      asOrg("UPDATE org_billing SET open_disputes = '{}' WHERE org_id = :org::uuid");
      run();
      const again = row();
      expect(again[1] !== "" && again[2] === "" && again[3] === "", "the 90 days did not start from the top when the dispute closed");
      // Day 91, the last email 8 days ago: deleted as an Owner's delete, kept 30 days, and the Owner restores it.
      asOrg("UPDATE org_billing SET read_only_since = now() - interval '91 days', read_only_last_mail_at = now() - interval '8 days' WHERE org_id = :org::uuid");
      run();
      const lists = async () => (await rest(webToken, "/v1/orgs")).json();
      closed = Boolean((await lists()).closed?.some((o) => o.id === orgId));
      expect(closed, "a read-only workspace was not deleted after its 90 days");
      expect((await rest(webToken, `${base}/brands`)).status === 403, "a workspace deleted after its 90 days still answers");
      const back = await rest(webToken, `${base}/restore`, { method: "POST", body: "{}" });
      expect(back.status === 200, `the Owner could not restore it -> ${back.status}`);
      closed = false;
      expect(row().slice(1).join("") === "", "a restored workspace did not get new days");
    } finally {
      if (closed) await rest(webToken, `${base}/restore`, { method: "POST", body: "{}" }).catch(() => {});
      asOrg(
        "UPDATE org_billing SET status = :status, open_disputes = '{}', read_only_since = NULL, read_only_subscription_id = NULL, read_only_first_mail_at = NULL, read_only_last_mail_at = NULL WHERE org_id = :org::uuid",
        [["status", before[0]]],
      );
    }
  });

  // The read-only step below leaves the row of this run's ended plan reading "active", so the later steps can make
  // things. The free plan is refused beside a plan that is on, so the row reads "canceled" for as long as a step
  // holds the free plan.
  let statusUnderHouse = null;
  const houseOverStripe = (org, name, args) => {
    const sql = (statement, more = []) => inDb("app.org_id", org, statement, [["org", org], ...more]);
    const run = () => execFileSync("node", ["scripts/house-plan.mjs", "--org", org, ...args, "--name", name, "--apply"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const back = () => {
      if (statusUnderHouse === null) return;
      sql("UPDATE org_billing SET status = :status WHERE org_id = :org::uuid", [["status", statusUnderHouse]]);
      statusUnderHouse = null;
    };
    if (args[0] === "--remove") {
      try {
        return run();
      } finally {
        back();
      }
    }
    if (statusUnderHouse === null) {
      statusUnderHouse = sql("SELECT status FROM org_billing WHERE org_id = :org::uuid")[0]?.[0]?.stringValue ?? null;
      if (statusUnderHouse !== null) sql("UPDATE org_billing SET status = 'canceled' WHERE org_id = :org::uuid");
    }
    try {
      return run();
    } catch (err) {
      back();
      throw err;
    }
  };

  await step("billing: a workspace whose plan ended at Stripe is read-only: it reads, and a change is refused", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "sandbox only" };
    const base = `/v1/orgs/${orgId}`;
    const asOrg = (statement) => inDb("app.org_id", orgId, statement, [["org", orgId]]);
    const res = await rest(webToken, `${base}/billing`);
    expect(res.status === 200, `the plan -> ${res.status}`);
    const read = await res.json();
    if (read.billing?.status !== "canceled" || read.house) return { skipped: "needs the Stripe steps of this run" };
    try {
      expect(read.readOnly === true && read.locked === false, `the plan reads readOnly ${read.readOnly}, locked ${read.locked}`);
      expect((await rest(webToken, `${base}/brands`)).status === 200, "a read-only workspace could not read its brands");
      const refused = await rest(webToken, `${base}/brands`, { method: "POST", body: JSON.stringify({ name: "E2E read-only", slug: `e2e-read-only-${Date.now()}` }) });
      expect(refused.status === 402 && (await refused.json()).error === "plan_ended", `a new brand in a read-only workspace -> ${refused.status}`);
    } finally {
      // The steps after this one make things. The plan at Stripe is gone for good, so its row is set to a plan that is on.
      asOrg("UPDATE org_billing SET status = 'active', plan = 'agency' WHERE org_id = :org::uuid");
    }
    expect((await (await rest(webToken, `${base}/billing`)).json()).readOnly === false, "a plan that is on still reads read-only");
    return { refused: "plan_ended" };
  });

  await step("mcp: no token gets 401 with a resource-metadata challenge", async () => {
    const res = await mcp(null, null, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(res.status === 401, `status ${res.status}`);
    expect((res.headers.get("www-authenticate") ?? "").includes("resource_metadata="), "challenge header missing");
  });

  let issuer;
  let layer;
  await step("mcp: protected-resource metadata points at a reachable authorisation server", async () => {
    const meta = await (await fetch(`${API}/.well-known/oauth-protected-resource`)).json();
    expect(meta.resource === `${API}/mcp`, "resource mismatch");
    issuer = meta.authorization_servers?.[0];
    expect(issuer, "no authorisation server listed");
    // Papa. is the sign-in service an AI app sees: it sends the person on to the user pool and adds the issuer.
    expect(issuer === API, "the connector does not name Papa. as its sign-in service");
    const found = await fetch(`${issuer}/.well-known/oauth-authorization-server`);
    expect(found.status === 200, `oauth-authorization-server -> ${found.status}`);
    const conf = await found.json();
    expect(conf.issuer === API, "the issuer is not the address it was read from");
    expect(conf.authorization_response_iss_parameter_supported === true && conf.client_id_metadata_document_supported === true, "the fields ChatGPT and Devin look for are missing");
    expect(JSON.stringify(conf.token_endpoint_auth_methods_supported) === '["none"]' && JSON.stringify(conf.code_challenge_methods_supported) === '["S256"]', "token step settings differ");
    expect(conf.registration_endpoint === undefined, "open registration is on");
    layer = { authorize: conf.authorization_endpoint, token: conf.token_endpoint };
    return { issuer: "the API address", registration_endpoint: null, iss: true };
  });

  // What a real outside client does: code + PKCE in a browser, a loopback address for the redirect, no secret.
  // `via` is the sign-in layer of Papa.; without it the app talks to the user pool itself (the older path).
  // `approve` plays the person on the approval screen of the web app: "allow" (with the access), "deny", or nothing.
  const authorise = async ({ clientId, redirect, scope, resource, via, approve }) => {
    const at = via ?? { authorize: `${COGNITO}/oauth2/authorize`, token: `${COGNITO}/oauth2/token` };
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const state = b64url(randomBytes(8));
    let callback;
    // Keep only the first redirect with a state: the browser then asks the same server for /favicon.ico.
    const server = createServer((req, res) => {
      const hit = new URL(req.url, "http://localhost");
      if (!callback && hit.searchParams.has("state")) callback = hit;
      res.end("ok");
    });
    // No port in the address: take a free one, as an app with a loopback redirect does.
    await new Promise((resolve, reject) => server.once("error", reject).listen(Number(new URL(redirect).port), "127.0.0.1", resolve));
    if (!new URL(redirect).port) redirect = `http://localhost:${server.address().port}/callback`;
    const url = `${at.authorize}?${new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirect, scope,
      state, code_challenge: challenge, code_challenge_method: "S256", ...(resource ? { resource } : {}),
    })}`;
    const extPage = await context.newPage();
    try {
      await extPage.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
      let answered = false;
      let signedIn = false;
      for (let i = 0; i < 80 && !callback; i += 1) {
        if (!signedIn && isCognitoHost(new URL(extPage.url()).hostname) && await hostedUsername(extPage).isVisible()) {
          await fillHostedUi(extPage);
          signedIn = true;
        }
        // The approval screen: the request has left the address bar, and no client link is typed anywhere.
        if (approve && !answered) {
          // A new tab holds no session of the web app, so the screen asks for a sign-in first. The sign-in service
          // still knows the person: nothing to type.
          const signIn = extPage.getByRole("button", { name: "Sign in", exact: true });
          if ((await extPage.locator("h1").filter({ hasText: "wants to work in Papa." }).count()) && (await signIn.count())) await signIn.click();
          const allow = extPage.getByRole("button", { name: "Allow", exact: true });
          if (await allow.count()) {
            expect(!extPage.url().includes("request="), "the request stayed in the address bar");
            expect((await extPage.locator("h1").innerText()).startsWith(`Let ${approve.app} work in `), `the screen names ${await extPage.locator("h1").innerText()}`);
            if (approve.deny) await extPage.getByRole("button", { name: "Not now", exact: true }).click();
            else {
              await extPage.getByLabel(approve.access, { exact: false }).check();
              await allow.click();
            }
            answered = true;
          }
        }
        await extPage.waitForTimeout(500);
      }
      if (approve) expect(answered, "the approval screen did not show");
      expect(callback, `no redirect; the sign-in page says: ${(await extPage.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160)}`);
    } finally {
      await extPage.close();
      server.close();
    }
    expect(callback.searchParams.get("state") === state, "state mismatch");
    if (approve?.deny) {
      expect(callback.searchParams.get("error") === "access_denied" && callback.searchParams.get("iss") === API && !callback.searchParams.has("code"), "Not now did not refuse the app");
      return null;
    }
    expect(callback.searchParams.has("code"), `authorise -> ${callback.searchParams.get("error")}: ${callback.searchParams.get("error_description")}`);
    // The layer says who it is on the way back (RFC 9207). The user pool does not.
    if (via) expect(callback.searchParams.get("iss") === API, `issuer on the way back is ${callback.searchParams.get("iss")}`);
    const exchange = { grant_type: "authorization_code", client_id: clientId, code: callback.searchParams.get("code"), redirect_uri: redirect, code_verifier: verifier };
    if (via) {
      const wrong = await fetch(at.token, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...exchange, code_verifier: b64url(randomBytes(32)) }),
      });
      expect(wrong.status === 400 && (await wrong.json()).error === "invalid_grant", "a wrong code verifier was not refused");
    }
    const tokenRes = await fetch(at.token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: clientId, code: callback.searchParams.get("code"),
        redirect_uri: redirect, code_verifier: verifier,
      }),
    });
    expect(tokenRes.status === 200, `token endpoint -> ${tokenRes.status}`);
    const tokens = await tokenRes.json();
    if (via) {
      expect(tokens.id_token === undefined, "the layer handed out an ID token");
      const again = await fetch(at.token, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(exchange) });
      expect(again.status === 400, `a code worked twice (${again.status})`);
      const fresh = await fetch(at.token, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId, refresh_token: tokens.refresh_token }),
      });
      expect(fresh.status === 200 && jwtClaims((await fresh.json()).access_token).aud === `${API}/mcp`, `refresh -> ${fresh.status}`);
    }
    return tokens.access_token;
  };

  await step("mcp: outside client completes OAuth code + PKCE and gets its own token", async () => {
    extToken = await authorise({ clientId: extClientId, redirect: EXT_REDIRECT, scope: "openid email papa/org" });
    expect(jwtClaims(extToken).client_id === extClientId, "token is not for the outside client");
  });

  await step("mcp: outside client is refused before the owner connects it", async () => {
    const res = await mcp(extToken, orgId, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect(res.status === 403, `status ${res.status}`);
  });

  await step("api: outside client token cannot use the workspace REST API", async () => {
    const res = await rest(extToken, "/v1/orgs");
    expect(res.status === 401, `status ${res.status}`);
  });

  await step("web owner: connects the outside client with read-only access", async () => {
    const res = await rest(webToken, `/v1/orgs/${orgId}/agent-grants`, {
      method: "POST", body: JSON.stringify({ clientIdUrl: extClientId, scopeMode: "read_only" }),
    });
    expect(res.status === 201, `status ${res.status}`);
    grantId = (await res.json()).grant.id;
  });

  await step("mcp: connected client initialises and lists tools", async () => {
    const init = await mcp(extToken, orgId, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "papa-e2e", version: "1.0.0" } },
    });
    expect(init.status === 200 && init.json?.result?.serverInfo?.name === "papa", `initialize -> ${init.status}`);
    const tools = await mcp(extToken, orgId, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const names = (tools.json?.result?.tools ?? []).map((t) => t.name);
    expect(names.includes("brands_list"), "brands_list tool missing");
    return { protocolVersion: init.json.result.protocolVersion, tools: names.length };
  });

  await step("mcp: read-only client can read", async () => {
    const res = await mcp(extToken, orgId, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "brands_list", arguments: {} } });
    expect(res.status === 200 && res.json?.result && !res.json.result.isError, `brands_list -> ${res.status}`);
  });

  await step("mcp: a read-only client cannot write, and the refusal is a tool error", async () => {
    const res = await mcp(extToken, orgId, {
      jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "brand_create", arguments: { name: "E2E should not exist" } },
    });
    const refusal = res.json?.result;
    expect(!res.json?.error && refusal?.isError === true, "the refusal is not an isError tool result");
    expect(refusal.structuredContent?.error === "forbidden" && refusal.content?.[0]?.text === refusal.structuredContent.message, `refusal -> ${JSON.stringify(refusal).slice(0, 200)}`);
    const unknown = await mcp(extToken, orgId, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "no_such_tool", arguments: {} } });
    expect(unknown.json?.error?.code === -32602 && !unknown.json.result, "an unknown tool is not a protocol error");
    const brands = await mcp(extToken, orgId, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "brands_list", arguments: {} } });
    expect(!JSON.stringify(brands.json).includes("E2E should not exist"), "brand was created");
  });

  await step("mcp: client cannot reach another workspace", async () => {
    const res = await mcp(extToken, "00000000-0000-4000-8000-000000000000", { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} });
    expect(res.status === 403, `status ${res.status}`);
  });

  await step("web owner: revoke takes effect at once", async () => {
    const revoke = await rest(webToken, `/v1/orgs/${orgId}/agent-grants/${grantId}/revoke`, { method: "POST" });
    expect(revoke.status < 300, `revoke -> ${revoke.status}`);
    const res = await mcp(extToken, orgId, { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
    expect(res.status === 403, `status after revoke ${res.status}`);
  });

  // An AI app that registers itself: it names itself by the link of its own document, and nobody made it an app client.
  await step("mcp: an AI app that names itself by link signs in, waits for the Owner, then works with no workspace header", async () => {
    const conf = await (await fetch(`https://cognito-idp.${REGION}.amazonaws.com/${POOL}/.well-known/openid-configuration`)).json();
    expect(conf.client_id_metadata_document_supported === true, "the sign-in service does not announce self-registration");
    const meta = await (await fetch(`${API}/.well-known/oauth-protected-resource`)).json();
    const scope = meta.scopes_supported.join(" ");
    const token = await authorise({ clientId: SELF_REGISTERED_APP, redirect: "http://localhost/callback", scope, resource: meta.resource });
    const claims = jwtClaims(token);
    expect(claims.client_id === SELF_REGISTERED_APP, `token client is ${claims.client_id}`);
    expect(claims.aud === `${API}/mcp`, `token audience is ${claims.aud}`);
    const call = (org) => mcp(token, org, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "workspace_ping", arguments: {} } });
    expect((await call()).status === 403, "an app nobody connected was let in");
    const connect = await rest(webToken, `/v1/orgs/${orgId}/agent-grants`, {
      method: "POST", body: JSON.stringify({ clientIdUrl: SELF_REGISTERED_APP, scopeMode: "read_only" }),
    });
    expect(connect.status === 201, `connect -> ${connect.status}`);
    const res = await call();
    expect(res.status === 200, `after connect -> ${res.status}`);
    expect(JSON.parse(res.json.result.content[0].text).orgId === orgId, "the app did not land in the workspace that connected it");
    // A link that is not on the list is refused by the sign-in service itself.
    // Same request, only the link differs: the listed link is sent on to the sign-in page, the other is not.
    const ask = (clientId) => fetch(`${COGNITO}/oauth2/authorize?${new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: "http://localhost/callback",
      scope, state: "s", code_challenge: b64url(randomBytes(32)), code_challenge_method: "S256", resource: meta.resource,
    })}`, { redirect: "manual" });
    const toSignIn = (res) => res.status === 302 && new URL(res.headers.get("location"), COGNITO).pathname === "/login";
    expect(toSignIn(await ask(SELF_REGISTERED_APP)), "the listed link was not sent to the sign-in page");
    const stranger = await ask("https://example.com/oauth/client.json");
    expect(!toSignIn(stranger) && !(stranger.headers.get("location") ?? "").startsWith("http://localhost"), `a link that is not on the list was accepted (${stranger.status})`);
    const revoke = await rest(webToken, `/v1/orgs/${orgId}/agent-grants/${(await connect.json()).grant.id}/revoke`, { method: "POST" });
    expect(revoke.status < 300 && (await call()).status === 403, "revoke did not stop the app");
    return { client: SELF_REGISTERED_APP, audience: claims.aud };
  });

  // The same app through Papa.'s own sign-in layer, which is what the connector now names. ChatGPT and Devin need it:
  // they connect by themselves only when the sign-in service says who it is on the way back.
  await step("mcp: an AI app asks through Papa.'s sign-in layer, the Owner allows it on the approval screen, then it works", async () => {
    const meta = await (await fetch(`${API}/.well-known/oauth-protected-resource`)).json();
    const scope = meta.scopes_supported.join(" ");
    expect(layer, "the sign-in layer was not read from its metadata");
    const grantsOf = async () => (await (await rest(webToken, `/v1/orgs/${orgId}/agent-grants`)).json()).grants.filter((g) => g.status === "active" && g.clientIdUrl === SELF_REGISTERED_APP);
    const asApp = { clientId: SELF_REGISTERED_APP, redirect: "http://localhost/callback", scope, resource: meta.resource, via: layer };
    // "Not now" refuses the app and connects nothing.
    await authorise({ ...asApp, approve: { app: "Claude Code", deny: true } });
    expect((await grantsOf()).length === 0, "Not now connected the app");
    const token = await authorise({ ...asApp, approve: { app: "Claude Code", access: "Read only" } });
    const claims = jwtClaims(token);
    expect(claims.aud === `${API}/mcp`, `token audience is ${claims.aud}`);
    expect(claims.scope.split(" ").includes(`${API}/mcp/org`), `token scope is ${claims.scope}`);
    const call = () => mcp(token, undefined, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "workspace_ping", arguments: {} } });
    expect((await rest(token, "/v1/orgs")).status === 401, "an app token opened the workspace API");
    // Allow on the screen made the one record of the app, with the access the person chose. Nobody typed a link.
    const made = await grantsOf();
    expect(made.length === 1 && made[0].scopeMode === "read_only", `records after Allow: ${JSON.stringify(made.map((g) => g.scopeMode))}`);
    // An app token cannot allow an app, and a made-up request allows nothing.
    const sneak = await rest(token, `/v1/orgs/${orgId}/agent-grants/approve`, { method: "POST", body: JSON.stringify({ request: "x".repeat(40), scopeMode: "owner_equivalent" }) });
    expect(sneak.status === 401, `an app token reached the approval route (${sneak.status})`);
    const forged = await rest(webToken, `/v1/orgs/${orgId}/agent-grants/approve`, { method: "POST", body: JSON.stringify({ request: "x".repeat(40), scopeMode: "owner_equivalent" }) });
    expect(forged.status === 400, `a made-up request was not refused (${forged.status})`);
    const res = await call();
    expect(res.status === 200 && JSON.parse(res.json.result.content[0].text).orgId === orgId, `after connect -> ${res.status}`);
    // An app that is not on the list, and a return address that is not the app's own, get a refusal and no redirect.
    const ask = (params) => fetch(`${layer.authorize}?${new URLSearchParams({
      response_type: "code", client_id: SELF_REGISTERED_APP, redirect_uri: "http://localhost/callback", scope, state: "s",
      code_challenge: b64url(createHash("sha256").update("v").digest()), code_challenge_method: "S256", resource: meta.resource, ...params,
    })}`, { redirect: "manual" });
    for (const params of [{ client_id: "https://example.com/oauth/client.json" }, { redirect_uri: "https://example.com/callback" }]) {
      const refused = await ask(params);
      expect(refused.status === 400 && !refused.headers.get("location"), `not refused: ${JSON.stringify(params)} -> ${refused.status}`);
    }
    // A request for another address than the connector is answered at the app, with the issuer.
    const other = new URL((await ask({ resource: "https://example.com/mcp" })).headers.get("location"));
    expect(other.searchParams.get("error") === "invalid_target" && other.searchParams.get("iss") === API, "a token for another address was not refused");
    // Check each listed client up to the sign-in page. The loopback address is a parameter only.
    const listed = {};
    for (const [name, link, redirect] of [
      ["ChatGPT", "https://chatgpt.com/oauth/client.json", "https://chatgpt.com/connector_platform_oauth_redirect"],
      ["Codex", "https://chatgpt.com/oauth/codex/client.json", "http://127.0.0.1:49152/callback"],
      ["Grok Bot", "https://cursor.com/oauth/mcp-client.json", "https://www.cursor.com/bot/mcp/oauth/callback"],
      ["Meta Muse", `${API}/oauth/clients/muse.json`, "https://agent.meta.ai/api/hatch/oauth/callback"],
      ["Devin", "https://api.devin.ai/mcp/oauth/client-metadata.json", "https://api.devin.ai/mcp/oauth/document-callback"],
    ]) {
      const first = await ask({ client_id: link, redirect_uri: redirect });
      const screen = first.status === 302 ? new URL(first.headers.get("location")) : undefined;
      expect(screen?.pathname === "/connect" && screen.searchParams.has("request"), `${name} was not sent to the approval screen (${first.status})`);
      const shown = await (await fetch(`${API}/oauth/request?${screen.searchParams}`)).json();
      expect(shown.clientLink === link, `the approval screen is told ${JSON.stringify(shown)}`);
      const sent = await fetch(`${API}/oauth/continue?${screen.searchParams}`, { redirect: "manual", headers: { cookie: first.headers.getSetCookie()[0].split(";")[0] } });
      const to = sent.status === 302 ? new URL(sent.headers.get("location")) : undefined;
      expect(to?.origin === new URL(COGNITO).origin && to.pathname === "/oauth2/authorize", `${name} was not sent to the sign-in service (${sent.status})`);
      const page = await fetch(to, { redirect: "manual" });
      expect(page.status === 302 && new URL(page.headers.get("location"), COGNITO).pathname === "/login", `the sign-in service refused ${name} (${page.status})`);
      listed[name] = true;
    }
    const revoke = await rest(webToken, `/v1/orgs/${orgId}/agent-grants/${made[0].id}/revoke`, { method: "POST" });
    expect(revoke.status < 300 && (await call()).status === 403, "revoke did not stop the app");
    return { issuer: "sent", audience: "the connector", listed };
  });

  // Free steps: they make records only, so they run in every run.
  const post = async (path, body, method = "POST") => {
    const res = await rest(webToken, `/v1/orgs/${orgId}${path}`, { method, body: JSON.stringify(body ?? {}) });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };
  const get = async (path) => {
    const res = await rest(webToken, `/v1/orgs/${orgId}${path}`);
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  let brandId, productId, factId, campaignId;

  await step("make: brand, product and one verified fact", async () => {
    const brand = await post("/brands", { name: "E2E Test Brand", slug: `e2e-${Date.now()}` });
    expect(brand.status === 201, `brand -> ${brand.status}`);
    brandId = (brand.json.brand ?? brand.json).id;
    const product = await post("/products", { brandId, name: "E2E Cold Brew", slug: "e2e-cold-brew", productUrl: "https://example.com/cold-brew", summary: "Made-up test product." });
    expect(product.status === 201, `product -> ${product.status}`);
    productId = (product.json.product ?? product.json).id;
    const fact = await post(`/brands/${brandId}/facts`, { brandId, productId, claim: "Steeped for 18 hours.", sourceUrl: "https://example.com/cold-brew", sourceQuote: "Steeped for 18 hours.", verified: true });
    expect(fact.status === 201, `fact -> ${fact.status}`);
    factId = (fact.json.fact ?? fact.json).id;
  });

  await step("billing: a brand more than the plan has room for is refused, and the plan shows how many are in use", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "a11-dev only" };
    const read = await get("/billing");
    expect(read.status === 200 && read.json.brands, `the plan -> ${read.status}`);
    const before = read.json;
    // Taking the free plan away again would lock a workspace that Stripe knows nothing of.
    if (!before.billing || before.house) return { skipped: "needs the Stripe steps of this run" };
    const name = (await (await rest(webToken, "/v1/orgs")).json()).orgs.find((o) => (o.id ?? o.orgId) === orgId).name;
    const house = (...args) => houseOverStripe(orgId, name, args);
    const used = (await get("/brands")).json.brands.length;
    let given = false;
    try {
      // The free plan is read before Stripe's: its own number of brands is the one that counts.
      house("--plan", "agency", "--brands", String(used));
      given = true;
      const full = (await get("/billing")).json.brands;
      expect(full?.used === used && full.limit === used, `the plan shows ${JSON.stringify(full)} for ${used} brand(s)`);
      const over = await post("/brands", { name: "E2E One Too Many", slug: `e2e-over-${Date.now()}` });
      expect(over.status === 409 && over.json.error === "brand_limit" && over.json.limit === used, `a brand past the plan -> ${over.status} ${over.json.error}`);
      expect((await get("/brands")).json.brands.length === used, "a refused brand was written");
      house("--plan", "agency", "--brands", String(used + 1));
      // Two at one moment, with room for one: the database lets one through.
      const both = await Promise.all(["a", "b"].map((x) => post("/brands", { name: `E2E Room For One ${x}`, slug: `e2e-room-${x}-${Date.now()}` })));
      const room = both.filter((r) => r.status === 201);
      // Deleted first, so a fault here leaves no brand for the later steps.
      const gone = [];
      for (const r of room) gone.push((await post(`/brands/${(r.json.brand ?? r.json).id}`, undefined, "DELETE")).status);
      expect(room.length === 1 && both.some((r) => r.status === 409 && r.json.error === "brand_limit"), `two brands at one moment with room for one -> ${both.map((r) => r.status).join(" ")}`);
      expect(gone.every((status) => status === 200), `deleting the brand -> ${gone.join(" ")}`);
    } finally {
      if (given) houseOverStripe(orgId, name, ["--remove"]);
    }
    expect((await get("/billing")).json.house === null, "the free plan of this step was not taken away");
    return { refusedAt: used };
  });

  await step("billing: with more brands than the plan has room for nothing new is made, the Owner picks which stay, and a paused brand is kept and can be deleted", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "a11-dev only" };
    const read = await get("/billing");
    expect(read.status === 200 && read.json.brands, `the plan -> ${read.status}`);
    // Taking the free plan away again would lock a workspace that Stripe knows nothing of.
    if (!read.json.billing || read.json.house) return { skipped: "needs the Stripe steps of this run" };
    const kept = (await get("/brands")).json.brands;
    if (!kept.length) return { skipped: "needs a brand" };
    const name = (await (await rest(webToken, "/v1/orgs")).json()).orgs.find((o) => (o.id ?? o.orgId) === orgId).name;
    const house = (...args) => houseOverStripe(orgId, name, args);
    const used = kept.length;
    const font = (brand) => post(`/brands/${brand.id}`, { fontFamily: brand.fontFamily ?? null }, "PATCH");
    let given = false;
    let extra = null;
    // A brand that was let in though it had to be refused: deleted in the clean-up too.
    let wrong = null;
    const faults = [];
    const check = (ok, words) => ok || faults.push(words);
    try {
      house("--plan", "agency", "--brands", String(used + 1));
      given = true;
      const made = await post("/brands", { name: "E2E Not Kept", slug: `e2e-not-kept-${Date.now()}` });
      expect(made.status === 201, `a brand with room -> ${made.status}`);
      extra = made.json.brand ?? made.json;
      // The plan now has room for one fewer, as after a downgrade.
      house("--plan", "agency", "--brands", String(used));
      const over = (await get("/billing")).json.brands;
      check(over?.used === used + 1 && over.limit === used && over.paused === 0, `over the number the plan shows ${JSON.stringify(over)}`);
      const more = await post("/brands", { name: "E2E Over The Number", slug: `e2e-over-number-${Date.now()}` });
      check(more.status === 409 && more.json.error === "brand_limit", `a new brand over the number -> ${more.status} ${more.json.error}`);
      if (more.status === 201) wrong = more.json.brand ?? more.json;
      const held = await font(kept[0]);
      check(held.status === 409 && held.json.error === "brands_over_limit", `a change over the number -> ${held.status} ${held.json.error}`);
      const many = await post("/billing/brands", { open: [...kept.map((b) => b.id), extra.id] }, "PUT");
      check(many.status === 409 && many.json.error === "brand_limit", `a pick of too many -> ${many.status} ${many.json.error}`);
      const pick = await post("/billing/brands", { open: kept.map((b) => b.id) }, "PUT");
      check(pick.status === 200 && pick.json.brands?.used === used && pick.json.brands.paused === 1, `the pick -> ${pick.status} ${JSON.stringify(pick.json.brands)}`);
      const listed = (await get("/brands")).json.brands;
      check(listed.length === used + 1 && Boolean(listed.find((b) => b.id === extra.id)?.pausedAt), "the brand not kept is not there as paused");
      const paused = await font(extra);
      check(paused.status === 409 && paused.json.error === "brand_paused", `a change in a paused brand -> ${paused.status} ${paused.json.error}`);
      const open = await font(kept[0]);
      check(open.status === 200, `a change in a kept brand -> ${open.status}`);
      const acts = (await get("/audit")).json.events.map((e) => e.action);
      check(acts.includes("brand.pause"), "Activity does not name brand.pause");
    } finally {
      // The brand of this step goes first, so a fault leaves none for the later steps. A paused brand can be deleted.
      for (const brand of [extra, wrong]) {
        if (!brand) continue;
        const gone = await post(`/brands/${brand.id}`, undefined, "DELETE");
        check(gone.status === 200, `deleting the brand of this step -> ${gone.status}`);
      }
      if (given) houseOverStripe(orgId, name, ["--remove"]);
    }
    expect(faults.length === 0, faults.join("; "));
    const after = (await get("/billing")).json;
    expect(after.house === null, "the free plan of this step was not taken away");
    expect(after.brands?.paused === 0, `a paused brand is left: ${JSON.stringify(after.brands)}`);
    return { over: used + 1, kept: used, paused: 1 };
  });

  await step("make: a campaign names its market, and an archived campaign takes no brief", async () => {
    const unknown = await post("/campaigns", { brandId, productId, name: "E2E Summer", targetMarket: "FR" });
    expect(unknown.status === 400, `unknown market -> ${unknown.status}`);
    const wanted = { id: randomUUID(), brandId, productId, name: "E2E Summer", targetMarket: "SG" };
    const made = await post("/campaigns", wanted);
    expect(made.status === 201 && made.json.campaign?.targetMarket === "SG", `campaign -> ${made.status} ${JSON.stringify(made.json).slice(0, 200)}`);
    campaignId = made.json.campaign.id;
    // The same request again, as after a lost answer, makes no second campaign.
    const again = await post("/campaigns", wanted);
    expect(again.status === 201 && again.json.campaign?.id === campaignId, `same request again -> ${again.status}`);
    const count = (await get("/campaigns")).json.campaigns?.filter((c) => c.name === "E2E Summer").length;
    expect(count === 1, `the same request twice made ${count} campaigns`);
    const brief = { brandId, productId, treatment: "wild", title: "E2E archived", prompt: "A bottle on wet black stone", campaignId };
    let active;
    try {
      const archived = await post(`/campaigns/${campaignId}`, { status: "archived" }, "PATCH");
      expect(archived.json.campaign?.status === "archived", `archive -> ${archived.status}`);
      const refused = await post("/batches", brief);
      expect(refused.status === 404 && refused.json.error === "campaign_not_found", `brief in an archived campaign -> ${refused.status}`);
    } finally {
      // Always made active again, so a failure here does not show up as a failed brief later.
      active = await post(`/campaigns/${campaignId}`, { status: "active" }, "PATCH");
    }
    expect(active.json.campaign?.status === "active", `make active -> ${active.status}`);
    const listed = await get("/campaigns");
    expect(listed.json.campaigns?.some((c) => c.id === campaignId), "the campaign is not in the list");
  });

  // Asks the API function for the daily removal, as the schedule does. Set by the step that proves the schedule.
  let removal;

  // No image is needed: a decision is saved on a draft that has none yet.
  await step("review: a draft the team rejected, with its reason, is left off the client link", async () => {
    const brief = await post("/batches", { brandId, productId, campaignId, treatment: "wild", title: "E2E rejected draft", prompt: "A dark glass bottle of cold brew coffee on wet black stone." });
    expect(brief.status === 201, `brief -> ${brief.status}`);
    const [turnedDown, ...others] = brief.json.drafts;
    expect(others.length > 0, `the brief has ${brief.json.drafts.length} drafts`);
    const no = await post(`/creatives/${turnedDown.id}/approval`, { approvalState: "rejected", note: "E2E: looks AI-made.", rejectKinds: ["ai_look"] });
    expect(no.status === 200 && no.json.creative?.approvalState === "rejected", `reject -> ${no.status}`);
    const listed = (await get(`/creatives?batchId=${brief.json.batch.id}`)).json.creatives.find((c) => c.id === turnedDown.id);
    expect(listed?.approvalState === "rejected" && listed.approvalNote === "E2E: looks AI-made." && listed.rejectKinds?.[0] === "ai_look", "the list does not say rejected with its reason and its chip");
    const share = await post("/shares", { batchId: brief.json.batch.id, label: "E2E rejected draft", canApprove: false });
    expect(share.status === 201, `share -> ${share.status}`);
    try {
      const seen = JSON.parse(await (await fetch(`${API}${share.json.reviewPath}`)).text()).creatives.map((c) => c.id);
      expect(!seen.includes(turnedDown.id) && others.every((d) => seen.includes(d.id)), `the client link shows ${seen.length} ads, the rejected one ${seen.includes(turnedDown.id) ? "among them" : "not"}`);
    } finally {
      // The link is switched off even when a check above fails, so no test link stays open.
      expect((await post(`/shares/${share.json.share.id}/revoke`)).status === 200, "the link did not switch off");
    }
  });

  await step("delete: a deleted workspace closes for the web, an AI app and a review link, an Owner restores it, and one closed for 31 days is removed for good; its plan ends with the paid month, carries on after a restore, and ends at once on the removal", async () => {
    const brief = await post("/batches", { brandId, productId, campaignId, treatment: "wild", title: "E2E deleted workspace", prompt: "A bottle on wet black stone" });
    expect(brief.status === 201, `brief -> ${brief.status}`);
    const share = await post("/shares", { batchId: brief.json.batch.id, label: "E2E deleted workspace", canApprove: false });
    expect(share.status === 201, `share -> ${share.status}`);
    const link = `${API}${share.json.reviewPath}`;
    const grant = await post("/agent-grants", { clientIdUrl: extClientId, scopeMode: "read_only" });
    expect(grant.status === 201, `connect the AI app -> ${grant.status}`);
    const aiReads = () => mcp(extToken, orgId, { jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "brands_list", arguments: {} } });
    const ways = async () => [(await get("/brands")).status, (await aiReads()).status, (await fetch(link)).status].join(" ");
    expect((await ways()) === "200 200 200", `before the delete, the web, the AI app and the review link answer ${await ways()}`);
    const lists = async () => (await rest(webToken, "/v1/orgs")).json();
    const del = (id, slug, tail = "") => rest(webToken, `/v1/orgs/${id}${tail}`, { method: "DELETE", body: JSON.stringify({ confirmSlug: slug }) });

    // Deleted: closed at once for every way in, and kept for 30 days.
    const closed = await del(orgId, orgSlug);
    expect(closed.status === 200, `delete -> ${closed.status}`);
    const kept = (await lists()).closed?.find((o) => o.id === orgId);
    expect(kept, "the deleted workspace is not listed for its Owner");
    const days = (Date.parse(kept.removeAfter) - Date.parse(kept.closedAt)) / 86_400_000;
    expect(days === 30, `the deleted workspace is kept ${days} days`);
    expect(!(await lists()).orgs.some((o) => o.id === orgId), "the deleted workspace is still listed as open");
    const shut = await ways();
    expect(shut === "403 403 404", `for a deleted workspace, the web, the AI app and the review link answer ${shut}`);

    // Restored: all three ways in work again, and Activity names both acts.
    const back = await post("/restore");
    try {
      expect(back.status === 200, "the Owner could not restore the workspace");
      // This workspace's plan was ended at Stripe by an earlier step, and its row was set to read "active" by hand.
      // The restore asks Stripe and keeps what it says, so the workspace comes back read-only, not on the old copy.
      expect(back.json.plan === "ended", `the restore of a workspace whose plan Stripe ended says: ${back.json.plan}`);
      const ended = await post("/campaigns", { brandId, name: "E2E after an ended plan" });
      expect(ended.status === 402 && ended.json.error === "plan_ended", `a restored workspace whose plan ended takes a change: ${ended.status}`);
    } finally {
      // The row reads "active" again, as the read-only step left it, so the later steps can make things even when a check above fails.
      inDb("app.org_id", orgId, "UPDATE org_billing SET status = 'active', plan = 'agency' WHERE org_id = :org::uuid", [["org", orgId]]);
    }
    const open = await ways();
    expect(open === "200 200 200", `for a restored workspace, the web, the AI app and the review link answer ${open}`);
    const acts = (await get("/audit")).json.events.map((e) => e.action);
    expect(acts.includes("org.close") && acts.includes("org.restore"), "Activity does not name the delete and the restore");
    expect((await post(`/agent-grants/${grant.json.grant.id}/revoke`)).status < 300, "the AI app was not switched off again");

    // The daily removal: an enabled schedule calls the API function, which removes only a workspace closed for more than 30 days.
    const fn = outputs.ApiFunctionName;
    const fnArn = aws("lambda", "get-function-configuration", "--function-name", fn).FunctionArn;
    const daily = (aws("events", "list-rule-names-by-target", "--target-arn", fnArn).RuleNames ?? [])
      .map((name) => aws("events", "describe-rule", "--name", name))
      .filter((rule) => rule.State === (STACK === "PapaDevStack" ? "DISABLED" : "ENABLED") && rule.ScheduleExpression === "cron(2 18 * * ? *)")
      // Other daily rules call the function too (the day-3 email of the trial). This one asks for the removal.
      .filter((rule) => {
        const input = aws("events", "list-targets-by-rule", "--rule", rule.Name).Targets?.find((target) => target.Arn === fnArn)?.Input;
        return Boolean(input) && JSON.parse(input).removeClosedOrgs === true;
      });
    expect(daily.length === 1, `the daily removal schedule is not there: ${daily.length} daily rule(s) ask the function for the removal`);
    removal = () => {
      const out = path.join(tmpdir(), `papa-e2e-removal-${process.pid}.json`);
      try {
        const res = aws("lambda", "invoke", "--function-name", fn, "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify({ removeClosedOrgs: true }), out);
        expect(!res.FunctionError, `the removal failed: ${res.FunctionError}`);
      } finally {
        rmSync(out, { force: true });
      }
    };
    const slug = `e2e-gone-${Date.now().toString(36)}`;
    const made = await rest(webToken, "/v1/orgs", { method: "POST", body: JSON.stringify({ name: "E2E removed", slug }) });
    expect(made.status === 201, `second workspace -> ${made.status}`);
    const gone = (await made.json()).org.id;
    const lateSlug = `e2e-late-${Date.now().toString(36)}`;
    let late;
    // The plan of a deleted workspace, proved at Stripe's sandbox: null where there is no sandbox.
    let paid = null;
    try {
      if (STACK === "PapaDevStack") {
        const key = aws("secretsmanager", "get-secret-value", "--secret-id", "STRIPE_PAPA_SANDBOX_SECRET_KEY").SecretString.trim();
        expect(key.startsWith("sk_test_"), "the key is not a sandbox key");
        const stripe = async (method, at, form) => {
          const res = await fetch(`https://api.stripe.com/v1/${at}`, {
            method,
            headers: { authorization: `Bearer ${key}`, ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
            body: form ? new URLSearchParams(form).toString() : undefined,
          });
          return { http: res.status, ...(await res.json()) };
        };
        paid = { stripe };
        paid.customer = (await stripe("POST", "customers", { name: "Papa. live test", "metadata[papa_e2e]": "deleted workspace", "metadata[papa_org_id]": gone })).id;
        expect(paid.customer, "Stripe made no customer");
        const card = await stripe("POST", "payment_methods/pm_card_visa/attach", { customer: paid.customer });
        const price = (await stripe("GET", "prices?lookup_keys[]=papa_solo_monthly_usd&active=true")).data?.[0];
        const sub = await stripe("POST", "subscriptions", { customer: paid.customer, "items[0][price]": price?.id, default_payment_method: card.id, "metadata[papa_org_id]": gone });
        expect(sub.http === 200 && sub.status === "active", `the plan of the second workspace gave ${sub.http} ${sub.status}`);
        paid.sub = sub.id;
        paid.read = async () => {
          const now = await stripe("GET", `subscriptions/${sub.id}`);
          return `${now.status} ${now.cancel_at_period_end ? "ends" : "goes on"} ${now.metadata?.papa_ended_by_delete === "1" ? "marked" : "no mark"}`;
        };
        // Stripe's message brings the plan to a11-dev: only then does a delete know of it.
        let plan = null;
        const until = Date.now() + 90_000;
        while (Date.now() < until && plan?.status !== "active") {
          await new Promise((r) => setTimeout(r, 3000));
          plan = (await (await rest(webToken, `/v1/orgs/${gone}/billing`)).json()).billing;
        }
        expect(plan?.status === "active", `the plan of the second workspace is ${plan?.status ?? "not there"} after 90 seconds`);

        // Deleted: the plan is on until the paid month ends, and no longer. Restored: it carries on.
        expect((await del(gone, slug)).status === 200, "the second workspace with a plan was not deleted");
        expect((await paid.read()) === "active ends marked", `after the delete the plan at Stripe is: ${await paid.read()}`);
        const back = await rest(webToken, `/v1/orgs/${gone}/restore`, { method: "POST" });
        const backPlan = (await back.json()).plan;
        expect(back.status === 200 && backPlan === "carries_on", `the restore gave ${back.status} with the plan ${backPlan}`);
        expect((await paid.read()) === "active goes on no mark", `after the restore the plan at Stripe is: ${await paid.read()}`);
      }
      expect((await del(gone, slug)).status === 200, "the second workspace was not deleted");
      if (paid) expect((await paid.read()) === "active ends marked", `after the second delete the plan at Stripe is: ${await paid.read()}`);
      removal();
      expect((await lists()).closed.some((o) => o.id === gone), "the removal took a workspace deleted a moment ago");
      inDb("app.org_id", gone, "UPDATE organisations SET closed_at = now() - interval '31 days' WHERE id = :org::uuid", [["org", gone]]);
      removal();
      const after = await lists();
      expect(!after.closed.some((o) => o.id === gone), "a workspace deleted 31 days ago is still there");
      // Removed for good: the plan ended at once, before the records went.
      if (paid) expect((await paid.read()).startsWith("canceled"), `after the removal the plan at Stripe is: ${await paid.read()}`);
      expect(after.orgs.some((o) => o.id === orgId), "the removal took the open workspace");
      expect((await rest(webToken, `/v1/orgs/${gone}/restore`, { method: "POST" })).status === 403, "a removed workspace was restored");

      // A workspace past its 30 days cannot be restored, even before the daily removal has run.
      late = (await (await rest(webToken, "/v1/orgs", { method: "POST", body: JSON.stringify({ name: "E2E late", slug: lateSlug }) })).json()).org.id;
      expect((await del(late, lateSlug)).status === 200, "the third workspace was not deleted");
      inDb("app.org_id", late, "UPDATE organisations SET closed_at = now() - interval '31 days' WHERE id = :org::uuid", [["org", late]]);
      expect((await rest(webToken, `/v1/orgs/${late}/restore`, { method: "POST" })).status === 403, "a workspace deleted 31 days ago was restored");
      expect((await del(late, lateSlug, "/closed")).status === 200, "the third workspace was not removed");
    } finally {
      // Stripe ends every plan of a customer that is deleted: no test plan is left to charge the test card.
      const customerGone = paid?.customer ? await paid.stripe("DELETE", `customers/${paid.customer}`).then((r) => r.deleted === true, () => false) : true;
      // A fault above must not leave the second workspace behind: remove it now, open or closed.
      const left = await lists();
      for (const [id, itsSlug] of [[gone, slug], [late, lateSlug]]) {
        if (left.orgs.some((o) => o.id === id)) await del(id, itsSlug);
        if (left.orgs.some((o) => o.id === id) || left.closed.some((o) => o.id === id)) await del(id, itsSlug, "/closed");
      }
      expect(customerGone, "left in the Stripe sandbox: the customer of the second workspace");
    }
  });

  await step("billing: read-only keeps seeing, downloading and deleting, and a review link shows the ads and takes no decision; the 7 days of grace stay open", async () => {
    if (STACK !== "PapaDevStack") return { skipped: "a11-dev only" };
    const plan = await get("/billing");
    expect(plan.status === 200, `the plan -> ${plan.status}`);
    const before = plan.json;
    if (!before.billing || before.house) return { skipped: "needs the Stripe steps of this run" };
    const set = (status) => inDb("app.org_id", orgId, "UPDATE org_billing SET status = :status WHERE org_id = :org::uuid", [["org", orgId], ["status", status]]);
    const body = { brandId, productId, campaignId, treatment: "wild", prompt: "A dark glass bottle of cold brew coffee on wet black stone." };
    const brief = await post("/batches", { ...body, title: "E2E read-only" });
    expect(brief.status === 201, `brief -> ${brief.status}`);
    const draftId = brief.json.drafts[0].id;
    const share = await post("/shares", { batchId: brief.json.batch.id, label: "E2E read-only" });
    expect(share.status === 201, `share -> ${share.status}`);
    const link = `${API}${share.json.reviewPath}`;
    const view = async () => JSON.parse(await (await fetch(link)).text());
    const decide = () => fetch(`${link}/creatives/${draftId}/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "approved", imageVersion: "0".repeat(32) }) });
    try {
      // The 7 days of grace: everything works, and the link can decide.
      set("past_due");
      expect((await view()).canApprove === true, "in the days of grace the link cannot decide");
      expect((await post("/batches", { ...body, title: "E2E grace" })).status === 201, "in the days of grace a brief was refused");
      set("canceled");
      expect((await get("/billing")).json.readOnly === true, "the plan does not read read-only");
      const seen = await view();
      expect(seen.canApprove === false && seen.creatives.length > 0, `the link shows ${seen.creatives?.length} ads, canApprove ${seen.canApprove}`);
      const no = await decide();
      const words = await no.text();
      expect(no.status === 403 && JSON.parse(words).error === "view_only" && !/plan|pay|bill/i.test(words), `a decision by link -> ${no.status} ${words.slice(0, 120)}`);
      const made = await post("/batches", { ...body, title: "E2E refused" });
      expect(made.status === 402 && made.json.error === "plan_ended", `a brief in a read-only workspace -> ${made.status}`);
      const asked = await post(`/creatives/${draftId}/approval`, { approvalState: "approved" });
      expect(asked.status === 402, `an approval in a read-only workspace -> ${asked.status}`);
      for (const path of ["/brands", "/creatives", "/exports", "/audit"]) expect((await get(path)).status === 200, `read ${path} failed`);
      // A download: the request is let through to its own rule. This brief has no final, so that rule refuses it
      // with its own 409. A pack that downloads needs a final, which costs an image: not in this step.
      const pack = await post("/exports", { scope: "batch_pack", batchId: brief.json.batch.id });
      expect(pack.status === 409, `a download in a read-only workspace -> ${pack.status}`);
      expect((await post(`/creatives/${draftId}`, undefined, "DELETE")).status === 200, "a read-only workspace could not delete an ad");
      expect((await post(`/shares/${share.json.share.id}/revoke`)).status === 200, "a read-only workspace could not switch a link off");
      expect((await fetch(link)).status === 404, "a link that was switched off still opens");
    } finally {
      set(before.billing.status);
    }
    return { refused: "plan_ended" };
  });

  await step("delete: a deleted brand, product or ad is hidden at once, comes back whole on a restore, and one deleted for 31 days is removed for good", async () => {
    // Its own brand, so a fault here leaves the brand of the later steps alone.
    const brand = await post("/brands", { name: "E2E Deleted Brand", slug: `e2e-bin-${Date.now()}` });
    expect(brand.status === 201, `brand -> ${brand.status}`);
    const binBrand = (brand.json.brand ?? brand.json).id;
    const product = await post("/products", { brandId: binBrand, name: "E2E Deleted Product", slug: "e2e-bin-product", summary: "Made-up test product." });
    expect(product.status === 201, `product -> ${product.status}`);
    const binProduct = (product.json.product ?? product.json).id;
    const brief = await post("/batches", { brandId: binBrand, productId: binProduct, treatment: "wild", title: "E2E deleted ad", prompt: "A bottle on wet black stone" });
    expect(brief.status === 201, `brief -> ${brief.status}`);
    const batchId = brief.json.batch.id;
    const share = await post("/shares", { batchId, label: "E2E deleted item", canApprove: false });
    expect(share.status === 201, `share -> ${share.status}`);
    const link = `${API}${share.json.reviewPath}`;
    // Copying an active review link gives back the same address, read from the copy Papa. keeps encrypted (owner, 11-12-2026).
    const again = await get(`/shares/${share.json.share.id}/link`);
    expect(again.status === 200 && again.json.reviewPath === share.json.reviewPath, `a copy of the review link -> ${again.status}`);
    const adId = (await get(`/creatives?batchId=${batchId}`)).json.creatives?.[0]?.id;
    expect(adId, "the brief has no draft");
    // What a person, a client and a download see of the brand: brand, product, brief, ad, review link.
    const seen = async () =>
      [
        (await get("/brands")).json.brands?.some((b) => b.id === binBrand),
        (await get("/products")).json.products?.some((p) => p.id === binProduct),
        (await get("/batches")).json.batches?.some((b) => b.id === batchId),
        (await get(`/creatives`)).json.creatives?.some((c) => c.id === adId),
        (await fetch(link)).status === 200,
      ]
        .map((yes) => (yes ? "1" : "0"))
        .join("");
    const whole = await seen();
    expect(whole === "11111", `before a delete the brand shows as ${whole}`);
    const del = async (kind, id) => {
      const res = await post(`/${kind}/${id}`, undefined, "DELETE");
      expect(res.status === 200 && res.json.deleted?.id, `delete ${kind} -> ${res.status} ${res.json.error ?? ""}`);
      return res.json.deleted;
    };
    const restore = (entry) => post(`/deleted/${entry.id}/restore`);
    const binned = async () => (await get("/deleted")).json.deleted ?? [];

    // An ad alone, then a product, then the brand. Each is hidden at once and comes back whole.
    for (const [kind, id, hidden] of [
      ["creatives", adId, "11101"],
      ["products", binProduct, "10000"],
      ["brands", binBrand, "00000"],
    ]) {
      const entry = await del(kind, id);
      const days = (Date.parse(entry.removeAfter) - Date.parse(entry.deletedAt)) / 86_400_000;
      expect(days === 30, `a deleted item is kept ${days} days`);
      const after = await seen();
      expect(after === hidden, `after a delete in ${kind} the brand shows as ${after}, not ${hidden}`);
      expect((await binned()).some((d) => d.id === entry.id), `the deleted item of ${kind} is not in the list`);
      expect((await post(`/${kind}/${id}`, undefined, "DELETE")).status === 404, `${kind}: a deleted item was deleted again`);
      expect((await restore(entry)).status === 200, `${kind}: the restore failed`);
      const back = await seen();
      expect(back === "11111", `after a restore in ${kind} the brand shows as ${back}`);
      expect((await restore(entry)).status === 404, `${kind}: an item was restored twice`);
    }
    // A product does not come back under a deleted brand.
    const productGone = await del("products", binProduct);
    const brandGone = await del("brands", binBrand);
    const refused = await restore(productGone);
    expect(refused.status === 409 && refused.json.error === "parent_deleted", `a product came back under a deleted brand: ${refused.status}`);
    const acts = (await get("/audit")).json.events.map((e) => e.action);
    for (const act of ["brand.delete", "brand.restore", "product.delete", "product.restore", "creative.delete", "creative.restore"]) {
      expect(acts.includes(act), `Activity does not name ${act}`);
    }

    // The daily removal takes only an item deleted more than 30 days ago, and then nothing can restore it.
    expect(removal, "the step that proves the daily schedule did not run");
    removal();
    // Only this step's two entries: an earlier step may have left a deleted item of its own in the list.
    const mine = async () => (await binned()).filter((d) => d.id === productGone.id || d.id === brandGone.id).length;
    expect((await mine()) === 2, "the removal took an item deleted a moment ago");
    inDb("app.org_id", orgId, "UPDATE deleted_items SET deleted_at = now() - interval '31 days' WHERE org_id = :org::uuid AND id = :id::uuid", [["org", orgId], ["id", productGone.id]]);
    inDb("app.org_id", orgId, "UPDATE deleted_items SET deleted_at = now() - interval '31 days' WHERE org_id = :org::uuid AND id = :id::uuid", [["org", orgId], ["id", brandGone.id]]);
    expect((await mine()) === 0, "an item deleted 31 days ago is still in the list");
    expect((await restore(brandGone)).status === 404, "an item deleted 31 days ago was restored");
    // The records themselves, read past the rule that hides a deleted row: there before the removal, gone after.
    const kept = [["brands", binBrand], ["creative_batches", batchId], ["creatives", adId]];
    const rows = (table, id) =>
      inDb("app.org_id", orgId, `SELECT count(*) FROM ${table} WHERE id = :id::uuid`, [["id", id]], [["app.show_binned", "on"]])[0][0].longValue;
    const count = (want, when) => {
      for (const [table, id] of kept) {
        const found = rows(table, id);
        expect(found === want, `${when} the removal ${table} holds ${found} row(s) of the deleted brand`);
      }
    };
    count(1, "before");
    removal();
    count(0, "after");
    expect((await get("/brands")).json.brands?.some((b) => b.id === brandId), "the removal took a brand that was not deleted");
    return { hidden: "brand, product, brief, ad, review link", restored: 3, removedForGood: 2 };
  });

  // Production path. It needs the workspace's own fal.ai key, so it runs only when a key is given. The steps
  // that buy an image go through `paid`.
  const FAL_KEY = process.env.PAPA_E2E_FAL_KEY;
  if (FAL_KEY) {
    let batchId, creatives, draft, spareDraftId, finalId;

    await step("make: product photograph uploads to private storage and verifies", async () => {
      const ref = await post(`/brands/${brandId}/references`, { productId, kind: "product_lock", label: "E2E pack shot", contentType: "image/png" });
      expect(ref.status === 201 && ref.json.uploadUrl, `reference -> ${ref.status}`);
      const png = readFileSync(new URL("./fixtures/e2e-product.png", import.meta.url));
      const put = await fetch(ref.json.uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: png });
      expect(put.ok, `upload -> ${put.status}`);
      const verified = await post(`/brands/${brandId}/references/${ref.json.reference.id}/verify`);
      expect(verified.json.reference?.status === "verified", `verify -> ${verified.status} ${verified.json.reference?.status ?? verified.json.error}`);
    });

    await step("make: brand logo uploads and verifies", async () => {
      const ref = await post(`/brands/${brandId}/references`, { kind: "logo", label: "E2E logo", contentType: "image/png" });
      expect(ref.status === 201 && ref.json.uploadUrl, `logo -> ${ref.status}`);
      const png = readFileSync(new URL("./fixtures/e2e-logo.png", import.meta.url));
      const put = await fetch(ref.json.uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body: png });
      expect(put.ok, `upload -> ${put.status}`);
      const verified = await post(`/brands/${brandId}/references/${ref.json.reference.id}/verify`);
      expect(verified.json.reference?.status === "verified", `verify -> ${verified.status}`);
    });

    await step("make: provider key is stored and never returned", async () => {
      const put = await post("/byok/fal", { provider: "fal", apiKey: FAL_KEY }, "PUT");
      expect(put.status < 300, `store key -> ${put.status}`);
      const status = await get("/byok");
      expect(status.status === 200 && !JSON.stringify([put.json, status.json]).includes(FAL_KEY), "key came back in a response");
    });

    await step("make: HEADLINE brief makes drafts", async () => {
      const batch = await post("/batches", { brandId, productId, campaignId, treatment: "headline", title: "E2E Cold Brew", headline: "Steeped 18 hours.", subline: "Poured over ice.", prompt: "A dark glass bottle of cold brew coffee on wet black stone with ice, moody studio light, product centred in the lower half, empty dark space at the top.", verifiedFactIds: [factId] });
      expect(batch.status === 201, `batch -> ${batch.status} ${JSON.stringify(batch.json).slice(0, 200)}`);
      batchId = (batch.json.batch ?? batch.json).id;
      expect(!campaignId || batch.json.batch?.campaignId === campaignId, "the brief is not in its campaign");
      creatives = batch.json.creatives ?? (await get(`/creatives?batchId=${batchId}`)).json.creatives;
      expect(creatives?.length >= 1, "no drafts");
      draft = creatives[0];
      // A brief with no number makes 2 drafts, and writing it makes no image.
      const made = batch.json.drafts ?? [];
      expect(made.length === 2 && made[0].draftNumber === 1 && made[1].draftNumber === 2, `drafts -> ${JSON.stringify(made.map((d) => d.draftNumber))}`);
      expect(made.every((d) => !d.mediaKey && !/queued|generating/.test(d.productionState)), "a draft started by itself");
      draft = made[0];
      spareDraftId = made[1].id;
    });

    await step("make: a brief of 3 ideas makes 6 drafts, 2 for each idea, and no image", async () => {
      const idea = (n) => ({ scene: `Idea ${n}: the bottle on a different surface`, ...(n === 2 ? { look: "top_down", headline: "Brewed slow." } : {}) });
      const body = { brandId, productId, campaignId, treatment: "headline", title: "E2E six drafts", headline: "Steeped 18 hours.", prompt: "A dark glass bottle of cold brew coffee" };
      for (const bad of [{ draftCount: 4 }, { ideas: [idea(1), idea(2)] }, { ideas: [idea(1)], draftCount: 6 }]) {
        const refused = await post("/batches", { ...body, ...bad });
        expect(refused.status === 400, `${JSON.stringify(bad).slice(0, 60)} -> ${refused.status}`);
      }
      const six = await post("/batches", { ...body, ideas: [idea(1), idea(2), idea(3)] });
      expect(six.status === 201, `six -> ${six.status} ${JSON.stringify(six.json).slice(0, 200)}`);
      const listed = (await get(`/creatives?batchId=${six.json.batch.id}`)).json.creatives.sort((x, y) => x.draftNumber - y.draftNumber);
      expect(JSON.stringify(listed.map((d) => [d.draftNumber, d.ideaIndex])) === "[[1,0],[2,0],[3,1],[4,1],[5,2],[6,2]]", `drafts -> ${JSON.stringify(listed.map((d) => [d.draftNumber, d.ideaIndex]))}`);
      expect(listed[2].ideaHeadline === "Brewed slow." && listed[2].ideaLook === "top_down" && listed[0].ideaHeadline === null, "an idea's words or look were not kept");
      expect(listed.every((d) => !d.mediaKey && !/queued|generating/.test(d.productionState)), "a draft started by itself");
      const ten = await post("/batches", { ...body, title: "E2E ten drafts", draftCount: 10 });
      expect(ten.status === 201 && ten.json.drafts.length === 10, `ten -> ${ten.status} ${ten.json.drafts?.length}`);
    });

    await step("billing: no plan limits briefs at a time; two briefs asked for at one moment are both let through, under the fair-use guard", async () => {
      if (STACK !== "PapaDevStack") return { skipped: "a11-dev only" };
      const before = (await get("/billing")).json;
      expect(before.briefs && before.briefs.making === 0, `the plan shows ${JSON.stringify(before.briefs)} before any image`);
      // The guard is one number for every workspace (`BRIEFS_AT_A_TIME`). Meeting it is proved in the unit tests.
      expect(before.briefs.limit === 25, `the fair-use guard is ${before.briefs.limit}, not 25`);
      if (!before.billing || before.house) return { skipped: "needs the Stripe steps of this run" };
      const body = { brandId, productId, campaignId, treatment: "wild", prompt: "A dark glass bottle of cold brew coffee on wet black stone." };
      const drafts = [];
      for (const title of ["E2E brief at a time 1", "E2E brief at a time 2"]) {
        const made = await post("/batches", { ...body, title });
        expect(made.status === 201, `brief -> ${made.status}`);
        drafts.push(made.json.drafts.map((d) => d.id));
      }
      const states = async () => (await get("/creatives")).json.creatives.filter((c) => drafts.flat().includes(c.id)).map((c) => c.productionState);
      try {
        // Not a key of fal.ai: fal refuses it, so each image fails and nothing is bought.
        const fake = await post("/byok/fal", { provider: "fal", apiKey: `e2e-not-a-key-${Date.now()}` }, "PUT");
        expect(fake.status < 300, `store a made-up key -> ${fake.status}`);
        // Every draft of two briefs at one moment: a plan's old number (Solo 1) would have refused the second brief.
        const all = await Promise.all(drafts.flat().map((id) => post(`/creatives/${id}/render`)));
        expect(all.every((r) => r.status === 202), `two briefs at one moment -> ${all.map((r) => `${r.status} ${r.json.error ?? ""}`).join(", ")}`);
        for (let i = 0; i < 40 && (await states()).some((x) => x === "queued"); i += 1) await new Promise((r) => setTimeout(r, 3000));
        expect((await states()).every((x) => x !== "queued"), "an image with a made-up key did not fail");
        expect((await get("/billing")).json.briefs.making === 0, "a failed image still counts as being made");
        expect((await get("/creatives")).json.creatives.filter((c) => drafts.flat().includes(c.id)).every((c) => !c.mediaKey), "an image was made with a made-up key");
      } finally {
        const real = await post("/byok/fal", { provider: "fal", apiKey: FAL_KEY }, "PUT");
        expect(real.status < 300, `put the key back -> ${real.status}`);
      }
      return { guard: before.briefs.limit, briefs: 2, images: drafts.flat().length };
    });

    // A step that needs a sound draft. After a third refusal it is not run, so no further image is bought.
    let wordsRefused = false;
    const afterDraft = (name, fn) =>
      paid(name, async () => {
        expect(!wordsRefused, "not run: the draft's words were refused");
        return fn();
      });

    // Asks for one render and waits for its image. `before` is the image that the new one must replace.
    const renderOnce = async (creativeId, before) => {
      const render = await post(`/creatives/${creativeId}/render`);
      expect(render.status === 202, `render -> ${render.status} ${JSON.stringify(render.json).slice(0, 200)}`);
      let creative;
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 5000));
        creative = (await get(`/creatives?batchId=${batchId}`)).json.creatives.find((c) => c.id === creativeId);
        if ((creative.mediaKey && creative.mediaKey !== before) || /fail/.test(creative.productionState)) break;
      }
      return creative.mediaKey !== before ? creative : { ...creative, mediaKey: null };
    };

    await paid("make: draft renders to a 4:5 image in private storage", async () => {
      // The pixel step refuses to set words over a sharp edge in the scene, and a real scene sometimes has one.
      // A person then makes the draft again, so the test does the same, three times at most. It must not go on
      // with a refused draft: the final starts from the same scene and would be refused too.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        draft = await renderOnce(draft.id, draft.mediaKey);
        expect(draft.mediaKey, `no image; state ${draft.productionState}`);
        const refused = (draft.qaDefects ?? []).filter((d) => d.severity === "critical" && /^COPY_/.test(d.code) && d.code !== "COPY_MISMATCH");
        if (!refused.length) break;
        console.log(`      draft render ${attempt} of 3: the words were refused (${refused.map((d) => d.code).join(", ")})`);
        wordsRefused = attempt === 3;
        expect(!wordsRefused, `three drafts in a row had their words refused: ${refused[0].message.slice(0, 300)}`);
      }
      const media = await get(`/creatives/${draft.id}/media`);
      expect(media.status === 200, `media -> ${media.status}`);
      const img = await fetch(media.json.url);
      const bytes = Buffer.from(await img.arrayBuffer());
      const [w, h] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
      // 4:5 within one pixel: fal's 2K 4:5 size is 1817 x 2272, which is not exactly 4:5.
      expect(img.ok && Math.abs(w * 5 - h * 4) <= 5, `image ${img.status} ${w}x${h}`);
      writeFileSync("e2e-live-draft.png", bytes);
      const codes = (draft.qaDefects ?? []).map((d) => d.code);
      expect(!codes.includes("COPY_MISMATCH"), "the copy on the ad is not the copy in the brief");
      expect(!codes.includes("LOGO_MISSING"), "the saved logo was not placed");
      const direct = await fetch(media.json.url.split("?")[0]);
      expect(direct.status === 403, `unsigned storage address -> ${direct.status}`);
      // The other draft of the brief was not asked for, so it has no image.
      const spare = (await get(`/creatives?batchId=${batchId}`)).json.creatives.find((c) => c.id === spareDraftId);
      expect(spare && !spare.mediaKey && !/queued|generating/.test(spare.productionState), "the second draft was made without a press");
    });

    await afterDraft("make: a draft that fails checks cannot become a final", async () => {
      const qa = await post(`/creatives/${draft.id}/qa`, {
        reviewedMediaKey: draft.mediaKey,
        defects: [{ code: "E2E_BLOCK", severity: "critical", message: "Made-up blocking defect." }],
      });
      expect(qa.status === 200 && qa.json.creative.qaStatus === "fail", `qa -> ${qa.status}`);
      const promote = await post(`/creatives/${draft.id}/promote-final`);
      expect(promote.status >= 400, `promote with failed checks -> ${promote.status}`);
    });

    await afterDraft("make: checks pass, approve, make the final", async () => {
      const qa = await post(`/creatives/${draft.id}/qa`, { reviewedMediaKey: draft.mediaKey, defects: [], apcaLc: 75 });
      expect(qa.json.creative?.qaStatus === "pass", `qa -> ${qa.status}`);
      const early = await post(`/creatives/${draft.id}/promote-final`);
      const seen = await get(`/creatives/${draft.id}/media`);
      const blind = await post(`/creatives/${draft.id}/approval`, { approvalState: "approved" });
      expect(blind.status === 409, `approval that names no image -> ${blind.status}`);
      const wrong = await post(`/creatives/${draft.id}/approval`, { approvalState: "approved", reviewedMediaKey: "obj/00000000-0000-4000-8000-000000000000.png" });
      expect(wrong.status === 409, `approval of another image -> ${wrong.status}`);
      const approval = await post(`/creatives/${draft.id}/approval`, { approvalState: "approved", reviewedMediaKey: seen.json.mediaKey });
      expect(approval.status === 200, `approve -> ${approval.status} ${JSON.stringify(approval.json).slice(0, 200)}`);
      const promote = early.status === 201 ? early : await post(`/creatives/${draft.id}/promote-final`);
      expect(promote.status === 201, `promote -> ${promote.status} ${JSON.stringify(promote.json).slice(0, 200)}`);
      expect(early.status !== 201, "an unapproved draft became a final");
      expect(promote.json.creative?.stage === "final", "final missing");
      finalId = promote.json.creative.id;
    });

    // No image is needed for this one: with or without the images, the brief has no finished final here.
    await step("export: a pack with no finished final is refused", async () => {
      const exp = await post("/exports", { scope: "batch_pack", batchId });
      expect(exp.status === 409, `export with no final image -> ${exp.status}`);
    });

    await afterDraft("make: the final keeps the draft's image at 1817 x 2272", async () => {
      // The picked draft is the final (owner, 12-12-2026): the final copies the draft's image and checks, with no new render.
      const final = await renderOnce(finalId);
      expect(final.mediaKey, `no final image; state ${final.productionState}`);
      expect(final.qaStatus !== "fail", `the final failed Papa's own checks: ${JSON.stringify(final.qaDefects ?? null).slice(0, 400)}`);
      const media = await get(`/creatives/${finalId}/media`);
      expect(media.json.expiresInSeconds === 60, `a browser's image link lasts ${media.json.expiresInSeconds} seconds`);
      const bytes = Buffer.from(await (await fetch(media.json.url)).arrayBuffer());
      const [w, h] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
      expect(w === 1817 && h === 2272, `final is ${w}x${h}`);
      // The same bytes as the approved draft: a second render of the same size would not pass.
      expect(bytes.equals(readFileSync("e2e-live-draft.png")), "the final is not the approved draft's image");
      writeFileSync("e2e-live-final.png", bytes);
    });

    await afterDraft("export: a final that nobody approved stays out of the pack", async () => {
      const exp = await post("/exports", { scope: "batch_pack", batchId });
      expect(exp.status === 409, `export with an unapproved final -> ${exp.status}`);
    });

    await afterDraft("review: a view-only link shows the ads and refuses a decision", async () => {
      const share = await post("/shares", { batchId, label: "E2E view only", canApprove: false });
      expect(share.status === 201 && share.json.share.canApprove === false, `view-only share -> ${share.status}`);
      const link = `${API}${share.json.reviewPath}`;
      const view = await (await fetch(link)).json();
      const final = view.creatives?.find((c) => c.id === finalId);
      expect(view.canApprove === false && final?.imageUrl && final.imageVersion, `the view-only link shows no image for the final: ${JSON.stringify({ canApprove: view.canApprove, final: final && { stage: final.stage, productionState: final.productionState, qaStatus: final.qaStatus, approvalState: final.approvalState } })}`);
      const before = (await get(`/creatives?batchId=${batchId}`)).json.creatives.find((c) => c.id === finalId).approvalState;
      const refused = await fetch(`${link}/creatives/${finalId}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approved", imageVersion: final.imageVersion }),
      });
      expect(refused.status === 403, `decision on a view-only link -> ${refused.status}`);
      const after = (await get(`/creatives?batchId=${batchId}`)).json.creatives.find((c) => c.id === finalId).approvalState;
      expect(after === before, `a view-only link changed the final from ${before} to ${after}`);

      const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const page = await phone.newPage();
      await page.goto(`${WEB}${share.json.reviewPath}`, { waitUntil: "networkidle" });
      await page.getByText("This link is for viewing only.").waitFor({ timeout: 15000 });
      expect((await page.getByRole("button", { name: "Approve", exact: true }).count()) === 0, "a view-only page shows Approve");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "the view-only page scrolls sideways");
      await page.screenshot({ path: "e2e-live-review-view-only.png" });
      await phone.close();
      expect((await post(`/shares/${share.json.share.id}/revoke`)).status === 200, "view-only link did not switch off");
    });

    await afterDraft("review: a client sees the ads on the link, approves the final, and the link revokes", async () => {
      const share = await post("/shares", { batchId, label: "E2E client review" });
      expect(share.status === 201, `share -> ${share.status}`);
      const link = `${API}${share.json.reviewPath}`;
      const pub = await fetch(link);
      const text = await pub.text();
      expect(pub.status === 200, `review -> ${pub.status}`);
      expect(!/prompt|example\.com|@|mediaKey/.test(text.replace(/https:\/\/[^"]*/g, "")), "review view leaks internal fields");
      const final = JSON.parse(text).creatives.find((c) => c.id === finalId);
      expect(final?.imageUrl && final.imageVersion, "the link shows no image for the final");
      expect((await fetch(final.imageUrl)).ok, "the image on the link does not load");
      const decide = (path, body) =>
        fetch(`${link}/creatives/${path}/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const unseen = await decide(finalId, { decision: "approved", imageVersion: "0".repeat(32) });
      expect(unseen.status === 409, `client approval of an image not seen -> ${unseen.status}`);
      const outside = await decide("00000000-0000-4000-8000-000000000000", { decision: "approved", imageVersion: final.imageVersion });
      expect(outside.status === 404, `client decision outside the shared brief -> ${outside.status}`);

      // The client asks for a change with a kind. It is saved under the link name. The tap below then approves.
      const clientAsk = await decide(finalId, { decision: "changes_requested", imageVersion: final.imageVersion, changes: [{ category: "brand_fit", note: "E2E: not our tone." }] });
      expect(clientAsk.status === 200, `client ask for changes -> ${clientAsk.status}`);
      const fromClient = (await get(`/change-requests?creativeId=${finalId}`)).json.changeRequests?.[0];
      expect(fromClient?.source === "review_link" && fromClient.actor === "E2E client review" && fromClient.category === "brand_fit" && fromClient.note === "E2E: not our tone." && typeof fromClient.mediaKey === "string" && fromClient.mediaKey.length > 0, `client change point -> ${JSON.stringify(fromClient).slice(0, 200)}`);

      const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const page = await phone.newPage();
      const errors = [];
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await page.goto(`${WEB}${share.json.reviewPath}`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: "Approve", exact: true }).waitFor({ timeout: 15000 });
      expect(await page.locator("img").first().evaluate((img) => img.complete && img.naturalWidth > 0), "the review page shows no image");
      // A link for a browser lasts 60 seconds. After that the old link is refused, and the page asks for a new
      // one by itself when its image fails, as on a phone that wakes a tab it left open.
      const firstSrc = await page.locator("img").first().getAttribute("src");
      await page.waitForTimeout(66000);
      const oldLink = await fetch(final.imageUrl);
      expect(oldLink.status === 403, `a link older than 60 seconds still works -> ${oldLink.status}`);
      // The page asks for the very same link again, and storage itself refuses it. A watched address is
      // never answered from the browser's cache.
      let refusedByStorage = 0;
      await page.route(firstSrc, async (route) => {
        const answer = await route.fetch();
        if (answer.status() === 403) refusedByStorage += 1;
        await route.fulfill({ response: answer });
      });
      await page.locator("img").first().evaluate((img) => {
        const same = img.src;
        img.removeAttribute("src");
        img.src = same;
      });
      await page.waitForFunction(
        (old) => {
          const img = document.querySelector("img");
          return Boolean(img && img.src !== old && img.complete && img.naturalWidth > 0);
        },
        firstSrc,
        { timeout: 20000 },
      );
      // The refusal of the old link is the one console error this step makes on purpose.
      expect(refusedByStorage > 0, "storage did not refuse the old link in the page");
      await page.unroute(firstSrc);
      const refused = errors.findIndex((text) => text.includes("403"));
      if (refused >= 0) errors.splice(refused, 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "the review page scrolls sideways");
      await page.screenshot({ path: "e2e-live-review.png" });
      for (let i = 0; i < 4; i += 1) {
        if (await page.getByText(/Final/).first().isVisible().catch(() => false)) break;
        await page.getByRole("button", { name: "Next ad" }).click();
        await page.waitForTimeout(700);
      }
      // "2 of 2 decided" shows before the tap too, so only the answer of the API proves that the tap is saved.
      const [saved] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith(`/creatives/${finalId}/decision`), { timeout: 45000 }),
        page.getByRole("button", { name: "Approve", exact: true }).click(),
      ]);
      expect(saved.status() === 200, `client approval on the page -> ${saved.status()}`);
      await page.getByText(/Final · Approved/).first().waitFor({ timeout: 10000 });
      expect(errors.length === 0, `review page console errors: ${errors.join(" | ").slice(0, 300)}`);
      await phone.close();
      const after = (await get(`/creatives?batchId=${batchId}`)).json.creatives.find((c) => c.id === finalId);
      expect(after.approvalState === "approved", `final after the client tap is ${after.approvalState}`);
      const trail = (await get("/audit")).json.events.find((e) => e.targetId === finalId && e.metadata?.shareLabel);
      expect(trail?.metadata.shareLabel === "E2E client review" && trail.outcome === "approved", "the client decision is not in Activity under the link name");

      const revoke = await post(`/shares/${share.json.share.id}/revoke`);
      expect(revoke.status === 200, `revoke -> ${revoke.status}`);
      expect((await fetch(link)).status === 404, "revoked link still opens");
      const late = await decide(finalId, { decision: "changes_requested", imageVersion: final.imageVersion });
      expect(late.status === 404, `decision on a revoked link -> ${late.status}`);
    });

    await afterDraft("export: pack is a ZIP with the PNG, the JPEG and the manifest", async () => {
      const exp = await post("/exports", { scope: "batch_pack", batchId });
      expect(exp.status === 201 && exp.json.downloadUrl, `export -> ${exp.status} ${JSON.stringify(exp.json).slice(0, 200)}`);
      const file = await fetch(exp.json.downloadUrl);
      expect(file.ok, `download -> ${file.status}`);
      const zip = Buffer.from(await file.arrayBuffer());
      writeFileSync("e2e-live-pack.zip", zip);
      expect(zip.subarray(0, 2).toString() === "PK", "the pack is not a ZIP");
      const listing = zip.toString("latin1");
      for (const name of ["png/final-01.png", "jpeg/final-01.jpg", "manifest.json"]) {
        expect(listing.includes(name), `the pack has no ${name}`);
      }
    });

    // An AI client does the same production steps through MCP as a person does in the workspace.
    const tool = async (name, args = {}) => {
      const res = await mcp(extToken, orgId, { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name, arguments: args } });
      const result = res.json?.result;
      // A refusal is an isError tool result. A JSON-RPC error here is a fault of the protocol and fails the step.
      if (res.json?.error) throw new Error(`${name} -> JSON-RPC error ${res.json.error.code}: ${res.json.error.message}`);
      if (result?.isError) return { error: result.structuredContent?.message ?? result.content?.[0]?.text, code: result.structuredContent?.error, data: null };
      const text = result?.content?.[0]?.text;
      return { data: text ? JSON.parse(text) : null };
    };
    let fullGrantId;

    await step("mcp: a read-only client cannot make images, downloads or research", async () => {
      const grant = await post("/agent-grants", { clientIdUrl: extClientId, scopeMode: "read_only" });
      expect(grant.status === 201, `grant -> ${grant.status}`);
      try {
        // The render names an ad that does not exist, so no image is bought even if the refusal is ever lost;
        // the refusal must be the one of the connection, not "no such ad".
        const render = await tool("creative_render", { creativeId: randomUUID() });
        expect(render.error && !render.data && /cannot make images/i.test(render.error), `creative_render was not refused as a connection that cannot make images: ${String(render.error).slice(0, 120)}`);
        for (const [name, args] of [
          ["export_create", { scope: "batch_pack", batchId }],
          ["research_search", { brandId, query: "cold brew coffee" }],
        ]) {
          const res = await tool(name, args);
          expect(res.error && !res.data, `${name} was not refused`);
        }
      } finally {
        await post(`/agent-grants/${grant.json.grant.id}/revoke`);
      }
    });

    await paid("mcp: a read-only client can look at an image, by a link of 5 minutes", async () => {
      const grant = await post("/agent-grants", { clientIdUrl: extClientId, scopeMode: "read_only" });
      expect(grant.status === 201, `grant -> ${grant.status}`);
      try {
        const seen = await tool("creative_media_url", { creativeId: finalId });
        expect(seen.data?.url && seen.data.mediaKey, "a read-only client cannot look at an image");
        expect(seen.data.expiresInSeconds === 300, `an AI app's image link lasts ${seen.data.expiresInSeconds} seconds`);
      } finally {
        await post(`/agent-grants/${grant.json.grant.id}/revoke`);
      }
    });

    await step(IMAGES ? "mcp: a full client makes an image" : "mcp: a full client writes a brief, behind the house rules", async () => {
      const grant = await post("/agent-grants", { clientIdUrl: extClientId, scopeMode: "owner_equivalent" });
      expect(grant.status === 201, `grant -> ${grant.status}`);
      fullGrantId = grant.json.grant.id;
      const ungated = await tool("batch_create", { brandId, productId, treatment: "wild", title: "E2E by MCP", prompt: "A bottle." });
      expect(/rulesVersion/.test(ungated.error ?? ""), "batch_create ran without the house rules");
      const { rulesVersion } = (await tool("rules_get")).data;
      const brief = await tool("batch_create", { brandId, productId, treatment: "wild", title: "E2E by MCP", prompt: "A dark glass bottle of cold brew coffee on a sunlit kitchen counter, morning light, product centred.", verifiedFactIds: [factId], rulesVersion });
      const mcpBatchId = brief.data?.batch?.id;
      expect(mcpBatchId, `batch_create -> ${brief.error}`);
      const other = (await tool("creatives_list", { batchId: mcpBatchId })).data.creatives[0];
      expect(other?.id && !other.mediaKey, "the brief has no draft, or a draft with an image nobody asked for");
      if (!IMAGES) return { image: "not made" };
      const queued = await tool("creative_render", { creativeId: other.id, rulesVersion });
      expect(queued.data?.job?.id, `creative_render -> ${queued.error}`);
      const twice = await tool("creative_render", { creativeId: other.id, rulesVersion });
      expect(twice.error && !twice.data, "a second render of the same image was accepted");
      let made;
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 5000));
        made = (await tool("creatives_list", { batchId: mcpBatchId })).data.creatives.find((c) => c.id === other.id);
        if (made.productionState !== "queued") break;
      }
      expect(made.productionState === "review_ready" && made.mediaKey, `no image; state ${made.productionState}`);
      const media = await tool("creative_media_url", { creativeId: other.id });
      expect(media.data?.mediaKey === made.mediaKey, "the link names another image");
      const bytes = Buffer.from(await (await fetch(media.data.url)).arrayBuffer());
      expect(bytes.readUInt32BE(16) === 1817 && bytes.readUInt32BE(20) === 2272, "the draft is not 1817 x 2272");
    });

    await step("mcp: a full client uploads a logo, and a file that is not an image is rejected", async () => {
      const upload = async (label, body) => {
        const made = await tool("visual_reference_create", { brandId, kind: "logo", label, contentType: "image/png" });
        expect(made.data?.uploadUrl && made.data.reference?.status === "pending_upload", `create -> ${made.error ?? "no upload address"}`);
        const early = await tool("visual_reference_verify", { refId: made.data.reference.id });
        expect(/No file was found/.test(early.error ?? ""), `a check with no file sent -> ${early.error ?? "no error"}`);
        const put = await fetch(made.data.uploadUrl, { method: "PUT", headers: { "content-type": "image/png" }, body });
        expect(put.ok, `upload -> ${put.status}`);
        return (await tool("visual_reference_verify", { refId: made.data.reference.id })).data?.reference;
      };
      const good = await upload("E2E logo by MCP", readFileSync(new URL("./fixtures/e2e-logo.png", import.meta.url)));
      expect(good?.status === "verified" && good.width > 0, `a real image was not verified: ${good?.status}`);
      const bad = await upload("E2E not an image", Buffer.from("<script>alert(1)</script> not a PNG"));
      expect(bad?.status === "rejected", `a file that is not an image was not rejected: ${bad?.status}`);
      const again = await tool("visual_reference_verify", { refId: good.id });
      expect(again.error && !again.data, "an image was checked a second time");
      const listed = await tool("visual_references_list", { brandId });
      expect(listed.data?.references?.some((r) => r.id === good.id && r.status === "verified"), "the uploaded logo is not listed");
    });

    await afterDraft("mcp: a full client downloads the pack, and no key comes back", async () => {
      const made = await tool("export_create", { scope: "batch_pack", batchId });
      expect(made.data?.downloadUrl, `export_create -> ${made.error}`);
      const again = await tool("export_download_url", { exportId: made.data.export.id });
      const zip = Buffer.from(await (await fetch(again.data.downloadUrl)).arrayBuffer());
      expect(zip.subarray(0, 2).toString() === "PK" && zip.toString("latin1").includes("png/final-01.png"), "the pack is not the ZIP");
      const downloads = (await get("/audit")).json.events.filter((e) => e.action === "export.download" && e.targetId === made.data.export.id);
      expect(downloads.length === 1 && downloads[0].metadata?.via === "ai_app", "Activity does not name the download link an AI app asked for");
      const noBrief = await tool("export_create", { scope: "batch_pack" });
      expect(/batchId/.test(noBrief.error ?? ""), "a pack with no brief was not refused clearly");
      const snapshot = await tool("export_create", { scope: "org_snapshot" });
      expect(snapshot.data?.downloadUrl, `export_create org_snapshot -> ${snapshot.error}`);
      const listed = await tool("exports_list");
      expect(listed.data.exports.some((e) => e.id === made.data.export.id), "the download is not in the list");
      expect(!JSON.stringify([made, again, listed]).includes(FAL_KEY), "the provider key came back");
    });

    await step("mcp: research needs the workspace's own Parallel key", async () => {
      const none = await tool("research_search", { brandId, query: "cold brew coffee Singapore" });
      expect(/Parallel/.test(none.error ?? ""), `research with no key -> ${JSON.stringify(none).slice(0, 200)}`);
      const PARALLEL_KEY = process.env.PAPA_E2E_PARALLEL_KEY;
      if (PARALLEL_KEY) {
        await post("/byok/parallel", { provider: "parallel", apiKey: PARALLEL_KEY }, "PUT");
        const found = await tool("research_search", { brandId, query: "cold brew coffee Singapore", maxResults: 2 });
        expect(found.data && !JSON.stringify(found).includes(PARALLEL_KEY), `research_search -> ${found.error}`);
      }
      await post(`/agent-grants/${fullGrantId}/revoke`);
      return { liveSearch: Boolean(PARALLEL_KEY) };
    });

    // Last of the image steps: it changes the draft, and one more image is made.
    await afterDraft("refine: a draft gets one round, from the revised scene, and the image before it is kept", async () => {
      const draftId = draft.id;
      const read = async () => (await get(`/creatives?batchId=${batchId}`)).json.creatives.find((c) => c.id === draftId);
      const before = (await read()).mediaKey;
      const asked = await post(`/creatives/${draftId}/approval`, { approvalState: "changes_requested", reviewedMediaKey: before, changes: [{ category: "lighting", note: "E2E: softer light." }] });
      expect(asked.status === 200, `ask for changes -> ${asked.status}`);
      const point = (await get(`/change-requests?creativeId=${draftId}`)).json.changeRequests.find((r) => r.status === "open");
      // The test logo is near-white, so the top must be dark (services/pixels/tests/test_e2e_refine_scene.py).
      const round = { scene: "A dark glass bottle of cold brew coffee on dark stone in soft morning light, against a plain matt charcoal backdrop, HEX #1E1E1C, product centred in the lower half, empty dark space at the top.", changeRequestIds: [point.id] };
      expect((await post(`/creatives/${draftId}/refine`, { scene: "short" })).status === 400, "a scene of 5 letters was taken");
      const refined = await post(`/creatives/${draftId}/refine`, round);
      expect(refined.status === 202 && refined.json.creative?.refinementRound === 1 && refined.json.creative.previousMediaKey === before, `refine -> ${refined.status} ${JSON.stringify(refined.json).slice(0, 300)}`);
      let after;
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 5000));
        after = await read();
        if ((after.mediaKey && after.mediaKey !== before) || /fail/.test(after.productionState)) break;
      }
      expect(after.mediaKey && after.mediaKey !== before, `no new image after the round; state ${after.productionState}`);
      expect(after.previousMediaKey === before && after.refinedScene === round.scene, "the round is not on the draft");
      const [now, earlier] = await Promise.all([get(`/creatives/${draftId}/media`), get(`/creatives/${draftId}/media?version=previous`)]);
      expect(now.json.mediaKey === after.mediaKey && earlier.json.mediaKey === before, "the two image links name the wrong images");
      expect((await Promise.all([fetch(now.json.url), fetch(earlier.json.url)])).every((res) => res.ok), "the new image or the one before the round does not load");
      const points = (await get(`/change-requests?creativeId=${draftId}`)).json.changeRequests;
      expect(points.find((r) => r.id === point.id)?.status === "done", "the answered point is not marked done");
      const second = await post(`/creatives/${draftId}/refine`, round);
      expect(second.status === 409 && second.json.error === "refinement_used", `second round -> ${second.status} ${second.json.error}`);
      expect((await get("/audit")).json.events.some((e) => e.action === "creative.refine" && e.targetId === draftId), "the round is not in Activity");
      // A change after a final: the changed draft gets its own final, and the earlier one stays but steps back.
      const all = async () => (await get(`/creatives?batchId=${batchId}`)).json.creatives;
      const earlier1 = (await all()).find((c) => c.stage === "final" && c.sourceDraftId === draftId);
      expect(earlier1?.sourceRound === 0, `the first final does not name its draft and round: ${JSON.stringify(earlier1).slice(0, 200)}`);
      const early = await post(`/creatives/${draftId}/promote-final`);
      expect(early.status === 409, `a final of an image nobody approved -> ${early.status}`);
      for (let attempt = 0; attempt < 2 && after.qaStatus === "fail"; attempt += 1) {
        const previousKey = after.mediaKey;
        after = await renderOnce(draftId, previousKey);
        expect(after.mediaKey && after.mediaKey !== previousKey, `no new image on refine retry ${attempt + 1}; state ${after.productionState}`);
      }
      expect(after.qaStatus !== "fail", `refined draft failed QA: ${JSON.stringify(after.qaDefects ?? null).slice(0, 300)}`);
      const yes = await post(`/creatives/${draftId}/approval`, { approvalState: "approved", reviewedMediaKey: after.mediaKey });
      expect(yes.status === 200, `approve the changed draft -> ${yes.status}`);
      // Two requests at once: one final is made, the other is refused.
      const pair = await Promise.all([post(`/creatives/${draftId}/promote-final`), post(`/creatives/${draftId}/promote-final`)]);
      const next = pair.find((r) => r.status === 201);
      expect(next && pair.filter((r) => r.status === 409).length === 1, `two finals at once -> ${pair.map((r) => `${r.status}:${r.json?.message ?? r.json?.error ?? ""}`)}`);
      expect(next.json.creative.sourceDraftId === draftId && next.json.creative.sourceRound === 1, `second final -> ${JSON.stringify(next.json).slice(0, 200)}`);
      expect((await post(`/creatives/${draftId}/promote-final`)).status === 409, "one image of a draft got two finals");
      const again = await post(`/creatives/${draftId}/render`);
      expect(again.status === 409 && again.json.error === "final_made", `making an image again that has a final -> ${again.status} ${again.json.error}`);
      const old = await post(`/creatives/${earlier1.id}/render`);
      expect(old.status === 409 && old.json.error === "earlier_final", `making the earlier final again -> ${old.status} ${old.json.error}`);
      expect((await all()).find((c) => c.id === earlier1.id)?.mediaKey === earlier1.mediaKey && earlier1.mediaKey, "the earlier final lost its image");
      // The new final is made from the changed draft. One paid final image.
      const made = await renderOnce(next.json.creative.id);
      expect(made.mediaKey && made.qaStatus !== "fail", `the second final has no image or failed its checks; state ${made.productionState}`);
      const finals = (await all()).filter((c) => c.stage === "final" && c.sourceDraftId === draftId);
      expect(finals.length === 2, `the brief holds ${finals.length} finals of the draft, not 2`);
      return { finals: finals.length };
    });
  }

  if (orgId) {
    await step("people: an invited person joins by link, a Member cannot invite, and one Owner stays", async () => {
      const call = async (token, path, method = "GET", body) => {
        const res = await rest(token, path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: res.status, json: await res.json().catch(() => ({})) };
      };
      const base = `/v1/orgs/${orgId}`;
      aws("cognito-idp", "admin-create-user", "--user-pool-id", POOL, "--username", guest.email, "--message-action", "SUPPRESS",
        "--user-attributes", `Name=email,Value=${guest.email}`, "Name=email_verified,Value=true");
      guestMade = true;
      execFileSync("aws", ["cognito-idp", "admin-set-user-password", "--user-pool-id", POOL, "--username", guest.email,
        "--password", guest.password, "--permanent", "--region", REGION]);

      const invite = await call(webToken, `${base}/invites`, "POST", { email: guest.email, role: "member" });
      expect(invite.status === 201 && /^\/invite\/papa_inv_/.test(invite.json.invitePath ?? ""), `invite -> ${invite.status}`);
      expect(invite.json.emailSent === true, "the invite email was not sent");
      if (inbox.mode === "agentmail") {
        // The mail a person gets holds the same link, on a Papa. address, and names the role.
        const mail = await inbox.next(guest.email, PAPA_SENDER, (subject) => /^Join .+ on Papa\.$/.test(subject));
        if (mail) {
          inbox.fromMail("the invite mail");
          const link = /https:\/\/[^\s]+\/invite\/papa_inv_[A-Za-z0-9_-]+/.exec(mail.text)?.[0] ?? "";
          expect(link && papaHomes().includes(new URL(link).origin) && new URL(link).pathname === invite.json.invitePath, "the invite mail holds another link");
          expect(mail.text.includes("as a Member."), "the invite mail does not name the role");
        } else inbox.fellBack("the invite mail");
      }
      const listed = JSON.stringify((await call(webToken, `${base}/members`)).json);
      expect(listed.includes(guest.email) && !listed.includes(invite.json.token), "the list hides the invite or shows its token");
      // The sign-in service says who the person is. The owner has another email, so the link refuses them.
      const wrong = await call(webToken, "/v1/invites/accept", "POST", { token: invite.json.token });
      expect(wrong.status === 403 && wrong.json.error === "email_mismatch", `invite used by another email -> ${wrong.status} ${wrong.json.error}`);
      expect((await call(webToken, `${base}/members/${jwtClaims(webToken).sub}`, "DELETE")).status === 409, "the last Owner could leave");

      const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
      const guestPage = await ctx.newPage();
      await guestPage.goto(`${WEB}${invite.json.invitePath}`, { waitUntil: "networkidle" });
      await guestPage.getByText("You have an invite.", { exact: false }).first().waitFor({ timeout: 20000 });
      expect(!guestPage.url().includes("papa_inv_"), "the invite token stays in the address bar");
      await guestPage.getByRole("button", { name: "Sign in", exact: true }).click();
      await fillHostedUi(guestPage, guest);
      await guestPage.waitForURL((u) => u.origin === new URL(WEB).origin && !u.pathname.startsWith("/auth/callback"), { waitUntil: "commit", timeout: 45000 });
      // A phone has no "Live" label: the Sign out button says the person is in.
      await guestPage.getByRole("button", { name: "Sign out", exact: true }).waitFor({ timeout: 30000 });

      let people = [];
      for (let i = 0; i < 15 && people.length < 2; i += 1) {
        if (i) await new Promise((r) => setTimeout(r, 1000));
        people = (await call(webToken, `${base}/members`)).json.members ?? [];
      }
      const joined = people.find((m) => m.email === guest.email);
      expect(joined?.role === "member", `the invited person is not a Member: ${JSON.stringify(people).slice(0, 200)}`);
      expect((await call(webToken, "/v1/invites/accept", "POST", { token: invite.json.token })).status === 404, "the invite link worked twice");

      // The browser sends a role change as PATCH, so the gateway must allow it from the workspace's address.
      const preflight = await fetch(`${API}${base}/members/${joined.userSub}`, {
        method: "OPTIONS",
        headers: { origin: new URL(WEB).origin, "access-control-request-method": "PATCH", "access-control-request-headers": "authorization,content-type" },
      });
      expect(/PATCH/i.test(preflight.headers.get("access-control-allow-methods") ?? ""), "the gateway refuses PATCH from the browser");
      const up = await call(webToken, `${base}/members/${joined.userSub}`, "PATCH", { role: "admin" });
      expect(up.status === 200 && up.json.member?.role === "admin", `Member to Admin -> ${up.status}`);
      const down = await call(webToken, `${base}/members/${joined.userSub}`, "PATCH", { role: "member" });
      expect(down.status === 200 && down.json.member?.role === "member", `Admin to Member -> ${down.status}`);
      const spare = await call(webToken, `${base}/invites`, "POST", { email: guest.email, role: "admin" });
      const other = await call(webToken, `${base}/invites`, "POST", { email: simulated("e2e-other"), role: "member" });
      expect(spare.status === 201 && other.status === 201, `more invites -> ${spare.status} ${other.status}`);
      expect((await call(webToken, `${base}/invites/${other.json.invite.id}`, "DELETE")).status === 200, "an invite could not be switched off");

      const stored = await guestPage.evaluate(() => {
        const out = [];
        for (const st of [sessionStorage, localStorage]) for (let i = 0; i < st.length; i += 1) out.push(st.getItem(st.key(i)) ?? "");
        return out;
      });
      const guestToken = stored.flatMap((v) => v.match(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g) ?? []).find((t) => {
        try {
          return jwtClaims(t).token_use === "access";
        } catch {
          return false;
        }
      });
      expect(guestToken, "no access token for the invited person");
      const guestOrgs = (await call(guestToken, "/v1/orgs")).json.orgs ?? [];
      expect(guestOrgs.length === 1 && guestOrgs[0].id === orgId, `the invited person has ${guestOrgs.length} workspaces`);
      expect((await call(guestToken, `${base}/brands`)).status === 200, "a Member cannot read brands");
      expect((await call(guestToken, `${base}/invites`, "POST", { email: "x@example.com", role: "member" })).status === 403, "a Member could invite");
      expect((await call(guestToken, `${base}/members/${jwtClaims(webToken).sub}`, "DELETE")).status === 403, "a Member could remove the Owner");

      // The page may have read the role while this person was an Admin for a moment, so it reads again.
      await guestPage.reload();
      await guestPage.getByRole("button", { name: "Settings", exact: true }).first().click();
      await guestPage.getByRole("heading", { name: "People", exact: true }).waitFor({ timeout: 15000 });
      await guestPage.getByRole("button", { name: "Leave", exact: true }).waitFor({ timeout: 15000 });
      expect((await guestPage.getByRole("button", { name: "Send invite" }).count()) === 0, "a Member sees the invite form");
      expect(await guestPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Settings scrolls sideways at 390px");
      await guestPage.screenshot({ path: "e2e-live-people.png", fullPage: true });
      await ctx.close();

      expect((await call(webToken, `${base}/members/${joined.userSub}`, "DELETE")).status === 200, "the Owner could not remove the Member");
      expect((await call(guestToken, `${base}/brands`)).status === 403, "a removed person still reads the workspace");
      // An older open link does not bring a removed person back. A new invite does.
      expect((await call(guestToken, "/v1/invites/accept", "POST", { token: spare.json.token })).status === 404, "an older link brought a removed person back");
      const again = await call(webToken, `${base}/invites`, "POST", { email: guest.email, role: "member" });
      expect((await call(guestToken, "/v1/invites/accept", "POST", { token: again.json.token })).status === 200, "a new invite did not bring the person back");
      expect((await call(guestToken, `${base}/brands`)).status === 200, "the person who came back cannot read brands");
      expect((await call(guestToken, `${base}/members/${joined.userSub}`, "DELETE")).status === 200, "a Member could not leave");
      expect((await call(guestToken, `${base}/brands`)).status === 403, "a person who left still reads the workspace");
    });

  }

  // Last of the workspace steps, so its extra brief does not change what the steps above see.
  await step("review: each point of an ask for changes is saved, listed and marked done", async () => {
    const brief = await post("/batches", { brandId, productId, campaignId, treatment: "wild", title: "E2E change points", prompt: "A bottle on wet black stone" });
    expect(brief.status === 201, `brief -> ${brief.status}`);
    const draftId = (await get(`/creatives?batchId=${brief.json.batch.id}`)).json.creatives[0].id;
    const ask = (body) => post(`/creatives/${draftId}/approval`, body);
    const points = [{ category: "lighting", note: "E2E: too dark on the label." }, { category: "headline" }];
    expect((await ask({ approvalState: "approved", changes: points })).status === 400, "an approval took change points");
    expect((await ask({ approvalState: "changes_requested", changes: [{ category: "price" }] })).status === 400, "an unknown kind was saved");
    const asked = await ask({ approvalState: "changes_requested", changes: points });
    expect(asked.status === 200, `ask for changes -> ${asked.status} ${JSON.stringify(asked.json).slice(0, 200)}`);
    const listed = (await get(`/change-requests?creativeId=${draftId}`)).json.changeRequests;
    expect(listed?.length === 2 && listed.every((r) => r.status === "open" && r.source === "workspace"), `saved points -> ${JSON.stringify(listed).slice(0, 300)}`);
    const done = await post(`/change-requests/${listed[0].id}`, { status: "done" }, "PATCH");
    expect(done.json.changeRequest?.status === "done" && done.json.changeRequest.resolvedAt, `mark done -> ${done.status}`);
    const byBrief = (await get(`/change-requests?batchId=${brief.json.batch.id}`)).json.changeRequests;
    expect(byBrief?.filter((r) => r.status === "open").length === 1, "one point is not left open");
    const trail = (await get("/audit")).json.events.filter((e) => e.action.startsWith("change_request."));
    expect(trail.length >= 2, "the change points are not in Activity");
  });

  await step("mfa: a This was not me link switches the app off, ends every sign-in and asks for a new password, once", async () => {
    const token = await page.evaluate(() => sessionStorage.getItem("papa.auth.access_token"));
    const sub = jwtClaims(token).sub;
    const mine = (await (await rest(token, "/v1/orgs")).json()).orgs[0].id;
    const undo = (t) => fetch(`${API}/v1/mfa/undo`, { method: "POST", headers: { "content-type": "application/json", origin: new URL(WEB).origin }, body: JSON.stringify({ token: t }) });
    // The lost-phone form gives one answer, and mails nothing for an app that was confirmed from the inbox.
    const asked = await fetch(`${API}/v1/mfa/undo-link`, { method: "POST", headers: { "content-type": "application/json", origin: new URL(WEB).origin }, body: JSON.stringify({ email }) });
    expect(asked.status === 200 && (await asked.text()) === '{"ok":true}', `the lost-phone form -> ${asked.status}`);
    const made = `${sub}.${randomBytes(32).toString("base64url")}`;
    expect((await undo(made)).status === 400, "a link Papa. never made was accepted");
    // The link from the real mail, when the test read one. If not, the test puts its own in the person's row.
    const mailed = notMeLink?.startsWith(`${sub}.`) ? notMeLink : null;
    const link = mailed ?? made;
    if (mailed) inbox.fromMail("the This was not me link");
    else {
      inbox.fellBack("the This was not me link");
      asPerson(sub, "INSERT INTO mfa_undo_links (user_sub, token_hash, expires_at) VALUES (:sub, :hash, now() + interval '5 minutes')", [["sub", sub], ["hash", sha256(link)]]);
    }
    const p = await (await browser.newContext()).newPage();
    try {
      await p.goto(`${WEB}/not-me#${link}`);
      // The page takes the link out of the address bar when it draws, so wait for the button first.
      const off = p.getByRole("button", { name: "Switch it off", exact: true });
      await off.waitFor({ timeout: 30000 });
      expect(!p.url().includes(link), "the link stays in the address bar");
      await off.click();
      await p.getByRole("heading", { name: "The authenticator app is off" }).waitFor({ timeout: 30000 });
      await p.getByText("Your old password no longer works.").waitFor({ timeout: 5000 });
    } finally {
      await p.context().close();
    }
    expect((await undo(link)).status === 400, "a link worked twice");
    const person = aws("cognito-idp", "admin-get-user", "--user-pool-id", POOL, "--username", email);
    expect((person.UserMFASettingList ?? []).length === 0, "the app is still on");
    expect(person.UserStatus === "RESET_REQUIRED", `the old password still works: ${person.UserStatus}`);
    ownerSecret = null;
    const shut = await rest(token, `/v1/orgs/${mine}/byok/fal`, { method: "PUT", body: "{}" });
    expect(shut.status === 403 || shut.status === 401, `after the link the Owner still stores a key -> ${shut.status}`);
    const left = await rest(token, "/v1/mfa/recovery-codes");
    expect(left.status === 401 || (await left.json()).remaining === 0, "the recovery codes outlived the link");
    return { userStatus: person.UserStatus };
  });

  await step("web: sign out returns to demo mode", async () => {
    await page.bringToFront();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByRole("button", { name: "Sign in", exact: true }).waitFor({ timeout: 30000 });
  });

  await step("web: no browser console errors", async () => {
    await Promise.all(responseChecks);
    expect(consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));
  });
} finally {
  await browser.close();
  await step("sign-up: the sign-up page asks for a puzzle first, and the sign-in page does not", async () => {
    const page = (path, headers = {}) => fetch(`${COGNITO}${path}?${new URLSearchParams({ client_id: outputs.WebClientId, response_type: "code", scope: "openid", redirect_uri: `${outputs.WebUrl}/auth/callback` })}`, { redirect: "manual", headers });
    const signIn = await page("/login", { accept: "text/html" });
    expect(signIn.status === 200 && !signIn.headers.get("x-amzn-waf-action"), `the sign-in page -> ${signIn.status} ${signIn.headers.get("x-amzn-waf-action") ?? ""}`);
    if (STACK === "PapaDevStack") {
      const poolConfig = aws("cognito-idp", "describe-user-pool", "--user-pool-id", POOL);
      expect(
        poolConfig.UserPool?.AdminCreateUserConfig?.AllowAdminCreateUserOnly === true,
        "dev user pool must close self-signup when dev WAF is disabled",
      );
      return { signIn: signIn.status, selfSignUpClosed: true, skipped: "dev WAF disabled" };
    }
    // A browser asks for HTML: the firewall answers 405 with its own header and the puzzle page, before the sign-in service sees the request.
    const signUp = await page("/signup", { accept: "text/html" });
    expect(signUp.status === 405 && signUp.headers.get("x-amzn-waf-action") === "captcha", `the sign-up page -> ${signUp.status} ${signUp.headers.get("x-amzn-waf-action") ?? "no puzzle"}`);
    // A request that does not ask for HTML gets no puzzle page, and no form either.
    const bare = await page("/signup");
    expect(bare.status !== 200 && !bare.headers.get("x-amzn-waf-action") && !(await bare.text()).includes("<form"), `the sign-up page, asked for without HTML -> ${bare.status}`);
    return { signUp: signUp.status, bare: bare.status, signIn: signIn.status };
  });

  await step("sign-up: an account never confirmed is kept by the daily run while it is new, is removed when the run is asked for it by name, and a confirmed account is not", async () => {
    const fn = outputs.ApiFunctionName;
    const fnArn = aws("lambda", "get-function-configuration", "--function-name", fn).FunctionArn;
    const asks = (aws("events", "list-rule-names-by-target", "--target-arn", fnArn).RuleNames ?? []).filter((name) => {
      const rule = aws("events", "describe-rule", "--name", name);
      const input = aws("events", "list-targets-by-rule", "--rule", name).Targets?.find((target) => target.Arn === fnArn)?.Input;
      const expectedState = STACK === "PapaDevStack" ? "DISABLED" : "ENABLED";
      return rule.State === expectedState && rule.ScheduleExpression === "cron(2 18 * * ? *)" && Boolean(input) && JSON.parse(input).removeUnconfirmed === true;
    });
    expect(asks.length === 1, `${asks.length} daily rule(s) ask the function to remove the accounts never confirmed`);
    const run = (payload) => {
      const file = path.join(tmpdir(), `papa-e2e-unconfirmed-${process.pid}.json`);
      try {
        const res = aws("lambda", "invoke", "--function-name", fn, "--cli-binary-format", "raw-in-base64-out", "--payload", JSON.stringify(payload), file);
        expect(!res.FunctionError, `the removal of accounts never confirmed failed: ${res.FunctionError}`);
      } finally {
        rmSync(file, { force: true });
      }
    };
    const statusOf = (name) => {
      try {
        return aws("cognito-idp", "admin-get-user", "--user-pool-id", POOL, "--username", name).UserStatus;
      } catch (err) {
        if (String(err.stderr ?? err.message).includes("UserNotFoundException")) return "gone";
        throw err;
      }
    };
    // Never run pool-wide unconfirmed deletion against production during E2E.
    if (STACK.includes("Prod")) return;
    // Dev closes self-signup (WAF is prod-only), so skip synthetic sign-up and still prove the handler runs safely.
    if (STACK === "PapaDevStack") {
      run({ removeUnconfirmed: true });
      const before = statusOf(email);
      run({ removeUnconfirmed: true, only: email });
      expect(before !== "gone" && before !== "UNCONFIRMED" && statusOf(email) === before, `the test's own account read ${before}, then ${statusOf(email)}`);
      return;
    }
    // The sign-up form's own call, with no rights: the account waits for a code that is never typed.
    const fresh = simulated("e2e-unconfirmed");
    aws("cognito-idp", "sign-up", "--client-id", outputs.WebClientId, "--username", fresh, "--password", `E2e-${randomBytes(12).toString("base64url")}9aA`);
    try {
      expect(statusOf(fresh) === "UNCONFIRMED", `a new sign-up reads ${statusOf(fresh)}`);
      run({ removeUnconfirmed: true });
      expect(statusOf(fresh) === "UNCONFIRMED", `the daily run left an account of today ${statusOf(fresh)}`);
      // A confirmed account is not removed, even when it is named.
      const before = statusOf(email);
      run({ removeUnconfirmed: true, only: email });
      expect(before !== "gone" && before !== "UNCONFIRMED" && statusOf(email) === before, `the test's own account read ${before}, then ${statusOf(email)}`);
      run({ removeUnconfirmed: true, only: fresh });
      expect(statusOf(fresh) === "gone", `named, the account never confirmed reads ${statusOf(fresh)}`);
    } finally {
      if (statusOf(fresh) !== "gone") aws("cognito-idp", "admin-delete-user", "--user-pool-id", POOL, "--username", fresh);
    }
  });

  await step("cleanup: test workspace, outside client and user removed", async () => {
    const problems = [];
    if (orgId && webToken) {
      const remove = () => rest(webToken, `/v1/orgs/${orgId}`, { method: "DELETE", body: JSON.stringify({ confirmSlug: orgSlug }) });
      let res = await remove();
      // A run that stopped between the recovery and the new app leaves the Owner refused. Without this the
      // workspace would stay behind with no person who can delete it.
      if (res.status === 403) {
        try {
          aws("cognito-idp", "admin-set-user-mfa-preference", "--user-pool-id", POOL, "--username", email,
            "--software-token-mfa-settings", "Enabled=true,PreferredMfa=true");
        } catch (err) {
          problems.push(`put the app back -> ${String(err.stderr ?? err.message).slice(0, 160)}`);
        }
        // A new app needs the inbox code first. The test puts its own in the row, as in `passInboxCode`.
        let codes = await rest(webToken, "/v1/mfa/recovery-codes", { method: "POST" });
        if (codes.status === 403) {
          const sub = jwtClaims(webToken).sub;
          await rest(webToken, "/v1/mfa/inbox-code", { method: "POST" });
          asPerson(sub, "UPDATE mfa_inbox_codes SET code_hash = :hash, tries = 0 WHERE user_sub = :sub", [["hash", sha256(`inbox:${sub}:424242`)], ["sub", sub]]);
          codes = await rest(webToken, "/v1/mfa/recovery-codes", { method: "POST", body: JSON.stringify({ inboxCode: "424242" }) });
        }
        if (codes.status >= 300) problems.push(`new codes -> ${codes.status}`);
        res = await remove();
      }
      // Deleted means kept for 30 days. The test leaves nothing behind: remove it for good now. A 403 may
      // mean a step stopped with the workspace deleted already, so the removal is tried then too.
      const gone = await rest(webToken, `/v1/orgs/${orgId}/closed`, { method: "DELETE", body: JSON.stringify({ confirmSlug: orgSlug }) });
      if (gone.status >= 300) problems.push(`delete workspace -> ${res.status}, remove it for good -> ${gone.status}`);
    }
    for (const args of [
      extClientId && ["cognito-idp", "delete-user-pool-client", "--user-pool-id", POOL, "--client-id", extClientId],
      ["cognito-idp", "admin-delete-user", "--user-pool-id", POOL, "--username", email],
      guestMade && ["cognito-idp", "admin-delete-user", "--user-pool-id", POOL, "--username", guest.email],
    ]) {
      if (!args) continue;
      try {
        execFileSync("aws", [...args, "--region", REGION], { stdio: "pipe" });
      } catch (err) {
        problems.push(String(err.stderr ?? err.message).slice(0, 160));
      }
    }
    expect(problems.length === 0, problems.join(" | "));
  });
  const failed = results.filter((r) => !r.ok);
  writeFileSync(REPORT, JSON.stringify({ stack: STACK, web: WEB, ranAt: new Date().toISOString(), mail: { mode: inbox.read.some((r) => r.from === "database-fallback") && inbox.mode === "agentmail" ? "agentmail-in-part" : inbox.mode, reason: inbox.reason, read: inbox.read }, passed: results.length - failed.length, failed: failed.length, images: IMAGES, skipped, results }, null, 2));
  console.log(`mail: ${inbox.mode}${inbox.reason ? ` (${inbox.reason})` : ""}; ${inbox.read.filter((r) => r.from === "mail").length} read from real mail, ${inbox.read.filter((r) => r.from !== "mail").length} from the database`);
  console.log(`\n${results.length - failed.length}/${results.length} passed${skipped.length ? `, ${skipped.length} image steps not run (PAPA_E2E_IMAGES=yes runs them)` : ""}. Report: ${REPORT}`);
  process.exitCode = failed.length ? 1 : 0;
}
