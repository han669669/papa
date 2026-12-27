import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as playwright from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Builds the workspace app and checks the AI approval screen on the way back from the sign-in page. Every address is a
// made-up one that the test answers itself. CI has Chromium only; PAPA_E2E_ENGINES=yes adds WebKit and Firefox.
const WEB = "https://web.papa.test";
const API = "https://api.papa.test";
const AUTH = "https://auth.papa.test";
const orgId = "11111111-1111-4111-8111-111111111111";
const engines = process.env.PAPA_E2E_ENGINES === "yes" ? ["chromium", "webkit", "firefox"] : ["chromium"];
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
const token = [{ alg: "none" }, { sub: "u", exp: Math.floor(Date.now() / 1000) + 3600 }, "x"]
  .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");

let dist;

beforeAll(async () => {
  dist = await mkdtemp(path.join(tmpdir(), "papa-web-"));
  await promisify(execFile)("npx", ["vite", "build", "--outDir", dist, "--emptyOutDir"], {
    cwd: "apps/web",
    env: { ...process.env, NODE_ENV: "production", VITE_PAPA_API_URL: API, VITE_PAPA_COGNITO_DOMAIN: AUTH, VITE_PAPA_COGNITO_CLIENT_ID: "test" },
  });
}, 90_000);

afterAll(async () => {
  if (dist) await rm(dist, { recursive: true, force: true });
});

