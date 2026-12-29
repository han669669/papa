// Offline tests of the program that makes the evidence. The live test, AWS and GitHub are simulated. "unzip" is the real program.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPROVER, COMMIT, template } from "../fixtures/fake-production.mjs";
import { POLICY, access } from "../fixtures/production-run.mjs";
import { needsOf } from "../fixtures/iam.mjs";
import { REQUIRED, checkLiveTest } from "./evidence.mjs";
import { sha256 } from "./guards.mjs";
import { main } from "./live-test.mjs";

const ADDRESS = "https://d111abc.cloudfront.example";
let dir;
let world;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "papa-live-test-"));
  world = {
    time: Date.parse("2026-12-29T10:10:00Z"), logs: [], env: null, exitCode: 0, pixel: "f".repeat(64), lock: COMMIT, role: "DevLiveTestRole",
    report: { stack: "PapaDevStack", web: ADDRESS, ranAt: "2026-12-29T10:40:00Z", images: true, passed: 76, failed: 0, skipped: [], mail: { mode: "agentmail", reason: "x", read: REQUIRED.mail.map((what) => ({ what, from: "mail" })) }, results: REQUIRED.steps.map((name) => ({ name, ok: true, detail: { note: "person@mail.example", ...(REQUIRED.leftOutByDesign[name] ? { skipped: REQUIRED.leftOutByDesign[name] } : {}) } })) },
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const git = (...args) => ({ "rev-parse": COMMIT, status: world.dirty ?? "", "ls-tree": "files", "rev-list": COMMIT })[args[0]];
const run = (id, event) => ({ workflow_runs: [{ id, run_number: id, run_attempt: 1, head_sha: COMMIT, head_branch: "main", event, status: "completed", conclusion: world[event] ?? "success" }] });
const github = Object.assign(async (url) => {
  const [name] = url.split("?");
  if (name === "/branches/main") return { commit: { sha: world.newest ?? COMMIT } };
  if (name.endsWith("/ci.yml/runs")) return run(11, "push");
  if (name.endsWith("/deploy.yml/runs")) return run(12, "workflow_run");
  if (name.endsWith("/live-test.yml/runs")) return run(13, "workflow_dispatch");
  if (name === "/actions/runs/12/jobs") return { jobs: [{ name: "deploy", conclusion: "success", completed_at: "2026-12-29T10:00:00Z" }] };
  if (name === "/actions/runs/13/approvals") return [{ state: "approved", user: { id: APPROVER }, environments: [{ name: "live-test" }] }];
  if (name === "/actions/runs/13/artifacts") return { artifacts: [{ id: 5, name: "live-test-evidence", expired: false, digest: `sha256:${sha256(readFileSync(path.join(dir, "e.zip")))}` }] };
  throw new Error(`404 ${name}`);
}, { file: async () => readFileSync(path.join(dir, "e.zip")) });
const aws = (...args) => {
  const [service, action] = args;
  const lacks = access.lacks("DevLiveTestRole", needsOf(args));
  if (lacks) throw new Error(`AccessDenied ${lacks[0]} ${lacks[1]}`);
  if (service === "sts") return { Arn: `arn:aws:sts::${"1".repeat(12)}:assumed-role/PapaGithubDeployStack-${world.role}1A-Xy/s` };
  if (action === "describe-stacks") return { Stacks: [{ StackName: "PapaDevStack", StackStatus: "UPDATE_COMPLETE", LastUpdatedTime: "t", Outputs: [["WebBucketName", "papadevstack-webbucket-1"], ["MarketingBucketName", "papadevstack-marketingbucket-1"]].map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
  if (action === "get-template") return { TemplateBody: template("two") };
  if (action === "list-stack-resources") return [["PixelFunction1A", "PapaDevStack-PixelFunction1A-x"], ["ApiFunction", "PapaDevStack-ApiFunction-x"]];
  if (action === "get-function-configuration") return { CodeSha256: world.pixel, LastModified: "t" };
  if (action === "get-object") { writeFileSync(args.at(-1), JSON.stringify({ last: { commit: world.lock } })); return {}; }
  throw new Error(`unknown ${service} ${action}`);
};
const go = (env = {}) => main(path.join(dir, "out"), {
  env: { PAPA_LIVE_TEST: "on", GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "13", INPUT_COMMIT: COMMIT, GITHUB_SHA: COMMIT, GH_TOKEN: "t", ...env },
  now: () => world.time, log: (line) => world.logs.push(line), git, github, aws,
  run: (_, args, options) => { world.env = options.env; world.args = args; world.during?.(); world.time += 40 * 60_000; if (world.report) writeFileSync(options.env.PAPA_E2E_REPORT, JSON.stringify(world.report)); return world.exitCode; },
});

describe("the program that makes the evidence", () => {
  it("makes files that the release check accepts, read back from a real zip file", async () => {
    await go();
    expect(world.args).toEqual(["scripts/e2e-live.mjs"]);
    expect(world.env).toMatchObject({ PAPA_E2E_STACK: "PapaDevStack", PAPA_E2E_IMAGES: "yes", PAPA_E2E_SHORT: "", PAPA_E2E_ALLOW_PROD: "", GH_TOKEN: "" });
    execFileSync("python3", ["-I", "-m", "zipfile", "-c", path.join(dir, "e.zip"), path.join(dir, "out/evidence.json"), path.join(dir, "out/report.json")]);
    const command = (name, args, options) => {
      if (name !== "gh") return execFileSync(name, args, options);
      return JSON.stringify([{ verificationResult: { signature: { certificate: { runInvocationURI: "https://github.com/han669669/papa/actions/runs/13/attempts/1" } } } }]);
    };
    expect(await checkLiveTest({ github, git, command, commit: COMMIT, policy: POLICY, now: world.time, work: path.join(dir, "work") })).toMatchObject({ commit: COMMIT, passed: 76, pixel: { digest: "f".repeat(64) } });
  });
  it("puts no address, no mail address and no detail into the public files or the log", async () => {
    await go();
    for (const text of [readFileSync(path.join(dir, "out/report.json"), "utf8"), readFileSync(path.join(dir, "out/evidence.json"), "utf8"), world.logs.join()]) expect(text).not.toMatch(/cloudfront|@mail|note/);
  });
  it.each([
    ["the switch is off", { PAPA_LIVE_TEST: "" }, /switched off/], ["a push starts it", { GITHUB_EVENT_NAME: "push" }, /only by hand/], ["it is a second try", { GITHUB_RUN_ATTEMPT: "2" }, /only by hand/], ["it is on a branch", { GITHUB_REF: "refs/heads/x" }, /only by hand/], ["the commit is another one", { INPUT_COMMIT: "a" }, /not the commit/],
  ])("does not start when %s", async (_, env, reason) => { await expect(go(env)).rejects.toThrow(reason); expect(world.env).toBeNull(); });
  it.each([
    ["CI failed", () => { world.push = "failure"; }, /CI did not pass/], ["the deployment failed", () => { world.workflow_run = "failure"; }, /did not pass/], ["main went on", () => { world.newest = "d".repeat(40); }, /newest commit/],
    ["the checkout is changed", () => { world.dirty = " M x"; }, /not the commit/], ["the role is another one", () => { world.role = "DevDeployRole"; }, /not the DevLiveTestRole/], ["a11-dev has another commit", () => { world.lock = "x"; }, /another commit/],
  ])("buys no image when %s", async (_, change, reason) => { change(); await expect(go()).rejects.toThrow(reason); expect(world.env).toBeNull(); });
  it.each([
    ["a step fails", () => { world.report.results[4].ok = false; world.report.failed = 1; world.report.passed = 75; world.exitCode = 1; }, /a step did not pass.*exit code 1/],
    ["only the exit code is wrong", () => { world.exitCode = 1; }, /exit code 1/], ["the program was stopped", () => { world.exitCode = null; }, /exit code null/], ["a11-dev changes during the test", () => { world.during = () => { world.pixel = "e".repeat(64); }; }, /changed during the test/],
    ["a mail did not come", () => { world.report.mail.read.pop(); }, /real mails/],
  ])("ends with a fault when %s, so nothing is signed", async (_, change, reason) => { change(); await expect(go()).rejects.toThrow(reason); });
  it("ends with a fault when the test wrote no report", async () => { world.report = null; world.exitCode = 1; await expect(go()).rejects.toThrow(/wrote no report/); expect(existsSync(path.join(dir, "out/evidence.json"))).toBe(false); });
});
