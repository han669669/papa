/* global Buffer */
// Offline tests of the production release and rollback. AWS and GitHub are simulated (scripts/fixtures/fake-production.mjs).
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keysOf, readObject } from "../fixtures/fake-aws.mjs";
import { APPROVER, COMMIT, OLD, STARTER, production, template } from "../fixtures/fake-production.mjs";
import { assetsOf, judge, judgeMigration, launchChanges, launchSettings, partsOf } from "./changes.mjs";
import { checkTime, describeReport } from "./evidence.mjs";
import { approvalWords, changesApp, readRequest } from "./guards.mjs";
import { phase } from "./release.mjs";
import { redact, withoutAccess } from "./store.mjs";

const POLICY = { ...JSON.parse(readFileSync(new URL("policy.json", import.meta.url), "utf8")), approverIds: [APPROVER] };
const ORDER = { release: ["database", "stack", "websites", "verify"], rollback: ["websites", "stack", "verify"] };
const ROLE = { preview: "ProdPreviewRole", database: "ProdMigrateRole" };
let dir;
let world;
let nextRun;

beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "papa-prod-test-")); world = production(dir); nextRun = 9001; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function start(kind, inputs = {}) {
  const run = String((nextRun += 1));
  const env = {
    PAPA_RELEASE_KIND: kind, PAPA_PROD_RELEASES: "on", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: run, GITHUB_SHA: COMMIT,
    GITHUB_REPOSITORY: "han669669/papa", GH_TOKEN: "t", AWS_REGION: "ap-southeast-2", RUNNER_TEMP: path.join(dir, `runner-${run}`), PAPA_PROD_RELEASE_BUCKET: "release-records", GITHUB_ACTIONS: "true",
    INPUT_COMMIT: COMMIT, INPUT_SCOPE: "everything", ...(kind === "release" ? { INPUT_ALLOW_LAUNCH_CHANGE: "false" } : { INPUT_RETIRED: "stop", INPUT_OLD_API_WORKS_WITH_NEW_DATABASE: "false" }), ...inputs,
  };
  const go = (name, given = {}) => {
    world.role = ROLE[name] ?? "ProdDeployRole";
    return phase(name, {
      env, root: world.root, policy: POLICY, aws: world.aws, git: world.git, github: world.githubRead, command: world.command, fetch: world.fetch, now: () => world.time, sleep: async (ms) => { world.time += ms; }, pause: () => {},
      allowTemporary: true, log: (line) => world.logs.push(line), browser: async () => ({ newPage: async () => ({ on: () => {}, goto: async () => {}, getByRole: () => ({ or: () => ({ first: () => ({ waitFor: async () => { if (world.browserFails) throw new Error("no"); } }) }) }) }), close: async () => {} }), ...given,
    });
  };
  const job = { env, run, go, digest: null };
  job.preview = async () => { const { digest, manifest } = await go("preview"); env.PAPA_PREVIEW_DIGEST = digest; return manifest; };
  job.approve = (change = {}) => {
    const words = `${kind === "release" ? `release ${env.INPUT_SCOPE} ${COMMIT.slice(0, 16)}` : `roll back ${env.INPUT_SCOPE} run ${env.INPUT_RELEASE}`} preview ${env.PAPA_PREVIEW_DIGEST.slice(0, 16)}`;
    world.approvals = [{ state: "approved", comment: words, user: { id: APPROVER }, environments: [{ name: "production" }], ...change }];
  };
  /** Runs the steps as the workflow does: a fault stops the next ones, and "finish" always runs once "begin" was good. */
  job.release = async (hooks = {}) => {
    const steps = {};
    let fault = null;
    await go("begin");
    steps.begin = { outcome: "success" };
    const parts = { websites: ["websites"], web: ["websites"], marketing: ["websites"], stack: ["stack"], "stack-and-database": ["database", "stack"], everything: ["database", "stack", "websites"] }[env.INPUT_SCOPE];
    for (const name of ORDER[kind]) {
      if (fault || (name !== "verify" && !parts.includes(name))) { steps[name] = { outcome: "skipped" }; continue; }
      try { hooks[name]?.(); await go(name); steps[name] = { outcome: "success" }; } catch (error) { fault = error; steps[name] = { outcome: "failure" }; }
      if (hooks.vanish === name) return { vanished: true };
    }
    env.PAPA_STEPS = JSON.stringify(steps);
    let end = null;
    try { await go("finish"); } catch (error) { end = error; }
    return { fault, end, steps, result: record(run, "result") };
  };
  job.all = async (hooks) => { await go("check"); await job.preview(); job.approve(); return job.release(hooks); };
  return job;
}
const record = (run, name) => JSON.parse(world.records.get(`releases/${run.padStart(19, "0")}/${name}.json`) ?? "null");
const CHANGES = ["cloudformation execute-change-set", "cloudfront create-invalidation", "s3api delete-object"];
const changed = () => world.calls.filter(({ call, bucket }) => CHANGES.includes(call) || call.includes("--apply") || call.includes("publish-assets") || (call === "s3api put-object" && bucket !== "release-records"));
const homePage = () => readObject(dir, "papaprodstack-marketingbucket-test", "index.html").bytes.toString();

