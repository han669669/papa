#!/usr/bin/env node
// Records on GitHub that the full live test with images passed on a11-dev for one commit. A production release needs this record.
//   node scripts/production/evidence.mjs --commit <full id> --report e2e-live-report.json [--apply]
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkDevDeploy, isCommit, sha256 } from "./guards.mjs";

const policy = JSON.parse(readFileSync(new URL("policy.json", import.meta.url), "utf8"));

/** What GitHub gets: numbers and a checksum. The report itself can hold private addresses and stays off GitHub. */
export function describeReport(text, needed = policy.liveTestsNeeded) {
  const report = JSON.parse(text);
  const faults = [
    [report.stack === "PapaDevStack", "it is not from a11-dev"],
    [report.images === true, "the images were off"],
    [report.failed === 0 && Array.isArray(report.results) && report.results.length === report.passed && report.results.every(({ ok }) => ok !== false), "a step failed"],
    [Array.isArray(report.skipped) && report.skipped.length === 0, "a step was left out"],
    [report.passed >= needed, `it has fewer than ${needed} steps`],
    [report.mail?.mode === "agentmail", "the mail was not read from a real inbox"],
    [Number.isFinite(Date.parse(report.ranAt)), "it has no time"],
  ].filter(([good]) => !good).map(([, reason]) => reason);
  if (faults.length) throw new Error(`This report does not count: ${faults.join(", ")}.`);
  return { ranAt: report.ranAt, description: `${report.passed}/${report.passed} images=yes skipped=0 sha256=${sha256(text)}` };
}

/** The report names no commit, so the test must have run while a11-dev held this one. */
export async function checkTime(github, commit, ranAt) {
  const { completedAt } = await checkDevDeploy(github, commit);
  if (!(Date.parse(completedAt) < Date.parse(ranAt))) throw new Error("The test ended before this commit was on a11-dev.");
  const { workflow_runs: runs = [] } = await github("/actions/workflows/deploy.yml/runs?event=workflow_run&per_page=50");
  const later = runs.filter((run) => run.head_sha !== commit && Date.parse(run.created_at) > Date.parse(completedAt) && Date.parse(run.created_at) < Date.parse(ranAt));
  if (later.length) throw new Error("Another commit went to a11-dev before the test ended, so the test does not count for this one.");
}

async function main(argv) {
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const commit = option("--commit");
  if (!isCommit(commit) || !option("--report")) throw new Error("Give --commit <full id> and --report <file>.");
  const gh = (...args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
  const { ranAt, description } = describeReport(readFileSync(option("--report"), "utf8"));
  await checkTime(async (path) => gh(`repos/${policy.repository}${path}`), commit, ranAt);
  console.log(`${commit.slice(0, 12)}: ${description}`);
  if (!argv.includes("--apply")) return console.log("Preview only. Add --apply to write this to GitHub.");
  gh("-X", "POST", `repos/${policy.repository}/statuses/${commit}`, "-f", "state=success", "-f", `context=${policy.liveTestStatus}`, "-f", `description=${description}`);
  console.log("Recorded.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });
