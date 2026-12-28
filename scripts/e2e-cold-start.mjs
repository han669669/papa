#!/usr/bin/env node
/* global fetch, sessionStorage */
// Cold-start test: opens the workspace in three browsers while the a11-dev database is asleep.
//
//   PAPA_E2E_COLD_START=yes npm run test:e2e:cold-start          (live, a11-dev only)
//   npm run test:e2e:cold-start -- --replay <evidence.json>      (offline: judges a saved record again)
//
// A live run makes one person and one workspace, waits up to 20 minutes for the database to pause, and wakes it once.
// It changes no setting and buys nothing. It ends with one of four outcomes, see scripts/cold-start.mjs:
// passed (exit 0), failed (1), not_cold (2), insufficient_evidence (3).
// Exit 4 is a pass that left something behind, such as its test workspace.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright";
import { ENGINES, EXIT_CODES, judge, reader, targetFrom, waitForPause, waitForWake } from "./cold-start.mjs";
import { startSession, withoutSecrets } from "./cold-start-session.mjs";
import { fillCognitoForm } from "./e2e-cognito.mjs";
import { openInbox } from "./e2e-inbox.mjs";

const TOKEN = "papa.auth.access_token";
const REPORT = process.env.PAPA_E2E_REPORT ?? "e2e-cold-start-report.json";

function finish(evidence) {
  const result = judge(evidence);
  console.log(`\n${result.outcome.toUpperCase()}: ${result.summary}\ndatabase before the first request: ${result.database}`);
  for (const reason of result.reasons) console.log(`  - ${reason}`);
  process.exitCode = EXIT_CODES[result.outcome];
  return result;
}

const replay = process.argv.indexOf("--replay");
if (replay > 0) {
  let saved = null;
  try {
    saved = JSON.parse(readFileSync(process.argv[replay + 1], "utf8"));
  } catch {
    console.log("The report could not be read.");
  }
  finish(saved?.evidence);
} else {
  await live();
}