describe("who can start a production run", () => {
  const good = () => start("release").env;
  it.each([
    ["the switch is off", { PAPA_PROD_RELEASES: "" }, /switched off/],
    ["a push starts it", { GITHUB_EVENT_NAME: "push" }, /only by hand/],
    ["a pull request starts it", { GITHUB_EVENT_NAME: "pull_request_target" }, /only by hand/],
    ["another branch", { GITHUB_REF: "refs/heads/feature" }, /only from main/],
    ["a tag", { GITHUB_REF: "refs/tags/v1" }, /only from main/],
    ["a second attempt", { GITHUB_RUN_ATTEMPT: "2" }, /old approval/],
    ["a short commit", { INPUT_COMMIT: "abc1234" }, /full commit id/],
    ["an older commit", { INPUT_COMMIT: OLD }, /not the newest/],
    ["an unknown scope", { INPUT_SCOPE: "all; rm -rf /" }, /scope/],
    ["a scope from the prototype", { INPUT_SCOPE: "constructor" }, /scope/],
    ["a strange flag", { INPUT_ALLOW_LAUNCH_CHANGE: "yes" }, /true or false/],
  ])("refuses when %s", (_, change, reason) => expect(() => readRequest({ ...good(), ...change }, "release")).toThrow(reason));
  it.each([
    ["no release", { INPUT_RELEASE: "" }, /run number/],
    ["a path as release", { INPUT_RELEASE: "../1" }, /run number/],
    ["a bad copy", { INPUT_RELEASE: "9", INPUT_WEBSITE_COPY: "../../x" }, /copy id/],
    ["a bad choice", { INPUT_RELEASE: "9", INPUT_RETIRED: "delete" }, /retired/],
    ["a database scope", { INPUT_RELEASE: "9", INPUT_SCOPE: "stack-and-database" }, /scope/],
  ])("refuses a rollback with %s", (_, change, reason) => expect(() => readRequest({ ...start("rollback").env, ...change }, "rollback")).toThrow(reason));
  it("stops every phase, not only the first", async () => {
    const job = start("release");
    job.env.GITHUB_REF = "refs/heads/x";
    for (const name of ["check", "preview", "begin", "database", "stack", "websites", "verify", "finish"]) await expect(job.go(name)).rejects.toThrow(/only from main/);
    expect(world.calls).toEqual([]);
  });
});

describe("the check before any AWS session", () => {
  const fails = async (reason) => { await expect(start("release").go("check")).rejects.toThrow(reason); expect(world.calls).toEqual([]); };
  it("passes when all is in order", async () => expect(await start("release").go("check")).toMatchObject({ passed: 76, commit: COMMIT }));
  it("stops for a failed CI", () => { world.ci = "failure"; return fails(/CI did not pass/); });
  it("stops when CI never ran", () => { world.github["/actions/workflows/ci.yml/runs"] = { workflow_runs: [] }; return fails(/CI did not pass/); });
  it("stops when the dev workflow skipped its deploy", () => { world.dev = "skipped"; return fails(/did not deploy/); });
  it("stops with no live test", () => { world.statuses = {}; world.changedFiles = ["docs/a.md"]; return fails(/No full live test/); });
  it("stops for a live test without images", () => { world.statuses[COMMIT][0].description = `65/65 images=no skipped=11 sha256=${"e".repeat(64)}`; return fails(/did not pass in full/); });
  it("stops for a live test with too few steps", () => { world.statuses[COMMIT][0].description = `12/12 images=yes skipped=0 sha256=${"e".repeat(64)}`; return fails(/did not pass in full/); });
  it("lets a newer failed test win", () => { world.statuses[COMMIT].unshift({ context: "papa/live-test-images", state: "failure", description: "" }); return fails(/did not pass in full/); });
  it("accepts an older test when only documents changed", async () => {
    world.statuses = { [OLD]: world.statuses[COMMIT] };
    world.changedFiles = ["docs/progress.md", "scripts/production/release.mjs"];
    expect(await start("release").go("check")).toMatchObject({ commit: OLD });
  });
  it.each(["services/pixels/handler.py", "package-lock.json", "infra/lib/papa-stack.ts", "apps/web/src/App.tsx"])("wants a new test after a change of %s", (file) => {
    world.statuses = { [OLD]: world.statuses[COMMIT] };
    world.changedFiles = [file];
    expect(changesApp(file)).toBe(true);
    return fails(/these files changed/);
  });
  it("stops when the checkout is another commit or is changed", async () => {
    world.head = OLD; await fails(/not at the approved commit/);
    world.head = COMMIT; world.dirty = " M a"; await fails(/changes that are not/);
  });
  const environment = async (change) => { const now = await world.githubRead("/environments/production"); change(now); world.github["/environments/production"] = now; };
  it.each([
    ["no reviewer", (now) => { now.protection_rules = []; }, /only reviewer/],
    ["an agent's account as reviewer", (now) => { now.protection_rules[1].reviewers[0].reviewer = { id: STARTER }; }, /only reviewer/],
    ["a team as second reviewer", (now) => { now.protection_rules[1].reviewers.push({ type: "Team", reviewer: { id: APPROVER } }); }, /only reviewer/],
    ["self-review", (now) => { now.protection_rules[1].prevent_self_review = false; }, /person who started/],
    ["an administrator who can skip", (now) => { now.can_admins_bypass = true; }, /administrator/],
    ["no word about administrators", (now) => { delete now.can_admins_bypass; }, /administrator/],
    ["every branch", (now) => { now.deployment_branch_policy = null; }, /main only/],
  ])("stops for an environment with %s", async (_, change, reason) => { await environment(change); await fails(reason); });
  it("stops when the environment does not exist or cannot be read", () => { world.github["/environments/production"] = new Error("GitHub answered 404"); return fails(/404/); });
  it("stops for a second branch", () => { world.github["/environments/production-preview/deployment-branch-policies"] = { branch_policies: [{ name: "main" }, { name: "*" }] }; return fails(/main only/); });
  it("stops while the policy has no approver, as in the repository now", async () => {
    await expect(start("release").go("check", { policy: { ...POLICY, approverIds: [] } })).rejects.toThrow(/No approver/);
    await expect(start("release").go("check", { policy: { ...POLICY, approverIds: [STARTER] } })).rejects.toThrow(/no agent can use/);
  });
});

