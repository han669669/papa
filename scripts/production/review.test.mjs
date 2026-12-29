/* global Buffer */
// Regression tests for the independent review of 29-12-2026. Each blocker has the reviewer's own case and the cases next to it.
// AWS and GitHub are simulated. Every AWS call must be in the synthesised policy of the role that makes it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { putObject, readObject } from "../fixtures/fake-aws.mjs";
import { APPROVER, COMMIT, OLD, STARTER, liveTest, template } from "../fixtures/fake-production.mjs";
import { access, openWorld } from "../fixtures/production-run.mjs";
import { REQUIRED } from "./evidence.mjs";
import { countQueries, readCounts } from "./verify.mjs";

const SITE = "papaprodstack-marketingbucket-test";
const PRICING = '<a href="https://app.heypapa.pro/sign-in?mode=signup">Papa.</a>';
let sim;
let world;
const open = (options) => { sim?.close(); sim = openWorld(options); ({ world } = sim); };
beforeEach(() => open());
afterEach(() => { sim.close(); sim = null; });
const ready = async (kind = "release", inputs = {}) => { const job = sim.start(kind, inputs); await job.go("check"); await job.preview(); job.approve(); return job; };
const released = async (inputs) => { const job = sim.start("release", inputs); expect((await job.all()).result.ok).toBe(true); world.calls.length = 0; return job.run; };
/** Refused at the first step after the approval, with nothing changed and the sign given back. */
const refused = async (job, reason) => {
  await expect(job.release()).rejects.toThrow(reason);
  expect(sim.changed()).toEqual([]);
  expect(sim.record(job.run, "approved")).toBeNull();
};
const leases = () => [...world.records.keys()].filter((key) => key.startsWith("releases/lease-")).sort();

describe("blocker 1: a rollback preview has the rights that it needs, and no more", () => {
  it("reads the old zip file and the old image with the preview role", async () => {
    const run = await released();
    const manifest = await sim.start("rollback", { INPUT_RELEASE: run }).preview();
    expect(manifest.assets).toEqual({ files: 1, images: 1 });
    expect(world.calls.filter(({ call, bucket }) => call === "ecr describe-images" || bucket?.startsWith("cdk-papaprod-assets")).every(({ role }) => role === "ProdPreviewRole")).toBe(true);
    expect(world.denied).toEqual([]);
  });
  it("cannot change production, read a secret or touch the database", () => {
    const account = "1".repeat(12);
    const at = (service, rest) => `arn:aws:${service}:ap-southeast-2:${account}:${rest}`;
    const stack = at("cloudformation", "stack/PapaProdStack/1");
    for (const need of [
      ["cloudformation:ExecuteChangeSet", stack, { "cloudformation:ChangeSetName": "papa-1-release" }], ["cloudformation:DeleteChangeSet", stack, { "cloudformation:ChangeSetName": "papa-1-release" }],
      ["s3:PutObject", `arn:aws:s3:::${SITE}/index.html`], ["s3:PutObject", `arn:aws:s3:::cdk-papaprod-assets-${account}-ap-southeast-2/x.zip`], ["s3:PutObject", "arn:aws:s3:::release-records/releases/1/approved.json", { "s3:if-none-match": "*" }],
      ["ecr:PutImage", at("ecr", `repository/cdk-papaprod-container-assets-${account}-ap-southeast-2`)], ["rds-data:ExecuteStatement", at("rds", "cluster:papa-prod-db")], ["secretsmanager:GetSecretValue", at("secretsmanager", "secret:/papa/prod/db-admin-x")],
      ["sts:AssumeRole", `arn:aws:iam::${account}:role/cdk-papaprod-file-publishing-role-${account}-ap-southeast-2`], ["lambda:InvokeFunction", at("lambda", "function:PapaProdStack-ApiFunction-1")],
    ]) expect(access.allows("ProdPreviewRole", need), need[0]).toBe(false);
    // The migration role keeps to the database.
    expect(access.allows("ProdMigrateRole", ["s3:GetObject", `arn:aws:s3:::cdk-papaprod-assets-${account}-ap-southeast-2/x.zip`])).toBe(false);
  });
  it.each([["ProdMigrateRole", "Prod"], ["DevLiveTestRole", "Dev"]])("%s reads its database secret in both name forms of CloudFormation, and no other one", (role, stage) => {
    const secret = (name) => ["secretsmanager:GetSecretValue", `arn:aws:secretsmanager:ap-southeast-2:${"1".repeat(12)}:secret:${name}`];
    const name = `${stage}AppDbSecretA72C75BC-abcdef-x1Y2z3`;
    expect([name, `Papa${stage}Stack-${name}`].every((one) => access.allows(role, secret(one)))).toBe(true);
    const other = stage === "Prod" ? "Dev" : "Prod";
    for (const one of [`${other}AppDbSecretA72C75BC-abcdef-x1Y2z3`, `Papa${other}Stack-${other}AppDbSecretA72C75BC-abcdef-x1Y2z3`, "STRIPE_PAPA_LIVE_SECRET_KEY-x1Y2z3"]) expect(access.allows(role, secret(one)), one).toBe(false);
  });
  it.each([
    ["the zip file is gone", () => { for (const one of world.assets) if (one.endsWith(".zip")) world.assets.delete(one); }, /404/],
    ["the image is gone", () => { for (const one of world.assets) if (!one.endsWith(".zip")) world.assets.delete(one); }, /ImageNotFound|describe-images|refuse/],
    ["the zip file is damaged", () => { for (const one of world.assets) world.assetBytes[one] = "damaged"; }, /stored code of ApiFunction is damaged/],
    ["the image is another one", () => { world.imageDigest = "9".repeat(64); }, /stored code of PixelFunction is damaged/],
    ["the storage refuses", () => { world.faults["ecr describe-images"] = "AccessDeniedException"; }, /AccessDenied/],
    ["AWS names no image", () => { world.faults["ecr describe-images"] = () => ({ imageDetails: [] }); }, /stored code of PixelFunction/],
  ])("stops when %s", async (_, damage, reason) => {
    const run = await released();
    damage();
    await expect(sim.start("rollback", { INPUT_RELEASE: run }).preview()).rejects.toThrow(reason);
    expect(sim.changed()).toEqual([]);
  });
  it("stops when the checksum of the running code is not known", async () => {
    world.functionCode.PixelFunction = "";
    await expect(sim.start("release").preview()).rejects.toThrow(/old code of PixelFunction is not known/);
    expect(sim.changed()).toEqual([]);
  });
  it("stops the rollback itself when the old code was damaged after the approval", async () => {
    const run = await released();
    const job = await ready("rollback", { INPUT_RELEASE: run, INPUT_SCOPE: "stack" });
    const { fault } = await job.release({ stack: () => { for (const one of world.assets) world.assetBytes[one] = "damaged"; } });
    expect(fault.message).toMatch(/is damaged/);
    expect(world.stack.template).toEqual(template("two"));
  });
});

