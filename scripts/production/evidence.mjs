/* global Buffer */
// What counts as proof that the full live test with images passed on a11-dev for one commit.
// The proof comes from the workflow "Live test on a11-dev": GitHub signs the file that it makes (docs/production-releases.md).
// A record that somebody writes by hand, such as a commit status, never counts.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkDevDeploy, runsOf, sha256 } from "./guards.mjs";

export const REQUIRED = JSON.parse(readFileSync(new URL("live-test-steps.json", import.meta.url), "utf8"));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const digest = (value) => /^[0-9a-f]{64}$/.test(value ?? "");
const list = (value) => (Array.isArray(value) ? value : []);

/** The files that make the test, by their content in Git. Another test runner gives another value. */
export const runnerDigest = (git, commit) => sha256(git("ls-tree", "-r", commit, "--", "scripts", "package.json", "package-lock.json"));

/** Only the report's names, answers and counts. Details can hold private addresses and stay on the runner. */
export function publicReport(report) {
  return {
    stack: report.stack, ranAt: report.ranAt, images: report.images, passed: report.passed, failed: report.failed, skipped: report.skipped,
    mail: { mode: report.mail?.mode, read: list(report.mail?.read).map(({ what, from }) => ({ what, from })) },
    steps: list(report.results).map(({ name, ok, detail }) => ({ name, ok, ...(detail?.skipped ? { leftOut: detail.skipped } : {}) })),
  };
}

/** Everything that is wrong with a report. An empty list means: every required step ran and passed, with real mail and images. */
export function reportFaults(report) {
  const steps = list(report?.steps);
  const names = steps.map(({ name }) => name);
  const mail = list(report?.mail?.read);
  const missing = REQUIRED.steps.filter((name) => !names.includes(name));
  const other = names.filter((name) => !REQUIRED.steps.includes(name));
  const leftOut = Object.fromEntries(steps.filter((step) => step.leftOut !== undefined).map((step) => [step.name, step.leftOut]));
  return [
    [report?.stack === "PapaDevStack", "it is not from a11-dev"],
    [report?.images === true, "the images were off"],
    [!missing.length, `these steps are missing: ${missing.slice(0, 3).join("; ")}`],
    [!other.length, `these steps are not in the list: ${other.slice(0, 3).join("; ")}`],
    [new Set(names).size === names.length, "a step is there twice"],
    [steps.every(({ ok }) => ok === true), "a step did not pass"],
    [report?.passed === REQUIRED.steps.length && report?.failed === 0 && steps.length === report?.passed, "the counts do not agree"],
    [Array.isArray(report?.skipped) && report.skipped.length === 0, "a step was left out"],
    [same(Object.entries(leftOut).sort(), Object.entries(REQUIRED.leftOutByDesign).sort()), "a part of a step was left out for another reason than the known ones"],
    [report?.mail?.mode === "agentmail" && mail.every(({ from }) => from === "mail"), "the mail was not read from a real inbox"],
    [same(mail.map(({ what }) => what).sort(), [...REQUIRED.mail].sort()), "the list of real mails is not complete"],
  ].filter(([good]) => !good).map(([, reason]) => reason);
}

/** Compares the signed file with what GitHub and Git say now. "known" never comes from the file itself. */
export function evidenceFaults(evidence, reportText, known) {
  const report = JSON.parse(reportText);
  const [started, ended, deployed] = [evidence.startedAt, evidence.endedAt, known.deploy.completedAt].map(Date.parse);
  return [
    ...reportFaults(report),
    ...[
      [evidence.format === 1 && evidence.environment === "live-test" && evidence.region === known.region && evidence.stack === "PapaDevStack", "it is for another environment"],
      [evidence.commit === known.commit, "it is for another commit"],
      [String(evidence.run) === String(known.run), "it is from another run"],
      [evidence.exitCode === 0, "the test did not end with exit code 0"],
      [evidence.runnerSha256 === known.runnerSha256, "it is from another version of the test"],
      [evidence.reportSha256 === sha256(reportText) && digest(evidence.rawReportSha256), "the report is not the one that was signed"],
      [String(evidence.deploy?.run) === String(known.deploy.run) && evidence.deploy?.attempt === known.deploy.attempt, "a11-dev was deployed again after it"],
      [deployed < started && started < Date.parse(report.ranAt) && Date.parse(report.ranAt) <= ended, "its times do not fit"],
      [ended <= known.now && known.now - ended <= known.days * 86_400_000, `it is older than ${known.days} days`],
      [evidence.app && same(evidence.app, evidence.appAfter), "a11-dev changed during the test"],
      [evidence.app?.websites?.web === known.commit && evidence.app?.websites?.marketing === known.commit, "the websites of a11-dev had another commit"],
      [digest(evidence.app?.pixel?.digest) && /^[0-9a-f]{64}$/.test(evidence.app?.pixel?.tag ?? "") && list(evidence.app?.images).includes(evidence.app.pixel.tag), "it does not name the image of PixelFunction"],
    ].filter(([good]) => !good).map(([, reason]) => reason),
  ];
}

/** Documents that no program reads. After any other change the test must run again. */
export const isDocument = (file) => /^docs\/.+\.md$/.test(file) || /^[^/]+\.md$/.test(file);

/** Asks GitHub's signature service who made the file. Every option narrows it: the workflow file, main, the commit, GitHub's own machine. */
function checkSignature(command, file, { policy, commit, run }) {
  const signer = `${policy.repository}/.github/workflows/${policy.liveTest.signer}`;
  let answers;
  try {
    answers = JSON.parse(String(command("gh", ["attestation", "verify", file, "--repo", policy.repository, "--signer-workflow", signer, "--source-ref", "refs/heads/main", "--source-digest", commit, "--deny-self-hosted-runners", "--format", "json"], { stdio: ["ignore", "pipe", "pipe"] })));
  } catch {
    throw new Error("GitHub's signature of the live test is missing or wrong.");
  }
  const wanted = `https://github.com/${policy.repository}/actions/runs/${run}/attempts/1`;
  if (!list(answers).some((answer) => answer.verificationResult?.signature?.certificate?.runInvocationURI === wanted)) throw new Error("The signature of the live test is from another run.");
}

/** Reads the two files of the test from GitHub, and nothing else that could be in the package. */
async function readFiles(github, command, artifact, folder) {
  const bytes = await github.file(`/actions/artifacts/${artifact.id}/zip`);
  if (artifact.digest !== `sha256:${sha256(bytes)}`) throw new Error("The evidence of the live test is damaged.");
  const zip = path.join(folder, "evidence.zip");
  writeFileSync(zip, bytes);
  const read = (...args) => command("unzip", args, { encoding: "buffer", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
  const names = Buffer.from(read("-Z1", zip)).toString().split("\n").filter(Boolean).sort();
  if (!same(names, ["evidence.json", "report.json"])) throw new Error("The evidence of the live test has other files than it must have.");
  return names.map((name) => { const file = path.join(folder, name); writeFileSync(file, Buffer.from(read("-p", zip, name))); return file; });
}

/** The newest run that began a test. A failed or stopped one takes the place of an older good one. A run that nobody approved tested nothing. */
async function newestTest(github, policy, tested) {
  for (const run of await runsOf(github, policy.liveTest.workflow, tested, "workflow_dispatch")) {
    const reviews = list(await github(`/actions/runs/${run.id}/approvals`)).filter(({ state, environments }) => state === "approved" && environments?.some(({ name }) => name === "live-test"));
    if (!reviews.length && run.conclusion !== "success") continue;
    if (reviews.length !== 1 || !policy.approverIds.includes(reviews[0].user?.id)) throw new Error(`The live test on ${tested.slice(0, 12)} has no single approval by the approver.`);
    return run;
  }
  return null;
}

/** The full live test with images: on this commit, or on an earlier one when only documents changed since. */
export async function checkLiveTest({ github, git, command, commit, policy, now, work }) {
  for (const tested of git("rev-list", "--first-parent", "-n", "50", commit).split("\n")) {
    const changed = tested === commit ? [] : git("diff", "--name-only", "--no-renames", tested, commit).split("\n").filter(Boolean).filter((file) => !isDocument(file));
    if (changed.length) throw new Error(`No full live test with images covers this commit. Since the last commit that could count, these files changed: ${changed.slice(0, 5).join(", ")}.`);
    const run = await newestTest(github, policy, tested);
    if (!run) continue;
    const short = tested.slice(0, 12);
    if (run.status !== "completed" || run.conclusion !== "success" || run.run_attempt !== 1) throw new Error(`The newest live test with images on ${short} did not pass at its first attempt.`);
    const { artifacts = [] } = await github(`/actions/runs/${run.id}/artifacts?per_page=100`);
    const [artifact] = artifacts;
    if (artifacts.length !== 1 || artifact.name !== policy.liveTest.artifact || artifact.expired !== false) throw new Error(`The live test on ${short} has no single evidence file that is still kept.`);
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const folder = mkdtempSync(path.join(work, "live-test-"));
    try {
      const [file, report] = await readFiles(github, command, artifact, folder);
      checkSignature(command, file, { policy, commit: tested, run: run.id });
      const text = readFileSync(file, "utf8");
      const evidence = JSON.parse(text);
      const deploy = await checkDevDeploy(github, tested);
      const faults = evidenceFaults(evidence, readFileSync(report, "utf8"), { commit: tested, run: run.id, deploy, runnerSha256: runnerDigest(git, tested), region: policy.region, days: policy.liveTest.days, now });
      if (faults.length) throw new Error(`The live test on ${short} does not count: ${faults.join("; ")}.`);
      return {
        commit: tested, run: run.id, passed: REQUIRED.steps.length, mails: REQUIRED.mail.length, evidenceSha256: sha256(text), reportSha256: evidence.reportSha256, endedAt: evidence.endedAt,
        deploy: deploy.run, pixel: evidence.app.pixel, images: evidence.app.images, files: evidence.app.files, leftOut: Object.entries(REQUIRED.leftOutByDesign).map(([name, reason]) => `${name} (${reason})`),
      };
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  throw new Error("No full live test with images is on record for this commit.");
}
