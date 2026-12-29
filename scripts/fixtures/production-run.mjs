// Runs the phases of a production run in the order of the workflows, against the simulated production.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { App } from "aws-cdk-lib";
import { PapaGithubDeployStack } from "../../infra/lib/github-deploy-stack.ts";
import { phase } from "../production/release.mjs";
import { readObject } from "./fake-aws.mjs";
import { APPROVER, COMMIT, production } from "./fake-production.mjs";
import { accessModel } from "./iam.mjs";

export const POLICY = { ...JSON.parse(readFileSync(new URL("../production/policy.json", import.meta.url), "utf8")), approverIds: [APPROVER] };
const ORDER = { release: ["database", "stack", "websites", "verify"], rollback: ["websites", "stack", "verify"] };
const ROLE = { preview: "ProdPreviewRole", database: "ProdMigrateRole" };
const REPOSITORY = { owner: "han669669", ownerId: 167999031, name: "papa", id: 1481174537 };
/** The access stack as the CDK makes it now, so no test works with a hand-written copy of the rights. */
export const accessTemplate = (() => {
  const app = new App();
  new PapaGithubDeployStack(app, "PapaGithubDeployStack", { repository: REPOSITORY, monthlyBudgetUsd: 25, env: { region: "ap-southeast-2" } });
  return app.synth().getStackByName("PapaGithubDeployStack").template;
})();
export const access = accessModel(accessTemplate);

/** A new production world with its helpers. Call "close" at the end. */
export function openWorld(options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "papa-prod-test-"));
  const world = production(dir, { access, ...options });
  let nextRun = 9001;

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
    world.runs[run] = { kind, status: "in_progress" };
    const job = { env, run, go };
    job.preview = async () => { const { digest, manifest } = await go("preview"); env.PAPA_PREVIEW_DIGEST = digest; return manifest; };
    job.approve = (change = {}) => {
      const words = `${kind === "release" ? `release ${env.INPUT_SCOPE} ${COMMIT.slice(0, 16)}` : `roll back ${env.INPUT_SCOPE} run ${env.INPUT_RELEASE}`} preview ${env.PAPA_PREVIEW_DIGEST.slice(0, 16)}`;
      world.approvals = [{ state: "approved", comment: words, user: { id: APPROVER }, environments: [{ name: "production" }], ...change }];
    };
    /** Runs the steps as the workflow does: a fault stops the next ones, and "finish" always runs once "begin" was good. */
    job.release = async (hooks) => { try { return await job.steps(hooks); } finally { world.runs[run].status = "completed"; } };
    job.steps = async (hooks = {}) => {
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
  return { dir, world, start, record, changed, homePage, close: () => rmSync(dir, { recursive: true, force: true }) };
}