async function live() {
  const STACK = process.env.PAPA_E2E_STACK ?? "PapaDevStack";
  const REGION = process.env.AWS_REGION ?? "ap-southeast-2";
  if (STACK !== "PapaDevStack") throw new Error("Not started: this test runs on PapaDevStack only");
  if (process.env.PAPA_E2E_COLD_START !== "yes") throw new Error("Not started: a live run needs PAPA_E2E_COLD_START=yes");
  const aws = (...args) => JSON.parse(execFileSync("aws", [...args, "--region", REGION, "--output", "json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) || "null");
  const outputs = Object.fromEntries(aws("cloudformation", "describe-stacks", "--stack-name", STACK).Stacks[0].Outputs.map((o) => [o.OutputKey, o.OutputValue]));
  const target = targetFrom(outputs.DbClusterArn, aws("sts", "get-caller-identity").Account);
  if (target.region !== REGION) throw new Error("Not started: the database is in another region");
  const read = reader(async (...args) => aws(...args), target);
  const { WebUrl: WEB, ApiUrl: API, UserPoolId: POOL } = outputs;

  // The clean-up needs a code from a real mailbox. Checked before anything is made, so no workspace is left behind.
  const inbox = await openInbox();
  if (inbox.mode !== "agentmail") throw new Error(`Not started: the clean-up needs a mailbox (${inbox.reason})`);
  const email = inbox.address("e2e-cold");
  const password = `E2e-${randomBytes(12).toString("base64url")}9aA`;
  const engines = { chromium, webkit, firefox };
  const open = [];
  const problems = [];
  const evidence = { target, waitedForPause: null, firstRequestAt: null, browsers: [], events: [], capacity: [] };
  let token;
  let org;
  const safe = (err, length = 160) => withoutSecrets(err?.stderr || err?.message || err, [token, password]).slice(0, length);
  const rest = (path, init = {}) => fetch(`${API}${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...init.headers } });

  /** One person opens the workspace. Every answer to the first read is kept with its time. */
  async function visit(engine) {
    const seen = { engine, reads: [], opened: null, signedIn: null, openedAt: null, openedAfterMs: null, fault: null };
    evidence.browsers.push(seen);
    let page;
    try {
      const browser = await engines[engine].launch();
      open.push(browser);
      const context = await browser.newContext({ viewport: { width: engine === "webkit" ? 390 : 1024, height: 800 } });
      page = await context.newPage();
      await startSession(page, WEB, TOKEN, token);
      // The first request to the API is what can wake the database. A page load before it does not count.
      page.on("request", (r) => {
        if (new URL(r.url()).origin === new URL(API).origin && r.method() !== "OPTIONS") evidence.firstRequestAt ??= new Date().toISOString();
      });
      page.on("response", (r) => {
        if (new URL(r.url()).pathname === "/v1/orgs" && r.request().method() === "GET") seen.reads.push({ status: r.status(), at: new Date().toISOString() });
      });
      const start = Date.now();
      // From here a fault is a fault of the app. Before, it is a fault of the test, and "opened" stays unknown.
      seen.opened = false;
      await page.goto(WEB, { timeout: 30_000 });
      await page.getByRole("button", { name: "Settings", exact: true }).first().waitFor({ timeout: 90_000 });
      seen.opened = true;
      seen.openedAt = new Date().toISOString();
      seen.openedAfterMs = Date.parse(seen.openedAt) - start;
    } catch (err) {
      seen.fault = safe(err).split("\n")[0];
    }
    // Still signed in: the same token, the way out on the screen, and an answer to one more read with it. A check that
    // could not be made leaves the result unknown.
    const kept = await page?.evaluate((key) => sessionStorage.getItem(key), TOKEN).catch(() => undefined);
    if (kept !== undefined && kept !== token) seen.signedIn = false;
    else if (seen.opened && kept === token) {
      const way = await page.getByRole("button", { name: "Sign out", exact: true }).first().isVisible();
      const again = (await rest("/v1/orgs").catch(() => null))?.status;
      if (way && again === 200) seen.signedIn = true;
      else if (!way || again === 401 || again === 403) seen.signedIn = false;
    }
    console.log(`info  ${engine}: ${seen.opened ? `open after ${(seen.openedAfterMs / 1000).toFixed(1)}s` : "did not open"}, signed in ${seen.signedIn}`);
  }

  let made = false;
  try {
    aws("cognito-idp", "admin-create-user", "--user-pool-id", POOL, "--username", email, "--message-action", "SUPPRESS", "--user-attributes", `Name=email,Value=${email}`, "Name=email_verified,Value=true");
    made = true;
    aws("cognito-idp", "admin-set-user-password", "--user-pool-id", POOL, "--username", email, "--password", password, "--permanent");
    const browser = await chromium.launch();
    open.push(browser);
    const page = await browser.newPage();
    await page.goto(new URL("/sign-in", WEB).href);
    await page.getByRole("button", { name: "Sign in", exact: true }).click({ timeout: 45_000 });
    await page.waitForURL((url) => url.origin !== new URL(WEB).origin, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await fillCognitoForm(page, { email, password });
    await page.getByRole("button", { name: "Sign out", exact: true }).waitFor({ timeout: 90_000 });
    token = await page.evaluate((key) => sessionStorage.getItem(key), TOKEN);
    for (let i = 0; i < 30 && !org; i += 1) {
      org = (await (await rest("/v1/orgs")).json()).orgs?.[0];
      if (!org) await page.waitForTimeout(1000);
    }
    if (!org) throw new Error("the test person has no workspace");
    // Without a plan the workspace does not open on its home page.
    execFileSync("node", [fileURLToPath(new URL("house-plan.mjs", import.meta.url)), "--org", org.id, "--plan", "solo", "--name", org.name, "--apply"], { stdio: "pipe" });
    // An open page can ask the API again and keep the database awake.
    await browser.close();

    console.log("info  waiting for the database to pause, up to 20 minutes");
    const quiet = await waitForPause({ target, read });
    evidence.waitedForPause = quiet.state;
    Object.assign(evidence, { events: quiet.events, capacity: quiet.capacity });
    console.log(`info  the database looks ${quiet.state}`);
    if (quiet.state === "asleep") {
      await Promise.all(ENGINES.map(visit));
      console.log("info  waiting for the records of AWS, up to 10 minutes");
      Object.assign(evidence, await waitForWake({ target, read, browsers: evidence.browsers, firstRequestAt: evidence.firstRequestAt ?? new Date().toISOString(), limitMs: evidence.firstRequestAt ? undefined : 0 }));
    }
  } catch (err) {
    problems.push(`setup: ${safe(err, 200)}`);
  } finally {
    for (const browser of open) await browser.close().catch(() => {});
    if (org) await removeWorkspace().catch((err) => problems.push(`clean-up: ${safe(err)}`));
    if (made) {
      try {
        aws("cognito-idp", "admin-delete-user", "--user-pool-id", POOL, "--username", email);
      } catch (err) {
        problems.push(`clean-up: ${safe(err)}`);
      }
    }
  }
  const result = finish(evidence);
  for (const problem of problems) console.log(`  ! ${problem}`);
  if (problems.length && result.outcome === "passed") process.exitCode = 4;
  // The report holds the database ARN. It is ignored by Git and must stay out of public files.
  writeFileSync(REPORT, JSON.stringify({ stack: STACK, ranAt: new Date().toISOString(), result, problems, evidence }, null, 2));

  /** Deletes only the workspace that this run made. A new device needs the six digits from the inbox first. */
  async function removeWorkspace() {
    await inbox.skipOld(email);
    const asked = await rest("/v1/security/email-code", { method: "POST" });
    if (asked.status !== 200) throw new Error(`the email code was not sent (${asked.status}), so the empty test workspace stays`);
    const mail = await inbox.next(email, "han@heypapa.pro", (subject) => /^\d{6} is your Papa\. code$/.test(subject));
    if (!mail) throw new Error("no email code came, so the empty test workspace stays");
    const proved = await rest("/v1/security/email-code/verify", { method: "POST", body: JSON.stringify({ code: mail.subject.slice(0, 6) }) });
    const headers = { "x-papa-device": (await proved.json()).deviceToken ?? "" };
    const body = JSON.stringify({ confirmSlug: org.slug });
    const shut = await rest(`/v1/orgs/${org.id}`, { method: "DELETE", headers, body });
    const gone = await rest(`/v1/orgs/${org.id}/closed`, { method: "DELETE", headers, body });
    // The code made this device a trusted one. Forget it while the sign-in still works.
    const forgot = await rest("/v1/security/devices", { method: "DELETE" });
    if (gone.status === 202) throw new Error(`the removal of the test workspace ${org.id} is not finished; the daily task tries again`);
    if (gone.status !== 200) throw new Error(`the test workspace ${org.id} stays (${shut.status}, ${gone.status})`);
    if (forgot.status !== 200) throw new Error(`the trusted device of the test person stays (${forgot.status})`);
  }
}