describe("blocker 2: only signed and complete evidence of the live test counts", () => {
  const fails = async (reason) => { await expect(sim.start("release").go("check")).rejects.toThrow(reason); expect(world.calls).toEqual([]); };
  it("accepts a full signed test, and says what it does not cover", async () => {
    expect(await sim.start("release").go("check")).toMatchObject({ commit: COMMIT, passed: 76, mails: 15, run: 13, leftOut: [expect.stringMatching(/no shared address/), expect.stringMatching(/dev WAF disabled/)] });
  });
  it.each([
    ["a step without its answer", ({ report }) => { delete report.steps[7].ok; }, /a step did not pass/],
    ["a step that says yes as text", ({ report }) => { report.steps[7].ok = "true"; }, /a step did not pass/],
    ["a failed step", ({ report }) => { report.steps[7].ok = false; report.failed = 1; }, /a step did not pass/],
    ["a missing step", ({ report }) => { report.steps.splice(3, 1); }, /steps are missing/],
    ["a step twice in place of another", ({ report }) => { report.steps[3] = { ...report.steps[4] }; }, /steps are missing.*there twice/],
    ["a step that is not in the list", ({ report }) => { report.steps[3] = { name: "all good", ok: true }; }, /not in the list/],
    ["no recorded mails", ({ report }) => { report.mail.read = []; }, /real mails is not complete/],
    ["one mail fewer", ({ report }) => { report.mail.read.pop(); }, /real mails is not complete/],
    ["a mail read from the database", ({ report }) => { report.mail.read[2].from = "database"; }, /real inbox/],
    ["mail from the database only", ({ report }) => { report.mail.mode = "database"; }, /real inbox/],
    ["images off", ({ report }) => { report.images = false; }, /images were off/],
    ["a step that was left out", ({ report }) => { report.skipped = ["render"]; }, /left out/],
    ["no list of left out steps", ({ report }) => { delete report.skipped; }, /left out/],
    ["a new reason to leave a part out", ({ report }) => { report.steps[0].leftOut = "no time"; }, /another reason/],
    ["another stack", ({ report }) => { report.stack = "PapaProdStack"; }, /not from a11-dev/],
    ["counts that do not agree", ({ report }) => { report.passed = 75; }, /counts do not agree/],
    ["exit code 1", ({ evidence }) => { evidence.exitCode = 1; }, /exit code 0/],
    ["no exit code", ({ evidence }) => { delete evidence.exitCode; }, /exit code 0/],
    ["another commit inside", ({ evidence }) => { evidence.commit = OLD; }, /another commit/],
    ["another run inside", ({ evidence }) => { evidence.run = "12"; }, /another run/],
    ["another environment", ({ evidence }) => { evidence.environment = "laptop"; }, /another environment/],
    ["another report", ({ evidence }) => { evidence.reportSha256 = "0".repeat(64); }, /not the one that was signed/],
    ["an older deployment", ({ evidence }) => { evidence.deploy.run = 10; }, /deployed again/],
    ["a start before the deployment", ({ evidence }) => { evidence.startedAt = "2026-12-29T09:00:00Z"; }, /times do not fit/],
    ["an end in the future", ({ evidence }) => { evidence.endedAt = "2026-12-30T09:00:00Z"; }, /older than|times do not fit/],
    ["no times", ({ evidence }) => { delete evidence.startedAt; }, /times do not fit/],
    ["an app that changed during the test", ({ evidence }) => { evidence.appAfter.pixel.digest = "1".repeat(64); }, /changed during the test/],
    ["websites of another commit", ({ evidence }) => { evidence.app.websites.web = OLD; evidence.appAfter.websites.web = OLD; }, /websites of a11-dev/],
    ["no image of PixelFunction", ({ evidence }) => { delete evidence.app.pixel.digest; delete evidence.appAfter.pixel.digest; }, /image of PixelFunction/],
    ["a second try of the run", ({ test }) => { test.run.run_attempt = 2; }, /first attempt/],
    ["a run that failed", ({ test }) => { test.run.conclusion = "failure"; }, /first attempt/],
    ["a run that was cancelled", ({ test }) => { test.run.conclusion = "cancelled"; }, /first attempt/],
    ["a run that is not finished", ({ test }) => { test.run = { status: "in_progress", conclusion: null, run_attempt: 1 }; }, /first attempt/],
    ["evidence that GitHub no longer keeps", ({ test }) => { test.artifact.expired = true; }, /still kept/],
    ["no evidence file", ({ test }) => { test.artifact = null; }, /still kept/],
    ["another file in the package", ({ test }) => { test.files["extra.sh"] = "x"; }, /other files/],
    ["a damaged package", ({ test }) => { test.artifact.digest = `sha256:${"0".repeat(64)}`; }, /damaged/],
    ["no signature", ({ test }) => { test.signature = null; }, /signature .* missing or wrong/],
    ["a file that changed after the signature", ({ test }) => { test.signature.text = "other"; }, /missing or wrong/],
    ["a signature by another workflow", ({ test }) => { test.signature.signer = "ci.yml"; }, /missing or wrong/],
    ["a signature for another commit", ({ test }) => { test.signature.commit = OLD; }, /missing or wrong/],
    ["a signature from a branch", ({ test }) => { test.signature.ref = "refs/heads/x"; }, /missing or wrong/],
    ["a signature from another run", ({ test }) => { test.signature.run = 99; }, /from another run/],
    ["an approval by the account of the agents", ({ test }) => { test.approver = STARTER; }, /no single approval by the approver/],
  ])("refuses %s", (_, change, reason) => { world.changeTest = change; return fails(reason); });
  it("refuses a test that is too old", () => { world.time += 31 * 86_400_000; return fails(/older than 30 days/); });
  it("refuses when a11-dev was deployed again by a new attempt", () => { world.attempts = { 12: 2 }; return fails(/deployed again/); });
  it("ignores a commit status, whoever wrote it", () => { world.tests = {}; world.changedFiles = ["docs/a.md"]; world.github[`/commits/${COMMIT}/statuses`] = [{ context: "papa/live-test-images", state: "success" }]; return fails(/No full live test/); });
  it("ignores a newer run that nobody approved, because it tested nothing", async () => {
    world.newerTests = [{ id: 14, run_number: 14, status: "completed", conclusion: "cancelled" }];
    world.github["/actions/runs/14/approvals"] = [];
    expect(await sim.start("release").go("check")).toMatchObject({ run: 13 });
  });
  describe("evidence of an older commit", () => {
    const older = (files, runner = world.runner) => { world.tests = { [OLD]: liveTest(OLD, { runner, next: world.next }) }; world.changedFiles = files; };
    it.each(["docs/progress.md", "docs/plans/a.md", "README.md", "AGENTS.md"])("counts when only %s changed", async (file) => { older([file]); expect(await sim.start("release").go("check")).toMatchObject({ commit: OLD }); });
    it.each([
      "scripts/e2e-live.mjs", "scripts/e2e-cognito.mjs", "scripts/production/live-test.mjs", "scripts/production/live-test-steps.json", ".github/workflows/live-test-run.yml", "package.json", "package-lock.json", "services/pixels/README.md", "packages/domain/src/a.ts",
      "docs/tool.mjs", "infra/lib/github-deploy-stack.ts", "tsconfig.json",
    ])("does not count when %s changed", (file) => { older(["docs/a.md", file]); return fails(/these files changed/); });
    it("does not count when the test itself was another version", () => { older(["docs/a.md"], "another test"); return fails(/another version of the test/); });
  });
  it("stops the preview when production would get an image that was not tested", async () => {
    world.changeTest = ({ evidence }) => { for (const app of [evidence.app, evidence.appAfter]) { app.images = ["7".repeat(64)]; app.pixel.tag = "7".repeat(64); } };
    await expect(sim.start("release").preview()).rejects.toThrow(/cannot be approved/);
    expect(world.logs.join("\n")).toMatch(/not the one that the live test used/);
  });
  it("names 76 different steps and 15 mails", () => { expect(new Set(REQUIRED.steps).size).toBe(76); expect(REQUIRED.mail).toHaveLength(15); });
});

describe("blocker 3: every condition is checked again after the approval", () => {
  const CHANGES = [
    ["CI failed", () => { world.ci = "failure"; }, /CI did not pass/],
    ["CI was cancelled", () => { world.ci = "cancelled"; }, /CI did not pass/],
    ["CI is gone", () => { world.github["/actions/workflows/ci.yml/runs"] = { workflow_runs: [] }; }, /CI did not pass/],
    ["CI ran again", () => { world.attempts = { 11: 2 }; }, /another one than in the preview: CI/],
    ["the deployment on a11-dev failed", () => { world.dev = "failure"; }, /did not deploy/],
    ["the deployment on a11-dev was cancelled", () => { world.dev = "cancelled"; }, /did not deploy/],
    ["a newer live test failed", () => { world.newerTests = [{ id: 14, run_number: 14, status: "completed", conclusion: "failure" }]; world.github["/actions/runs/14/approvals"] = [{ state: "approved", user: { id: APPROVER }, environments: [{ name: "live-test" }] }]; }, /first attempt/],
    ["a newer live test runs", () => { world.newerTests = [{ id: 14, run_number: 14, status: "in_progress", conclusion: null }]; world.github["/actions/runs/14/approvals"] = [{ state: "approved", user: { id: APPROVER }, environments: [{ name: "live-test" }] }]; }, /first attempt/],
    ["the evidence is gone", () => { world.changeTest = ({ test }) => { test.artifact = null; }; }, /still kept/],
    ["the evidence was replaced", () => { world.changeTest = ({ evidence }) => { evidence.rawReportSha256 = "c".repeat(64); }; }, /in the preview: the live test/],
    ["the approval was taken away", () => { world.approvals = []; }, /no single approval/],
    ["a second approval came", () => { world.approvals.push(world.approvals[0]); }, /no single approval/],
    ["the approval has another author", () => { world.approvals[0].user.id = 7; }, /not from the approver/],
    ["the reviewer rule is gone", () => { world.github["/environments/production"] = { can_admins_bypass: false, deployment_branch_policy: { custom_branch_policies: true }, protection_rules: [] }; }, /only reviewer/],
    ["GitHub does not answer", () => { world.github["/environments/production"] = new Error("GitHub answered 503"); }, /503/],
  ];
  it.each(CHANGES)("stops before the first change when %s", async (_, change, reason) => { const job = await ready(); change(); await refused(job, reason); });
  it("stops when main went on", async () => { const job = await ready(); world.newest = "d".repeat(40); await refused(job, /another newest commit/); });
  it("stops when the preview is older than a day", async () => { const job = await ready(); world.time += 25 * 3_600_000; await refused(job, /older than 24 hours/); });
  it("stops when the stored preview was changed", async () => { const job = await ready(); const key = `previews/${job.run}/manifest.json`; world.records.set(key, Buffer.from(String(world.records.get(key)).replace('"warnings": []', '"warnings": ["x"]'))); await refused(job, /not the one that was approved/); });
  it.each(["database", "stack", "websites"])("asks again just before the %s", async (part) => {
    const { fault, steps } = await sim.start("release").all({ [part]: () => { world.ci = "failure"; } });
    expect(fault.message).toMatch(/CI did not pass/);
    expect(steps[part].outcome).toBe("failure");
    expect({ database: world.applied.length, stack: world.stack.template, home: sim.homePage().includes("oneone11") }).toEqual({ database: part === "database" ? 1 : 2, stack: template(part === "websites" ? "two" : "one"), home: true });
  });
  it("does not leave production half done because main went on or the day ended", async () => {
    const { result } = await sim.start("release").all({ stack: () => { world.newest = "d".repeat(40); world.time += 25 * 3_600_000; world.database.LatestRestorableTime = new Date(world.time).toISOString(); } });
    expect(result.ok).toBe(true);
  });
  it.each(CHANGES.slice(0, 10))("lets an approved rollback go on when %s", async (_, change) => {
    const run = await released();
    const job = await ready("rollback", { INPUT_RELEASE: run });
    change();
    expect((await job.release()).result.ok).toBe(true);
  });
  it.each(CHANGES.slice(10))("stops a rollback too when %s", async (_, change, reason) => {
    const run = await released();
    const job = await ready("rollback", { INPUT_RELEASE: run });
    change();
    await refused(job, reason);
  });
});