describe("the preview", () => {
  it("shows every part and changes nothing", async () => {
    const manifest = await start("release").preview();
    expect(manifest.baseline.websites.web.commit).toBe("6a2dfb2");
    expect(manifest.baseline.stack).toMatchObject({ commit: "d3bda71", status: "UPDATE_COMPLETE" });
    expect(manifest.stack.rows.map(({ id }) => id)).toEqual(["ApiFunction", "PixelFunction"]);
    expect(manifest.database).toMatchObject([{ file: "0050_new_column.sql", verdict: "additive" }]);
    expect(manifest.websites.join("\n")).toMatch(/change index\.html/);
    expect(changed()).toEqual([]);
    expect(world.calls.every(({ role }) => role === "ProdPreviewRole")).toBe(true);
  });
  const stops = async (inputs, reason) => { await expect(start("release", inputs).preview()).rejects.toThrow(/cannot be approved/); expect(world.logs.join("\n")).toMatch(reason); expect(changed()).toEqual([]); expect([...world.records.keys()].some((key) => key.endsWith("manifest.json"))).toBe(false); };
  it("stops when the database would be removed", () => { delete world.next.Resources.Database; return stops({}, /Database .*would be removed/); });
  it("stops when a protected resource may be replaced", () => {
    world.next = { ...world.next, Resources: { ...world.next.Resources, UserPool: { ...world.next.Resources.UserPool, Extra: 1 } } };
    world.faults["cloudformation describe-change-set"] = () => ({ Status: "CREATE_COMPLETE", ExecutionStatus: "AVAILABLE", Changes: [{ ResourceChange: { Action: "Modify", LogicalResourceId: "UserPool", ResourceType: "AWS::Cognito::UserPool", Replacement: "Conditional", Details: [] } }] });
    return stops({}, /cannot say before the release/);
  });
  it("stops when billing settings change without a choice for it", async () => { world.next = template("two", {}, "off"); await stops({}, /BILLING_CHECKOUT/); });
  it("allows it with that choice", async () => { world.next = template("two", {}, "off"); expect((await start("release", { INPUT_ALLOW_LAUNCH_CHANGE: "true" }).preview()).launch).toEqual(["ApiFunction: BILLING_CHECKOUT"]); });
  it("stops when the switch for paid plans cannot be read", () => { world.paid = { old: "maybe", now: "maybe" }; return stops({ INPUT_SCOPE: "websites" }, /cannot be read/); });
  it("stops when paid plans change on the website", () => { world.paid.now = "false"; return stops({ INPUT_SCOPE: "websites" }, /PAID_PLANS_OPEN/); });
  it("stops for new migrations in a scope without the database", () => stops({ INPUT_SCOPE: "stack" }, /scope with the database/));
  it("stops when the database has no good backups", () => { world.database.BackupRetentionPeriod = 1; return stops({}, /no backups/); });
  it("stops for a migration that can lose data", () => { rmSync(dir, { recursive: true }); world = production(dir, { migrations: { "0050_x.sql": "ALTER TABLE brands DROP COLUMN name;" } }); return stops({}, /lose data/); });
  it("says what a release of only the websites leaves out", async () => {
    const manifest = await start("release", { INPUT_SCOPE: "websites" }).preview();
    expect(manifest.leftOut).toMatchObject({ stack: 1, database: 1 });
    expect(manifest.warnings.join()).toMatch(/older API/);
    expect(manifest.stack).toBeUndefined();
    expect(world.calls.some(({ call }) => call.includes("change-set"))).toBe(false);
  });
  it.each([
    ["another account", () => { world.account = "2".repeat(12); }, /not the production stack/],
    ["another role", () => { world.aws = ((real) => (...args) => (args[0] === "sts" ? { Account: "1".repeat(12), Arn: `arn:aws:sts::${"1".repeat(12)}:assumed-role/PapaGithubDeployStack-DevDeployRole1-X/s` } : real(...args)))(world.aws); }, /not the ProdPreviewRole/],
    ["the addresses of dev", () => { world.website.outputs.WebPublicUrl = "https://dev.example.com"; }, /production addresses/],
    ["a stack in trouble", () => { world.stack.status = "UPDATE_ROLLBACK_FAILED"; }, /UPDATE_ROLLBACK_FAILED/],
  ])("stops for %s", async (_, change, reason) => { change(); await expect(start("release").preview()).rejects.toThrow(reason); expect(changed()).toEqual([]); });
  it("stops in another region", async () => { const job = start("release"); job.env.AWS_REGION = "us-east-1"; await expect(job.preview()).rejects.toThrow(/Sydney/); });
  it("gives the build no AWS session and no GitHub token", () => {
    expect(withoutAccess({ PATH: "p", AWS_SECRET_ACCESS_KEY: "x", AWS_SESSION_TOKEN: "x", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x", GH_TOKEN: "x", PAPA_PROD_RELEASE_BUCKET: "x" })).toEqual({ PATH: "p" });
  });
});

describe("the approval", () => {
  const refused = async (prepare, reason) => {
    const job = start("release");
    await job.preview();
    job.approve();
    await prepare(job);
    await expect(job.go("begin")).rejects.toThrow(reason);
    expect(changed()).toEqual([]);
    expect(record(job.run, "approved")).toBeNull();
    // Without a good "begin" no later phase does anything.
    for (const name of ["database", "stack", "websites", "verify", "finish"]) await expect(job.go(name)).rejects.toThrow(/no checked approval/);
  };
  it("has words that the output never hides, also when a checksum is all digits", () => {
    const words = approvalWords({ kind: "release", scope: "websites", commit: "1".repeat(40) }, "2".repeat(64));
    expect(redact(words)).toBe(words);
  });
  it("is needed", () => refused(() => { world.approvals = []; }, /no single approval/));
  it.each([
    ["a rejection", { state: "rejected" }, /no single approval/],
    ["another person", { user: { id: 7 } }, /not from the approver/],
    ["the account of the agents", { user: { id: STARTER } }, /not from the approver/],
    ["no words", { comment: "" }, /not exactly/],
    ["words for another scope", { comment: `release websites ${COMMIT.slice(0, 16)} preview 0000000000000000` }, /not exactly/],
    ["another environment", { environments: [{ name: "production-preview" }] }, /no single approval/],
  ])("is refused with %s", (_, change, reason) => refused((job) => job.approve(change), reason));
  it("is refused when the approver started the run", () => refused((job) => { world.github[`/actions/runs/${job.run}`] = { head_sha: COMMIT, event: "workflow_dispatch", head_branch: "main", run_attempt: 1, actor: { id: APPROVER }, triggering_actor: { id: APPROVER } }; }, /cannot approve/));
  it("is refused when main went on during the wait", () => refused(() => { world.newest = "d".repeat(40); }, /another newest commit/));
  it("is refused after a day", () => refused(() => { world.time += 25 * 3_600_000; }, /older than 24 hours/));
  it("is refused when the preview was changed", () => refused((job) => { const key = `previews/${job.run}/manifest.json`; world.records.set(key, Buffer.from(`${world.records.get(key)} `)); }, /not the one that was approved/));
  it("is refused when the build was changed", () => refused((job) => { world.records.set(`previews/${job.run}/bundle.tar`, Buffer.from("other")); }, /stored build/));
  it("is refused with other inputs", () => refused((job) => { job.env.INPUT_ALLOW_LAUNCH_CHANGE = "true"; }, /another request/));
  it("is refused when production changed after the preview", () => refused(() => { world.stack.updated = "2026-12-29T12:30:00Z"; }, /changed after the preview/));
  it("is refused when the protection was removed after the preview", () => refused(() => { world.github["/environments/production"] = { protection_rules: [] }; }, /main only/));
  it("is refused when the old code is gone", () => refused(() => { world.assets.clear(); }, /404/));
  it("is refused when an alarm is open", () => refused(() => { world.alarms[0].StateValue = "ALARM"; }, /open alarm/));
  it("is refused when the state before cannot be saved", () => refused(() => { world.damage = (key, bytes) => (key.endsWith("before.json") ? Buffer.from("broken") : bytes); }, /other content/));
});

describe("a release", () => {
  it("does the whole work in order and records it", async () => {
    const job = start("release");
    const { fault, end, result } = await job.all();
    expect([fault, end]).toEqual([null, null]);
    expect(result).toMatchObject({ ok: true, parts: { stack: { commit: COMMIT }, database: { migration: "0050_new_column.sql" }, websites: { ok: true } } });
    const order = changed().map(({ call }) => call);
    const at = (text) => order.findIndex((call) => call.includes(text));
    expect(at("--apply")).toBeLessThan(at("publish-assets"));
    expect(at("publish-assets")).toBeLessThan(at("execute-change-set"));
    expect(at("execute-change-set")).toBeLessThan(at("put-object"));
    expect(order).not.toContain("s3api delete-object");
    expect(homePage()).toContain("twotwo22");
    // The old versioned files stay.
    expect(keysOf(dir, "papaprodstack-webbucket-test")).toContain("assets/index-oneone11.js");
    expect(world.time - Date.parse("2026-12-29T12:00:00Z")).toBeGreaterThanOrEqual(15 * 60_000);
    // Only the migration role touched the database, and only the deploy role the rest.
    expect(changed().filter(({ call }) => call.includes("prod-db-init")).every(({ role }) => role === "ProdMigrateRole")).toBe(true);
    // The next preview proves its baseline from this record.
    const later = await start("release").preview();
    expect(later.baseline.stack).toMatchObject({ commit: COMMIT, source: expect.stringMatching(/proved by the template/) });
    expect(later.baseline.websites.web.commit).toBe(COMMIT);
    expect(later.database).toEqual([]);
  });
  it("does not call a part changed that had nothing to do", async () => {
    world.applied.push("0050_new_column.sql");
    world.next = template("one");
    const { result } = await start("release", { INPUT_SCOPE: "stack-and-database" }).all();
    expect(result).toMatchObject({ ok: true, changed: [], parts: { stack: { commit: COMMIT }, database: { ran: [] } } });
  });
  it("of websites that are already live is not called a change", async () => {
    expect((await start("release", { INPUT_SCOPE: "websites" }).all()).result.changed).toEqual(["websites"]);
    expect((await start("release", { INPUT_SCOPE: "websites" }).all()).result).toMatchObject({ ok: true, changed: [] });
  });
  it("of the websites alone touches nothing else", async () => {
    const { result } = await start("release", { INPUT_SCOPE: "websites" }).all();
    expect(result.ok).toBe(true);
    expect(changed().every(({ call }) => ["s3api put-object", "cloudfront create-invalidation"].includes(call))).toBe(true);
    expect(world.stack.template).toEqual(template("one"));
  });
  it("stops before the first upload when the website copy cannot be stored", async () => {
    world.damage = (key, bytes) => (key.startsWith("website-copies/") ? Buffer.from("broken") : bytes);
    const { fault, end, result } = await start("release", { INPUT_SCOPE: "websites" }).all();
    expect(fault.message).toMatch(/other content/);
    expect(end).not.toBeNull();
    expect(result).toMatchObject({ ok: false, changed: [], failed: ["websites"] });
    expect(homePage()).toContain("oneone11");
  });
  it("does not run other AWS changes than the approved ones", async () => {
    const { fault, result } = await start("release", { INPUT_SCOPE: "stack-and-database" }).all({ stack: () => { world.faults["cloudformation describe-change-set"] = () => ({ Status: "CREATE_COMPLETE", ExecutionStatus: "AVAILABLE", Changes: [] }); } });
    expect(fault.message).toMatch(/other changes than the approved/);
    expect(result.parts.stack).toBeUndefined();
    expect(world.calls.some(({ call }) => call === "cloudformation execute-change-set")).toBe(false);
  });
  it("runs no migration that the preview did not name", async () => {
    world.extraMigrations = ["0051_surprise.sql"];
    const { fault, steps } = await start("release").all();
    expect(fault.message).toMatch(/0051_surprise/);
    expect(steps).toMatchObject({ stack: { outcome: "skipped" }, websites: { outcome: "skipped" } });
    expect(world.applied).toHaveLength(1);
  });
  it("leaves the stack and the websites alone when a migration fails", async () => {
    world.migrationFails = true;
    const { result } = await start("release").all();
    expect(result).toMatchObject({ ok: false, changed: ["database"], failed: ["database"] });
    expect(world.stack.template).toEqual(template("one"));
    expect(homePage()).toContain("oneone11");
  });
  it("knows when AWS took a failed stack update back", async () => {
    world.stackFails = "UPDATE_ROLLBACK_COMPLETE";
    const { fault, result } = await start("release").all();
    expect(fault.message).toMatch(/AWS put the old version back/);
    expect(result.changed).toEqual(["database"]);
    expect(homePage()).toContain("oneone11");
  });
  it("sends a stack that stopped to the guide", async () => {
    world.stackFails = "UPDATE_ROLLBACK_FAILED";
    const { fault, result } = await start("release").all();
    expect(fault.message).toMatch(/A stack that stopped/);
    expect(result.changed).toContain("stack");
    await expect(start("release").preview()).rejects.toThrow(/UPDATE_ROLLBACK_FAILED/);
  });
  it("waits for no second release while the websites are locked", async () => {
    const lock = JSON.stringify({ state: "held", action: "deploy", release: "20261229T115900Z-00000000", expiresAt: world.time + 3_000_000, changed: false, last: null });
    world.role = "x";
    const { putObject } = await import("../fixtures/fake-aws.mjs");
    putObject(dir, "papaprodstack-webbucket-test", ".papa-release/lock.json", lock, { ContentType: "application/json" });
    const { fault, result } = await start("release", { INPUT_SCOPE: "websites" }).all();
    expect(fault.message).toMatch(/Another release is running/);
    expect(result.changed).toEqual([]);
    expect(homePage()).toContain("oneone11");
  });
  it("refuses a narrower release after an interrupted one, and finishes it with the same scope", async () => {
    expect(await start("release").all({ vanish: "database" })).toEqual({ vanished: true });
    const narrow = start("release", { INPUT_SCOPE: "websites" });
    await narrow.preview(); narrow.approve();
    await expect(narrow.go("begin")).rejects.toThrow(/did not finish/);
    const again = await start("release").all();
    expect(again.result).toMatchObject({ ok: true, parts: { database: { ran: [] } } });
  });
});

describe("the checks after a release", () => {
  const bad = async (change, reason) => {
    const { fault, result } = await start("release", { INPUT_SCOPE: "websites" }).all({ verify: change });
    expect(fault?.message).toMatch(reason);
    expect(result).toMatchObject({ ok: false, failed: ["verify"] });
    // No rollback by itself.
    expect(homePage()).toContain("twotwo22");
    expect(world.logs.join("\n")).toMatch(/start "Roll back production" with release \d+ and scope websites/);
  };
  it("fails when a public address is wrong twice", () => bad(() => { world.publicFault = (url) => (url.endsWith("/health") ? 503 : null); }, /API health: answered 503/));
  it("fails when the app does not open in a browser", () => bad(() => { world.browserFails = true; }, /did not open in a browser/));
  it("fails for a new alarm", () => bad(() => { world.alarms = [{ ...world.alarms[0], StateValue: "ALARM" }]; }, /new alarm/));
  it("fails when an alarm was switched off", () => bad(() => { world.alarms = [{ ...world.alarms[0], ActionsEnabled: false }]; }, /missing or off/));
  it("fails for too many faults of the API", () => bad(() => { world.counts.api = 5; }, /5 server faults/));
  it("fails for too many faults of functions", () => bad(() => { world.counts.functions = 3; }, /3 faults of functions/));
  it("fails for a function that is not ready", () => bad(() => { world.functionState = "Failed"; }, /is Failed/));
  it("fails when CloudWatch gives no answer", () => bad(() => { world.faults["cloudwatch get-metric-data"] = () => ({ MetricDataResults: [] }); }, /did not answer/));
  it("accepts one slow answer", async () => {
    let first = true;
    const { result } = await start("release", { INPUT_SCOPE: "websites" }).all({ verify: () => { world.publicFault = (url) => { if (first && url.endsWith("/health")) { first = false; return 503; } return null; }; } });
    expect(result.ok).toBe(true);
  });
});

describe("a rollback", () => {
  const released = async () => { const job = start("release"); expect((await job.all()).result.ok).toBe(true); world.calls.length = 0; return job.run; };
  it("puts the websites and the stack back, and leaves the database", async () => {
    const run = await released();
    const job = start("rollback", { INPUT_RELEASE: run });
    const { fault, end, result } = await job.all();
    expect([fault, end]).toEqual([null, null]);
    expect(result).toMatchObject({ ok: true, kind: "rollback", parts: { stack: { commit: "d3bda71" }, websites: { ok: true } } });
    expect(world.stack.template).toEqual(template("one"));
    expect(homePage()).toContain("oneone11");
    expect(world.applied).toContain("0050_new_column.sql");
    expect(world.calls.some(({ call }) => call.includes("prod-db-init") || call.includes("delete") || call.startsWith("rds restore"))).toBe(false);
    // Websites first: the old pages work with the newer API.
    const order = changed().map(({ call }) => call);
    expect(order.indexOf("s3api put-object")).toBeLessThan(order.indexOf("cloudformation execute-change-set"));
  });
  it.each([["marketing", "marketing"], ["web", "web"]])("puts only %s back", async (scope, name) => {
    const run = await released();
    const { result } = await start("rollback", { INPUT_RELEASE: run, INPUT_SCOPE: scope }).all();
    expect(result.ok).toBe(true);
    expect(world.stack.template).toEqual(template("two"));
    expect(new Set(changed().filter(({ call }) => call === "s3api put-object").map(({ bucket }) => bucket))).toEqual(new Set([`papaprodstack-${name}bucket-test`]));
  });
  it("can itself be undone", async () => {
    const run = await released();
    const back = start("rollback", { INPUT_RELEASE: run, INPUT_SCOPE: "stack" });
    await back.all();
    const { result } = await start("rollback", { INPUT_RELEASE: back.run, INPUT_SCOPE: "stack" }).all();
    expect(result.ok).toBe(true);
    expect(world.stack.template).toEqual(template("two"));
  });
  it("works while main goes on", async () => {
    const run = await released();
    world.newest = "d".repeat(40);
    expect((await start("rollback", { INPUT_RELEASE: run }).all()).result.ok).toBe(true);
  });
  it("needs its own approval", async () => {
    const run = await released();
    const job = start("rollback", { INPUT_RELEASE: run });
    await job.preview();
    await expect(job.go("begin")).rejects.toThrow(/no single approval|not exactly/);
    expect(changed()).toEqual([]);
  });
  it("works while production is not healthy", async () => {
    const run = await released();
    world.alarms[0].StateValue = "ALARM"; world.functionState = "Failed";
    const { steps } = await start("rollback", { INPUT_RELEASE: run }).all({ verify: () => { world.functionState = "Active"; } });
    expect(steps).toMatchObject({ websites: { outcome: "success" }, stack: { outcome: "success" }, verify: { outcome: "success" } });
  });
  it("of the websites works while the stack is stuck", async () => {
    const run = await released();
    world.stack.status = "UPDATE_ROLLBACK_FAILED";
    expect((await start("rollback", { INPUT_RELEASE: run, INPUT_SCOPE: "websites" }).all()).result.ok).toBe(true);
  });
  it("stops when nobody checked the old API with a newer policy", async () => {
    rmSync(dir, { recursive: true }); world = production(dir, { migrations: { "0050_x.sql": "DROP POLICY IF EXISTS a ON b;\nCREATE POLICY a ON b USING (true);" } });
    const run = await released();
    await expect(start("rollback", { INPUT_RELEASE: run }).preview()).rejects.toThrow(/cannot be approved/);
    expect(world.logs.join("\n")).toMatch(/must work with these newer migrations: 0050_x\.sql/);
    await start("rollback", { INPUT_RELEASE: run, INPUT_OLD_API_WORKS_WITH_NEW_DATABASE: "true" }).preview();
  });
  it.each([
    ["the old code is gone", () => { world.assets.clear(); }, {}, /404/],
    ["the saved template is damaged", (run) => { world.records.set(`releases/${run.padStart(19, "0")}/template.json`, Buffer.from("{}")); }, {}, /missing or damaged/],
    ["the website copy is damaged", () => { for (const key of world.records.keys()) if (key.endsWith(".tar") && key.startsWith("website-copies")) world.records.set(key, Buffer.from("x")); }, { INPUT_SCOPE: "websites" }, /damaged/],
    ["the website copy is lost", () => { for (const key of [...world.records.keys()]) if (key.startsWith("website-copies")) world.records.delete(key); }, { INPUT_SCOPE: "websites" }, /not in the release storage/],
    ["the release is unknown", () => {}, { INPUT_RELEASE: "77" }, /no saved state/],
  ])("stops when %s", async (_, damage, inputs, reason) => {
    const run = await released();
    damage(run);
    await expect(start("rollback", { INPUT_RELEASE: run, ...inputs }).preview()).rejects.toThrow(reason);
    expect(changed()).toEqual([]);
  });
  it("goes back after an upload that stopped halfway", async () => {
    const job = start("release", { INPUT_SCOPE: "websites" });
    world.website.faults = [{ command: "s3api put-object", key: "index.html", code: "InternalError" }];
    world.saveWebsite();
    const { result } = await job.all();
    expect(result).toMatchObject({ ok: false, changed: ["websites"] });
    delete world.website.faults; world.saveWebsite();
    expect((await start("rollback", { INPUT_RELEASE: job.run, INPUT_SCOPE: "websites" }).all()).result.ok).toBe(true);
    expect(homePage()).toContain("oneone11");
  });
});

describe("how changes are judged", () => {
  it.each([
    ["ALTER TABLE a ADD COLUMN IF NOT EXISTS b text;", "additive"], ["CREATE TABLE IF NOT EXISTS a (id uuid);", "additive"], ["-- DROP TABLE a\nCREATE TABLE b (id int);", "additive"],
    ["ALTER TABLE a ADD COLUMN IF NOT EXISTS b text NOT NULL DEFAULT 'x';", "check"], ["CREATE UNIQUE INDEX IF NOT EXISTS i ON a (b);", "check"], ["REVOKE TRUNCATE ON a FROM papa_app;", "check"], ["CREATE POLICY p ON a USING (true);", "check"], ["ALTER TABLE a DROP CONSTRAINT IF EXISTS c;", "check"], ["DO $$ BEGIN PERFORM 1; END $$;", "check"],
    ["DROP TABLE a;", "stop"], ["ALTER TABLE a DROP COLUMN b;", "stop"], ["ALTER TABLE a DROP b;", "stop"], ["TRUNCATE a;", "stop"], ["TRUNCATE TABLE a;", "stop"], ["ALTER TABLE a RENAME TO b;", "stop"], ["DELETE FROM a;", "stop"], ["ALTER TABLE a ALTER COLUMN b TYPE int;", "stop"], ["DO $$ BEGIN DROP TABLE a; END $$;", "stop"],
  ])("%s is %s", (sql, verdict) => expect(judgeMigration(sql).verdict).toBe(verdict));
  it("counts fixed fees and names what it cannot estimate", () => {
    const { cost, access, warnings } = judge([
      { action: "Add", id: "K", type: "AWS::KMS::Key", replacement: null, properties: [] }, { action: "Add", id: "N", type: "AWS::EC2::NatGateway", replacement: null, properties: [] },
      { action: "Modify", id: "R", type: "AWS::IAM::Role", replacement: "True", properties: [] }, { action: "Modify", id: "D", type: "AWS::RDS::DBCluster", replacement: "False", properties: ["ServerlessV2ScalingConfiguration"] },
    ]);
    expect(cost).toEqual({ fixedUsdPerMonth: 1, notEstimated: ["N (AWS::EC2::NatGateway)", "D (AWS::RDS::DBCluster): ServerlessV2ScalingConfiguration"] });
    expect(access).toHaveLength(2);
    expect(warnings).toEqual(["R (AWS::IAM::Role) is replaced"]);
  });
  it("stops for an action that it does not know", () => expect(judge([{ action: "Import", id: "A", type: "AWS::SNS::Topic", properties: [] }]).stops).toHaveLength(1));
  it("sees a change of public sign-up", () => {
    const closed = template("one"); closed.Resources.UserPool.Properties.AdminCreateUserConfig.AllowAdminCreateUserOnly = true;
    expect(launchChanges(launchSettings(template("one")), launchSettings(closed))).toEqual(["UserPool: sign-up only by an administrator"]);
  });
  it("finds the code of a stack, and refuses code that it cannot find", () => {
    expect(assetsOf(template("one"))).toMatchObject({ files: [expect.stringMatching(/\.zip$/)], images: [expect.stringMatching(/^[0-9a-f]{64}$/)] });
    expect(() => assetsOf({ Resources: { F: { Type: "AWS::Lambda::Function", Properties: { Code: { ImageUri: "repo:latest" } } } } })).toThrow(/cannot be found/);
  });
  it("puts each file in its part", () => {
    expect(partsOf(["services/api/src/db/migrations/1.sql", "docs/a.md"])).toEqual(["database"]);
    expect(partsOf(["packages/domain/src/a.ts"])).toEqual(["stack", "websites"]);
    expect(partsOf(["infra/lib/github-deploy-stack.ts", "infra/test/a.mjs"])).toEqual([]);
  });
  it("keeps private names out of a public log", () => {
    const text = redact(`arn:aws:iam::${"1".repeat(12)}:role/x papaprodstack-webbucket12ab-xyz d111abc.${"cloudfront"}.net person@mail.example ap-southeast-2_${"Ab1".repeat(3)}`);
    expect(text).toBe("arn:aws:iam::<account>:role/x <bucket> <address> <mail address> <user pool>");
  });
});

describe("the record of the live test", () => {
  const report = (change = {}) => JSON.stringify({ stack: "PapaDevStack", ranAt: "2026-12-29T12:00:00Z", mail: { mode: "agentmail" }, passed: 76, failed: 0, images: true, skipped: [], results: Array.from({ length: 76 }, () => ({ ok: true })), ...change });
  it("accepts a full run", () => expect(describeReport(report()).description).toMatch(/^76\/76 images=yes skipped=0 sha256=[0-9a-f]{64}$/));
  it.each([[{ images: false }, /images were off/], [{ failed: 1 }, /failed/], [{ skipped: ["x"] }, /left out/], [{ stack: "PapaProdStack" }, /a11-dev/], [{ passed: 65, results: Array(65).fill({ ok: true }) }, /fewer/], [{ mail: { mode: "database" } }, /inbox/]])("refuses %j", (change, reason) => expect(() => describeReport(report(change))).toThrow(reason));
  it("wants the test after the deploy of that commit, with no other deploy between", async () => {
    await checkTime(world.githubRead, COMMIT, "2026-12-29T12:00:00Z");
    await expect(checkTime(world.githubRead, COMMIT, "2026-12-29T09:00:00Z")).rejects.toThrow(/before this commit/);
    const mixed = async (url) => { const answer = await world.githubRead(url); return url.includes("head_sha") || !url.includes("deploy.yml") ? answer : { workflow_runs: [{ head_sha: OLD, created_at: "2026-12-29T11:00:00Z" }] }; };
    await expect(checkTime(mixed, COMMIT, "2026-12-29T12:00:00Z")).rejects.toThrow(/Another commit/);
  });
});