describe.each(engines)("in %s", (engine) => {
  let browser;
  beforeAll(async () => { browser = await playwright[engine].launch(); }, 30_000);
  afterAll(() => browser?.close());

  /**
   * Signs in from the approval screen and stops while the sign-in service still holds its answer.
   * `api` answers a request to the API first: a status and a body, a promise that never ends, or nothing.
   */
  const returnFromSignIn = async (api = () => undefined) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    let answer;
    let asked;
    const waiting = new Promise((resolve) => { asked = resolve; });
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const json = (status, body) => route.fulfill({ status, headers: cors, json: body });
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      if (url.origin === WEB) {
        const file = path.join(dist, path.extname(url.pathname) ? url.pathname : "index.html");
        const body = await readFile(file).catch(() => null);
        return route.fulfill({ status: body ? 200 : 404, contentType: types[path.extname(file)], body: body ?? "" });
      }
      if (url.origin === AUTH && url.pathname === "/oauth2/authorize") {
        const back = `${WEB}/auth/callback?code=c&state=${url.searchParams.get("state")}`;
        return route.fulfill({ contentType: "text/html", body: `<script>location.replace(${JSON.stringify(back)})</script>` });
      }
      if (url.origin === AUTH) {
        const status = await new Promise((resolve) => { answer = resolve; asked(); });
        return json(status, status === 200 ? { access_token: token } : { error: "invalid_grant" });
      }
      const own = await api(url.pathname);
      if (own) return json(...own);
      if (url.pathname === "/oauth/request") return json(200, { clientLink: "https://claude.ai/oauth/claude-code-client-metadata" });
      if (url.pathname === "/v1/orgs") return json(200, { orgs: [{ id: orgId, name: "Test Studio", slug: "test", role: "owner" }], closed: [] });
      if (url.pathname.endsWith("/billing")) return json(402, { error: "plan_required", message: "No plan." });
      return json(200, {});
    });
    await page.goto(`${WEB}/connect?request=${"a".repeat(32)}`);
    const signIn = page.getByRole("button", { name: "Sign in", exact: true });
    await signIn.click();
    await waiting;
    // The app's name has come by now, so the screen has all it needs to show the wrong button.
    await page.waitForTimeout(500);
    return { context, page, signIn, answer: (status) => answer(status) };
  };

  it("does not ask a person who has just signed in to sign in again", async () => {
    const { context, page, signIn, answer } = await returnFromSignIn();
    expect(await signIn.count()).toBe(0);
    expect(await page.getByRole("status").innerText()).toBe("One moment.");
    answer(200);
    await page.getByRole("button", { name: "Allow", exact: true }).waitFor();
    await context.close();
  }, 30_000);

  it("offers Sign in again when the sign-in failed", async () => {
    const { context, signIn, answer } = await returnFromSignIn();
    answer(400);
    await signIn.waitFor();
    await context.close();
  }, 30_000);

  it("offers Sign in again when the sign-in service never answers", async () => {
    const { context, signIn } = await returnFromSignIn();
    await signIn.waitFor({ timeout: 20_000 });
    await context.close();
  }, 40_000);

  const allow = async ({ page, answer }) => {
    answer(200);
    await page.getByRole("button", { name: "Allow", exact: true }).click();
  };
  const never = () => new Promise(() => {});

  it("keeps the workspace away while the browser goes back to the AI app, and offers a way out when it does not", async () => {
    let asked = 0;
    const back = await returnFromSignIn((at) => {
      if (at !== "/oauth/continue") return undefined;
      asked += 1;
      return [204]; // The browser stays where it is.
    });
    const { context, page } = back;
    await allow(back);
    await page.getByRole("heading", { name: "Going back to Claude" }).waitFor();
    expect(await page.getByRole("button").count()).toBe(0);
    expect(await page.getByText("Not finished yet.").count()).toBe(1);
    await page.getByRole("button", { name: "Open Papa." }).waitFor({ timeout: 40_000 });
    expect(await page.getByText("Go back to Claude Code and connect again.").count()).toBe(1);
    // A second visit would break the first one, so the screen asks only once.
    expect(asked).toBe(1);
    await page.getByRole("button", { name: "Open Papa." }).click();
    await page.getByRole("heading", { name: "Going back to Claude" }).waitFor({ state: "detached" });
    expect(new URL(page.url()).pathname).not.toBe("/connect");
    await context.close();
  }, 60_000);

  it("says that a slow start is normal", async () => {
    const { context, page, answer } = await returnFromSignIn((at) => (at === "/v1/orgs" ? never() : undefined));
    answer(200);
    await page.getByText("This can take a minute.").waitFor({ timeout: 10_000 });
    await context.close();
  }, 30_000);

  it("offers a game while it waits, and does not cut a game off when the workspace is ready", async () => {
    let ready;
    let orgs;
    const back = await returnFromSignIn((at) => (at === "/v1/orgs" ? orgs : at === "/oauth/continue" ? [204] : undefined));
    const { context, page } = back;
    await allow(back);
    await page.getByRole("heading", { name: "Going back to Claude" }).waitFor();
    orgs = new Promise((resolve) => { ready = resolve; });
    await page.goto(`${WEB}/`);
    const field = page.getByRole("button", { name: "Play a jump game" });
    const link = page.getByRole("button", { name: "Play a game while you wait" });
    await link.waitFor({ timeout: 10_000 });
    // A stray press does not open or start it.
    await page.keyboard.press("Space");
    await page.mouse.click(200, 300);
    expect(await field.count()).toBe(0);
    await link.click();
    await field.getByText("to play.").waitFor();
    await page.keyboard.press("Space");
    await field.getByText("0 of 8", { exact: true }).waitFor();
    ready([200, { orgs: [{ id: orgId, name: "Test Studio", slug: "test", role: "owner" }], closed: [] }]);
    await page.getByText("Your workspace is ready.").waitFor();
    expect(await field.count()).toBe(1);
    // Nobody jumps, so the game ends, and the workspace opens by itself.
    await page.getByRole("status").getByText("Game over. 0 of 8.").waitFor();
    await field.waitFor({ state: "detached", timeout: 10_000 });
    await context.close();
  }, 40_000);

  it("keeps the game away from people who came to work", async () => {
    let ready;
    let orgs;
    const back = await returnFromSignIn((at) => (at === "/v1/orgs" ? orgs : at === "/oauth/continue" ? [204] : undefined));
    const { context, page } = back;
    await allow(back);
    await page.getByRole("heading", { name: "Going back to Claude" }).waitFor();
    orgs = new Promise((resolve) => { ready = resolve; });
    await page.goto(`${WEB}/`);
    await page.getByText("Loading your workspace.").waitFor();
    const link = page.getByRole("button", { name: "Play a game while you wait" });
    await page.waitForTimeout(1500);
    expect(await link.count()).toBe(0);
    await link.waitFor({ timeout: 10_000 });
    ready([200, { orgs: [{ id: orgId, name: "Test Studio", slug: "test", role: "owner" }], closed: [] }]);
    // Nobody played, so the workspace opens by itself.
    await page.getByText("Loading your workspace.").waitFor({ state: "detached" });
    expect(await page.getByRole("button", { name: "Open workspace" }).count()).toBe(0);
    await context.close();
  }, 30_000);

  it("asks once more when the first read runs out of time, and does not sign the person out", async () => {
    let reads = 0;
    const { context, page, answer } = await returnFromSignIn((at) => {
      if (at !== "/v1/orgs") return undefined;
      reads += 1;
      return reads === 1 ? [500, { message: "Internal Server Error" }] : undefined;
    });
    answer(200);
    await page.getByRole("button", { name: "Allow", exact: true }).waitFor();
    expect(reads).toBeGreaterThan(1);
    await context.close();
  }, 30_000);

  it("lists only the AI apps that are connected", async () => {
    const app = (id, status) => ({ id, status, clientIdUrl: "https://claude.ai/oauth/claude-code-client-metadata", scopeMode: "read_only" });
    const lists = {
      brands: [], products: [], batches: [], creatives: [], shares: [], exports: [], providers: [], events: [], campaigns: [], members: [], invites: [], items: [], changeRequests: [], deleted: [], allBrands: true, remaining: 10,
      yourRole: "owner", grants: [app("new", "active"), app("old", "revoked")],
    };
    const back = await returnFromSignIn((at) => {
      if (at === "/oauth/continue") return [204];
      if (at.endsWith("/billing")) return [200, { locked: false, trial: false }];
      return at.startsWith(`/v1/orgs/${orgId}/`) ? [200, lists] : undefined;
    });
    const { context, page } = back;
    await allow(back);
    await page.getByRole("heading", { name: "Going back to Claude" }).waitFor();
    await page.goto(WEB);
    await page.getByRole("button", { name: "Settings", exact: true }).or(page.getByRole("tab", { name: "Settings" })).first().click();
    await page.getByRole("button", { name: "Disconnect", exact: true }).first().waitFor();
    expect(await page.getByRole("button", { name: "Disconnect", exact: true }).count()).toBe(1);
    expect(await page.getByText("Disconnected", { exact: true }).count()).toBe(0);
    await context.close();
  }, 30_000);
});