describe("blocker 4: production must be as the approver saw it", () => {
  const page = (key, text, more = {}) => putObject(sim.dir, SITE, key, text, { ContentType: "text/html", ...more });
  it("does not write over a price page that changed after the preview", async () => {
    const job = await ready("release", { INPUT_SCOPE: "websites" });
    page("pricing/index.html", `${PRICING} HOTFIX`);
    await refused(job, /marketing live files/);
    expect(readObject(sim.dir, SITE, "pricing/index.html").bytes.toString()).toContain("HOTFIX");
  });
  it.each([
    ["a new file", () => page("offer/index.html", "New")],
    ["another header", () => page("pricing/index.html", PRICING, { CacheControl: "max-age=9" })],
    ["other metadata", () => page("pricing/index.html", PRICING, { Metadata: { by: "x" } })],
    ["a file of the app", () => putObject(sim.dir, "papaprodstack-webbucket-test", "index.html", "Other", { ContentType: "text/html" })],
  ])("stops for %s on the websites", async (_, change) => { const job = await ready("release", { INPUT_SCOPE: "websites" }); change(); await refused(job, /live files/); });
  it("compares again when the tool holds its lock, before the first upload", async () => {
    const { fault, result } = await sim.start("release", { INPUT_SCOPE: "websites" }).all({ websites: () => page("pricing/index.html", `${PRICING} HOTFIX`) });
    expect(fault.message).toMatch(/marketing live files.*No website file was changed/);
    expect(result).toMatchObject({ ok: false, changed: [] });
    expect(readObject(sim.dir, SITE, "pricing/index.html").bytes.toString()).toContain("HOTFIX");
  });
  it("also protects a page from a rollback", async () => {
    const run = await released({ INPUT_SCOPE: "websites" });
    const job = await ready("rollback", { INPUT_RELEASE: run, INPUT_SCOPE: "websites" });
    page("pricing/index.html", `${PRICING} HOTFIX`);
    await refused(job, /marketing live files/);
  });
  it("runs no migration after the backups went from 35 days to 1", async () => {
    const job = await ready();
    world.database.BackupRetentionPeriod = 1;
    await refused(job, /the database settings/);
    expect(world.applied).toHaveLength(1);
  });
  const DATABASE = [
    ["fewer backup days that are still enough", { BackupRetentionPeriod: 10 }], ["no protection against deletion", { DeletionProtection: false }], ["another state", { Status: "modifying" }], ["another engine", { EngineVersion: "18.1" }],
    ["another network", { VpcSecurityGroups: [{ VpcSecurityGroupId: "sg-2" }] }], ["another size", { ServerlessV2ScalingConfiguration: { MinCapacity: 1, MaxCapacity: 4 } }], ["no writer", { DBClusterMembers: [] }], ["a change that waits", { PendingModifiedValues: { BackupRetentionPeriod: 1 } }],
  ];
  it.each(DATABASE)("stops for a database with %s", async (_, change) => { const job = await ready(); Object.assign(world.database, change); await refused(job, /the database settings/); });
  it.each(DATABASE)("stops just before the migrations for a database with %s", async (_, change) => {
    const { fault, result } = await sim.start("release").all({ database: () => Object.assign(world.database, change) });
    expect(fault.message).toMatch(/not by this run: the database settings/);
    expect(world.applied).toHaveLength(1);
    expect(result.changed).toEqual([]);
  });
  it("looks again between the list of migrations and the first one", async () => {
    const real = world.command;
    world.command = (...args) => { const answer = real(...args); if (args[1][0]?.includes("prod-db-init")) world.database.BackupRetentionPeriod = 1; return answer; };
    const { fault } = await sim.start("release").all();
    expect(fault.message).toMatch(/the database settings/);
    expect(world.applied).toHaveLength(1);
  });
  it.each([
    ["backups are too old", { LatestRestorableTime: "2026-12-27T00:00:00Z" }, /cannot be restored/], ["the restore time is missing", { LatestRestorableTime: null }, /cannot be restored/], ["protection is off", { DeletionProtection: false }, /protection against deletion/],
    ["it is not encrypted", { StorageEncrypted: false }, /not encrypted/], ["it has no writer", { DBClusterMembers: [] }, /no writer/],
  ])("gives no preview to approve when %s", async (_, change, reason) => { Object.assign(world.database, change); await expect(sim.start("release").preview()).rejects.toThrow(/cannot be approved/); expect(world.logs.join("\n")).toMatch(reason); });
  it.each([
    ["the stack was updated", () => { world.stack.updated = "2026-12-29T12:30:00Z"; }, /the stack/],
    ["the protection of the stack changed", () => { world.stack.protected = true; }, /the stack/],
    ["a stack parameter changed", () => { world.stack.parameter = "y"; }, /the stack/],
    ["a function has other code", () => { world.functionCode.ApiFunction = "b3RoZXI="; }, /the code of the stack/],
    ["a function has another setting", () => { world.functionSettings = { ApiFunction: { Variables: { BILLING_CHECKOUT: "on", BILLING_LOCK: "on", NEW: "1" } } }; }, /the code of the stack/],
    ["an alarm has another limit", () => { world.alarms = [{ ...world.alarms[0], Threshold: 99 }]; }, /the alarms/],
    ["an alarm is gone", () => { world.alarms = [{ ...world.alarms[0], AlarmName: "PapaProdStack-Other" }]; }, /the alarms/],
    ["the release lock changed", () => { putObject(sim.dir, SITE, ".papa-release/lock.json", JSON.stringify({ state: "free", last: null }), { ContentType: "application/json" }); }, /release locks/],
  ])("stops when %s after the preview", async (_, change, reason) => { const job = await ready(); change(); await refused(job, reason); });
  it("stops when something else changes the code while AWS prepares the changes", async () => {
    const { fault } = await sim.start("release").all({ stack: () => { world.faults["cloudformation describe-change-set"] = () => { world.functionCode.ApiFunction = "b3RoZXI="; }; } });
    expect(fault.message).toMatch(/not by this run: the code of the stack/);
    expect(world.calls.some(({ call }) => call === "cloudformation execute-change-set")).toBe(false);
  });
  it("stops the websites when the stack changed again after this run's own update", async () => {
    const { fault } = await sim.start("release").all({ websites: () => { world.stack.updated = "2027-01-01T00:00:00Z"; } });
    expect(fault.message).toMatch(/not by this run: the stack/);
    expect(sim.homePage()).toContain("oneone11");
  });
  it("sees a change during the watch", async () => {
    const { fault, result } = await sim.start("release").all({ verify: () => { world.faults["cloudwatch describe-alarms"] = () => { world.functionCode.ApiFunction = "b3RoZXI="; }; } });
    expect(fault.message).toMatch(/not by this run: the code of the stack/);
    expect(result.ok).toBe(false);
  });
  it("accepts its own approved changes from one step to the next", async () => {
    const { fault, end, result } = await sim.start("release").all();
    expect([fault, end, result.ok]).toEqual([null, null, true]);
    // The migration, the stack and the websites each changed the state that a later step compared.
    expect(world.calls.some(({ call }) => call === "cloudformation execute-change-set")).toBe(true);
  });
  it("does not take the time of the last backup for a change", async () => { const job = await ready(); world.database.LatestRestorableTime = "2026-12-29T11:55:00Z"; expect((await job.release()).result.ok).toBe(true); });
  it("stops when production changes while the preview is made", async () => {
    const real = world.command;
    world.command = (...args) => { const answer = real(...args); if (args[0] === "npm") world.stack.updated = "2026-12-29T12:01:00Z"; return answer; };
    await expect(sim.start("release").preview()).rejects.toThrow(/changed during the preview/);
  });
});

