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

  /** Signs in from the approval screen and stops while the sign-in service still holds its answer. */
  const returnFromSignIn = async () => {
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
});
