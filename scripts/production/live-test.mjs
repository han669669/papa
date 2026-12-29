#!/usr/bin/env node
// Runs the full live test with images on a11-dev and writes the evidence that a production release needs.
// Only the workflow "Live test on a11-dev" calls it, after the owner's yes: each run buys images (docs/production-releases.md).
//   node scripts/production/live-test.mjs <new folder for the evidence>
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assetsOf } from "./changes.mjs";
import { publicReport, reportFaults, runnerDigest } from "./evidence.mjs";
import { checkCi, checkDevDeploy, checkNewest, githubReader, isRun, sha256 } from "./guards.mjs";
import { awsCaller, redact } from "./store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const STACK = "PapaDevStack";

/** What is live on a11-dev: the code of the stack, the image of PixelFunction and the commit of both websites. */
export function readApp(aws, folder) {
  const [stack] = aws("cloudformation", "describe-stacks", "--stack-name", STACK).Stacks;
  if (stack.StackName !== STACK || !/_COMPLETE$/.test(stack.StackStatus)) throw new Error("a11-dev is not ready.");
  const outputs = Object.fromEntries(stack.Outputs.map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
  const body = aws("cloudformation", "get-template", "--stack-name", STACK, "--template-stage", "Original").TemplateBody;
  const template = typeof body === "string" ? JSON.parse(body) : body;
  const { files, images } = assetsOf(template);
  const pixels = aws("cloudformation", "list-stack-resources", "--stack-name", STACK, "--query", "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function'].[LogicalResourceId,PhysicalResourceId]").filter(([id]) => id.startsWith("PixelFunction"));
  if (pixels.length !== 1 || images.length !== 1) throw new Error("PixelFunction of a11-dev cannot be found.");
  const pixel = aws("lambda", "get-function-configuration", "--function-name", pixels[0][1]);
  const websites = Object.fromEntries([["web", outputs.WebBucketName], ["marketing", outputs.MarketingBucketName]].map(([site, bucket]) => {
    const file = path.join(folder, `lock-${site}.json`);
    aws("s3api", "get-object", "--bucket", bucket, "--key", ".papa-release/lock.json", file);
    return [site, JSON.parse(readFileSync(file, "utf8")).last?.commit ?? null];
  }));
  return { updated: stack.LastUpdatedTime ?? null, templateSha256: sha256(JSON.stringify(template)), files, images, pixel: { tag: images[0], digest: pixel.CodeSha256, updated: pixel.LastModified }, websites };
}

export async function main(folder, given = {}) {
  const { env = process.env, now = Date.now, log = console.log } = given;
  const need = (good, reason) => { if (!good) throw new Error(reason); };
  need(env.PAPA_LIVE_TEST === "on", "The live test workflow is switched off. Han has not finished its set-up (docs/production-releases.md).");
  need(env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_REF === "refs/heads/main" && env.GITHUB_RUN_ATTEMPT === "1" && isRun(env.GITHUB_RUN_ID), "This test starts only by hand, from main, and only once for each approval.");
  const git = given.git ?? ((...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim());
  const commit = git("rev-parse", "HEAD");
  need(env.INPUT_COMMIT === commit && env.GITHUB_SHA === commit && !git("status", "--porcelain"), "This checkout is not the commit that was approved.");
  need(path.isAbsolute(folder ?? "") && !existsSync(folder), "Give a new folder for the evidence.");
  const github = given.github ?? githubReader(env);
  await checkNewest(github, commit);
  await checkCi(github, commit);
  const deploy = await checkDevDeploy(github, commit);
  const aws = given.aws ?? awsCaller(env, "ap-southeast-2");
  need(/:assumed-role\/PapaGithubDeployStack-DevLiveTestRole[A-Za-z0-9]*-[A-Za-z0-9]+\//.test(aws("sts", "get-caller-identity")?.Arn ?? ""), "This AWS session is not the DevLiveTestRole of Papa.");

  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const work = `${folder}-private`;
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const app = readApp(aws, work);
  need(Object.values(app.websites).every((one) => one === commit), "The websites of a11-dev have another commit.");

  const raw = path.join(work, "report.json");
  const startedAt = new Date(now()).toISOString();
  // The log of a workflow is public and the test can print an address, so its output stays on the runner.
  const run = given.run ?? ((name, args, options) => { const out = openSync(path.join(work, "output.txt"), "w", 0o600); return spawnSync(name, args, { cwd: ROOT, stdio: ["ignore", out, out], ...options }).status; });
  const exitCode = run(process.execPath, ["scripts/e2e-live.mjs"], { env: { ...env, GH_TOKEN: "", PAPA_E2E_STACK: STACK, PAPA_E2E_IMAGES: "yes", PAPA_E2E_ENGINES: "yes", PAPA_E2E_REPORT: raw, PAPA_E2E_SHORT: "", PAPA_E2E_ALLOW_PROD: "" } });
  const endedAt = new Date(now()).toISOString();
  need(existsSync(raw), `The test stopped with exit code ${exitCode} and wrote no report.`);
  const rawText = readFileSync(raw, "utf8");
  const report = publicReport(JSON.parse(rawText));
  const appAfter = readApp(aws, work);
  const reportText = `${JSON.stringify(report, null, 2)}\n`;
  writeFileSync(path.join(folder, "report.json"), reportText);
  writeFileSync(path.join(folder, "evidence.json"), `${JSON.stringify({
    format: 1, environment: "live-test", region: "ap-southeast-2", stack: STACK, commit, run: env.GITHUB_RUN_ID, deploy: { run: deploy.run, attempt: deploy.attempt }, runnerSha256: runnerDigest(git, commit),
    startedAt, endedAt, exitCode, app, appAfter, reportSha256: sha256(reportText), rawReportSha256: sha256(rawText),
  }, null, 2)}\n`);
  const faults = [...reportFaults(report), ...(exitCode === 0 ? [] : [`exit code ${exitCode}`]), ...(JSON.stringify(app) === JSON.stringify(appAfter) ? [] : ["a11-dev changed during the test"])];
  log(redact(`${report.passed} steps passed, ${report.failed} failed, ${report.mail.read.filter(({ from }) => from === "mail").length} real mails.`));
  for (const { name, ok } of report.steps) if (ok !== true) log(redact(`FAILED: ${name}`));
  if (faults.length) throw new Error(`This test is no proof: ${faults.join("; ")}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv[2]).catch((error) => { console.error(redact(error.message)); process.exitCode = 1; });
}