describe("blocker 5: no numbers is not zero faults", () => {
  const rowsOf = (option) => world.metricRows(option);
  const watch = async (answer) => (await sim.start("release", { INPUT_SCOPE: "websites" }).all({ verify: () => { const from = world.time; world.faults["cloudwatch get-metric-data"] = (option) => answer(option, world.time - from); } })).result;
  const always = (change) => (option) => ({ MetricDataResults: change(rowsOf(option)), Messages: [] });
  it.each([
    ["partial data in every round", always((rows) => rows.map((row) => ({ ...row, StatusCode: "PartialData", Values: [], Timestamps: [] }))), /PartialData/],
    ["one partial row", always((rows) => [{ ...rows[0], StatusCode: "PartialData" }, ...rows.slice(1)]), /PartialData/],
    ["an internal fault", always((rows) => [{ ...rows[0], StatusCode: "InternalError" }, ...rows.slice(1)]), /InternalError/],
    ["no right for a count", always((rows) => [{ ...rows[0], StatusCode: "Forbidden" }, ...rows.slice(1)]), /Forbidden/],
    ["no status", always((rows) => rows.map(({ StatusCode, ...row }) => (void StatusCode, row))), /none/],
    ["one name in place of all functions", always((rows) => rows.map(() => rows[0])), /twice/],
    ["a row twice", always((rows) => [...rows, rows[2]]), /twice/],
    ["a function that is missing", always((rows) => rows.slice(0, -2)), /missing/],
    ["no rows", always(() => []), /missing/],
    ["a row that nobody asked for", always((rows) => [...rows, { ...rows[0], Id: "other" }]), /nobody asked for/],
    ["a row with the label of another function", always((rows) => rows.map((row) => (row.Id === "f1" ? { ...row, Label: rows.find(({ Id }) => Id === "f0").Label } : row))), /nobody asked for/],
    ["values without their times", always((rows) => [{ ...rows[0], Timestamps: [] }, ...rows.slice(1)]), /not readable/],
    ["a value that is no number", always((rows) => [{ ...rows[0], Values: ["none"] }, ...rows.slice(1)]), /not readable/],
    ["a time outside the watch", always((rows) => [{ ...rows[0], Timestamps: ["2020-01-01T00:00:00Z"] }, ...rows.slice(1)]), /outside the watch/],
    ["calls without their fault count", always((rows) => rows.map((row) => (row.Id === "f0" ? { ...row, Values: [], Timestamps: [] } : row))), /is late/],
    ["a message about the answer", (option) => ({ MetricDataResults: rowsOf(option), Messages: [{ Code: "ArithmeticError" }] }), /a message/],
    ["an answer without results", () => ({}), /without results/],
    ["pages without an end", (option) => ({ MetricDataResults: rowsOf(option).map((row) => ({ ...row, Values: [], Timestamps: [] })), Messages: [], NextToken: "again" }), /pages without an end/],
    ["a call that fails", () => { throw Object.assign(new Error("x"), { aws: "An error occurred (Throttling)" }); }, /Throttling/],
    ["no request at all, although the checks made some", always((rows) => rows.map((row) => (row.Id === "requests" ? { ...row, Values: [], Timestamps: [] } : row))), /no request was counted/],
  ])("fails for %s", async (_, answer, reason) => {
    const result = await watch(answer);
    expect(result.ok).toBe(false);
    expect(result.verified.faults.join()).toMatch(/did not answer completely/);
    expect(result.verified.faults.join()).toMatch(reason);
  });
  it.each([1, 2])("goes on after %d incomplete answers", async (count) => {
    let left = count;
    const result = await watch((option) => ({ MetricDataResults: rowsOf(option).map((row) => (left > 0 ? { ...row, StatusCode: "PartialData" } : row)), Messages: [], ...(left-- > 0 ? {} : {}) }));
    expect(result).toMatchObject({ ok: true, verified: { count: { api: 0, functions: 0 } } });
    expect(result.verified.count.requests).toBeGreaterThan(0);
  });
  it("stops at the third incomplete answer in a row, not at the end of the watch", async () => {
    const result = await watch(always((rows) => rows.map((row) => ({ ...row, StatusCode: "PartialData" }))));
    expect(result.verified).toMatchObject({ ok: false, rounds: 3 });
  });
  it("needs a complete last count, and tries it again for a short time", async () => {
    const late = 17 * 60_000;
    expect((await watch((option, since) => ({ MetricDataResults: rowsOf(option).map((row) => (since > late && since < late + 90_000 ? { ...row, StatusCode: "PartialData" } : row)), Messages: [] }))).ok).toBe(true);
    open();
    expect((await watch((option, since) => ({ MetricDataResults: rowsOf(option).map((row) => (since > late ? { ...row, StatusCode: "PartialData" } : row)), Messages: [] }))).ok).toBe(false);
  });
  it("finds faults that CloudWatch counts only after the last round", async () => {
    const result = await watch((option, since) => ({ MetricDataResults: rowsOf(option).map((row) => (row.Id === "f1" && since > 17 * 60_000 ? { ...row, Values: [3] } : row)), Messages: [] }));
    expect(result.verified.faults).toEqual(["3 faults of functions"]);
  });
  it("counts a fault also in an incomplete answer", async () => {
    const result = await watch(always((rows) => rows.map((row) => ({ ...row, StatusCode: "PartialData", Values: [row.Id === "api" ? 5 : 0] }))));
    expect(result.verified.faults).toEqual(["5 server faults of the API"]);
  });
  it("counts from one minute before the watch, because CloudWatch counts whole minutes", async () => {
    let gap = null;
    await watch((option) => { gap ??= world.time - Date.parse(option("--start-time")); return { MetricDataResults: rowsOf(option), Messages: [] }; });
    expect(gap).toBeGreaterThanOrEqual(60_000);
  });
  it("keeps the watch of 15 minutes and waits for late counts after it", async () => {
    const began = world.time;
    const job = await ready("release", { INPUT_SCOPE: "websites" });
    expect((await job.release()).result.ok).toBe(true);
    expect(world.time - began).toBeGreaterThanOrEqual(18 * 60_000);
  });
  describe("the count itself", () => {
    const target = { functions: [{ id: "A", name: "one" }, { id: "B", name: "two" }], apiId: "api1" };
    const [from, to] = [Date.parse("2026-12-29T12:00:00Z"), Date.parse("2026-12-29T12:05:00Z")];
    const row = ({ Id, Label }, values = {}) => ({ Id, Label, StatusCode: "Complete", Timestamps: Object.keys(values).map((minute) => `2026-12-29T12:0${minute}:00Z`), Values: Object.values(values) });
    const queries = countQueries(target);
    it("adds up all pages", () => {
      const asked = [];
      const aws = (...args) => {
        asked.push(args.includes("--next-token") ? args.at(-1) : null);
        expect(args).toContain("--no-paginate");
        return asked.length === 1 ? { MetricDataResults: queries.map((query) => ({ ...row(query, { 1: 1 }), StatusCode: "PartialData" })), NextToken: "page-2" } : { MetricDataResults: queries.map((query) => row(query, { 2: 1 })) };
      };
      expect(readCounts(aws, target, from, to)).toEqual({ why: [], api: 2, requests: 2, functions: 4 });
      expect(asked).toEqual([null, "page-2"]);
    });
    it("is not complete when a later page misses a row that was partial", () => {
      let page = 0;
      const aws = () => ((page += 1) === 1 ? { MetricDataResults: queries.map((query) => ({ ...row(query), StatusCode: "PartialData" })), NextToken: "p" } : { MetricDataResults: queries.slice(1).map((query) => row(query)) });
      expect(readCounts(aws, target, from, to).why).toEqual(["AWS/ApiGateway/5xx/api1: PartialData"]);
    });
    it("takes a complete row without a value as a real zero", () => expect(readCounts(() => ({ MetricDataResults: queries.map((query) => row(query)) }), target, from, to)).toEqual({ why: [], api: 0, requests: 0, functions: 0 }));
    it("refuses a row twice, also when it is empty", () => expect(readCounts(() => ({ MetricDataResults: [...queries, queries[0]].map((query) => row(query)) }), target, from, to).why).toEqual(["AWS/ApiGateway/5xx/api1 twice"]));
    it("refuses the same minute on two pages", () => {
      let page = 0;
      const aws = () => ({ MetricDataResults: queries.map((query) => row(query, { 1: 1 })), ...((page += 1) === 1 ? { NextToken: "p" } : {}) });
      expect(readCounts(aws, target, from, to).why[0]).toMatch(/one minute twice/);
    });
    it("does not start without the API or the functions", () => { expect(() => countQueries({ ...target, apiId: undefined })).toThrow(/not known/); expect(() => countQueries({ ...target, functions: [] })).toThrow(/not known/); });
  });
});

describe("one production run at a time, and a rollback that never waits for an approval", () => {
  it("lets a rollback go first while a release waits, and the old approval is then worth nothing", async () => {
    const first = await released();
    world.applied = ["0049_billing_gate_summary_scope.sql", "0050_new_column.sql"];
    world.next = template("three");
    const waiting = await ready();
    const approvals = world.approvals;
    const rollback = await ready("rollback", { INPUT_RELEASE: first });
    expect((await rollback.release()).result.ok).toBe(true);
    world.approvals = approvals;
    world.calls.length = 0;
    await refused(waiting, /Production changed after the preview/);
  });
  it("lets a rollback go when the waiting release was cancelled or rejected", async () => {
    const first = await released();
    const waiting = sim.start("release");
    await waiting.preview();
    world.runs[waiting.run].status = "completed";
    expect((await (await ready("rollback", { INPUT_RELEASE: first })).release()).result.ok).toBe(true);
    await expect(waiting.go("begin")).rejects.toThrow(/not exactly|no single approval/);
  });
  it.each(["release", "rollback"])("refuses a %s while another run changes production", async (kind) => {
    const first = await released();
    const other = await ready("release", { INPUT_SCOPE: "websites" });
    const mine = world.approvals;
    const second = await ready(kind, kind === "rollback" ? { INPUT_RELEASE: first } : { INPUT_SCOPE: "websites" });
    const theirs = world.approvals;
    world.approvals = mine;
    await other.go("begin");
    world.approvals = theirs;
    world.calls.length = 0;
    await refused(second, new RegExp(`Run ${other.run} is changing production now.*Do not cancel`));
    // The first run still has its sign and goes on.
    expect(leases().at(-1)).toMatch(/lease-000002\.json$/);
    world.approvals = mine;
    await other.go("websites");
    expect(sim.homePage()).toContain("twotwo22");
  });
  it("goes on after a run that GitHub stopped, and says so", async () => {
    expect(await sim.start("release").all({ vanish: "websites" })).toEqual({ vanished: true });
    const [run] = Object.keys(world.runs);
    const { result } = await sim.start("rollback", { INPUT_RELEASE: run }).all();
    expect(result.ok).toBe(true);
    expect(world.logs.join("\n")).toMatch(new RegExp(`Run ${run} ended without its last step`));
    expect(sim.homePage()).toContain("oneone11");
  });
  it("does not go on when GitHub cannot say if the other run works", async () => {
    await sim.start("release", { INPUT_SCOPE: "websites" }).all({ vanish: "websites" });
    const [run] = Object.keys(world.runs);
    const job = await ready("rollback", { INPUT_RELEASE: run, INPUT_SCOPE: "websites" });
    world.calls.length = 0;
    world.github[`/actions/runs/${run}`] = new Error("GitHub answered 503");
    await refused(job, /503/);
  });
  it("gives the sign to one of two runs that start at the same moment", async () => {
    const job = await ready("release", { INPUT_SCOPE: "websites" });
    world.records.set("releases/lease-000001.json", Buffer.from('{"run":"77"}'));
    let first = true;
    world.faults["s3api list-objects-v2"] = (option) => { if (first && option("--prefix") === "releases/lease-") { first = false; return []; } return undefined; };
    await refused(job, /at the same moment/);
  });
  it("stops for a sign that is damaged", async () => { const job = await ready(); world.records.set("releases/lease-000001.json", Buffer.from('{"run":"x"}')); await refused(job, /damaged/); });
  it("gives the sign back at the end, also after a fault", async () => {
    world.migrationFails = true;
    await sim.start("release").all();
    expect(leases()).toEqual(["releases/lease-000001.done.json", "releases/lease-000001.json"]);
  });
  it("gives the sign back when the first step stops", async () => {
    const job = await ready();
    world.database.BackupRetentionPeriod = 1;
    await expect(job.go("begin")).rejects.toThrow();
    expect(leases()).toEqual(["releases/lease-000001.done.json", "releases/lease-000001.json"]);
  });
});

describe("the GitHub identity that AWS accepts", () => {
  const good = (file, environment) => ({
    aud: "sts.amazonaws.com", ref: "refs/heads/main", repository_id: "1481174537", repository_owner_id: "167999031", job_workflow_ref: `han669669/papa/.github/workflows/${file}@refs/heads/main`,
    sub: `repo:han669669@167999031/papa@1481174537:environment:${environment}`,
  });
  const RELEASE = good("production-release-run.yml", "production");
  it.each([["ProdPreviewRole", "production-preview", ["release", "rollback"]], ["ProdDeployRole", "production", ["release", "rollback"]], ["ProdMigrateRole", "production", ["release"]]])("%s takes only its files and its environment", (role, environment, kinds) => {
    for (const kind of ["release", "rollback"]) expect(access.trusts(role, good(`production-${kind}-run.yml`, environment)), kind).toBe(kinds.includes(kind));
    expect(access.trusts(role, good("production-release-run.yml", environment === "production" ? "production-preview" : "production"))).toBe(false);
    expect(access.trusts(role, good("live-test-run.yml", "live-test"))).toBe(false);
  });
  it.each(Object.keys(RELEASE))("refuses a token without %s", (name) => { const { [name]: gone, ...rest } = RELEASE; expect(gone).toBeTruthy(); expect(access.trusts("ProdDeployRole", rest)).toBe(false); });
  it.each([
    ["the file that only calls", { job_workflow_ref: "han669669/papa/.github/workflows/production-release.yml@refs/heads/main" }], ["another file", { job_workflow_ref: "han669669/papa/.github/workflows/deploy.yml@refs/heads/main" }],
    ["the file on a branch", { job_workflow_ref: "han669669/papa/.github/workflows/production-release-run.yml@refs/heads/x" }], ["the file in another repository", { job_workflow_ref: "someone/papa/.github/workflows/production-release-run.yml@refs/heads/main" }],
    ["a branch", { ref: "refs/heads/x" }], ["a tag", { ref: "refs/tags/main" }], ["a pull request", { ref: "refs/pull/1/merge", sub: "repo:han669669@167999031/papa@1481174537:pull_request" }], ["a copy of the repository", { repository_id: "1" }], ["another owner", { repository_owner_id: "1" }], ["another audience", { aud: "https://github.com/someone" }],
  ])("refuses %s", (_, change) => { for (const role of ["ProdDeployRole", "ProdPreviewRole", "ProdMigrateRole", "DevLiveTestRole"]) expect(access.trusts(role, { ...RELEASE, ...change }), role).toBe(false); });
  it("gives the live test role to the live test alone", () => { expect(access.trusts("DevLiveTestRole", good("live-test-run.yml", "live-test"))).toBe(true); expect(access.trusts("DevLiveTestRole", RELEASE)).toBe(false); });
});
