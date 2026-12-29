/* global fetch */
// Who may start and approve a production release, and what GitHub must prove first. Every doubt is a refusal.
import { createHash } from "node:crypto";

export const PARTS = {
  websites: ["websites"],
  stack: ["stack"],
  "stack-and-database": ["database", "stack"],
  everything: ["database", "stack", "websites"],
};
export const ROLLBACK_PARTS = { web: ["websites"], marketing: ["websites"], websites: ["websites"], stack: ["stack"], everything: ["websites", "stack"] };
export const isCommit = (value) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value ?? "");
export const isRun = (value) => /^[1-9]\d{0,18}$/.test(value ?? "");
export const isCopy = (value) => /^\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(value ?? "");
export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** The inputs of a run, from the environment. A value outside the lists stops the run before any sign-in. */
export function readRequest(env, kind) {
  const need = (good, reason) => { if (!good) throw new Error(reason); };
  need(env.PAPA_PROD_RELEASES === "on", "Production releases are switched off. Han has not finished the one-time set-up (docs/production-releases.md).");
  need(env.GITHUB_EVENT_NAME === "workflow_dispatch", "A production run starts only by hand, from the Actions page.");
  need(env.GITHUB_REF === "refs/heads/main", "A production run works only from main.");
  need(env.GITHUB_RUN_ATTEMPT === "1", "A production run cannot be repeated with an old approval. Start a new run.");
  need(isRun(env.GITHUB_RUN_ID), "The run id is missing.");
  need(isCommit(env.INPUT_COMMIT), "The commit must be the full commit id.");
  need(env.INPUT_COMMIT === env.GITHUB_SHA, "The commit is not the newest commit of main. Read what changed, then start again with the new commit.");
  const flag = (name) => {
    need(["true", "false"].includes(env[name]), `${name} must be true or false.`);
    return env[name] === "true";
  };
  const request = { kind, run: env.GITHUB_RUN_ID, commit: env.INPUT_COMMIT, scope: env.INPUT_SCOPE };
  if (kind === "release") {
    need(Object.hasOwn(PARTS, request.scope ?? ""), "The scope is not in the list.");
    return { ...request, parts: PARTS[request.scope], allowLaunchChange: flag("INPUT_ALLOW_LAUNCH_CHANGE") };
  }
  need(Object.hasOwn(ROLLBACK_PARTS, request.scope ?? ""), "The scope is not in the list.");
  need(isRun(env.INPUT_RELEASE), "Give the run number of the release that you want to undo.");
  need(!env.INPUT_WEBSITE_COPY || isCopy(env.INPUT_WEBSITE_COPY), "The website copy is not a saved copy id.");
  need(["stop", "skip", "restore"].includes(env.INPUT_RETIRED), "The choice for retired files is stop, skip or restore.");
  return {
    ...request, parts: ROLLBACK_PARTS[request.scope], undo: env.INPUT_RELEASE, copy: env.INPUT_WEBSITE_COPY || null,
    retired: env.INPUT_RETIRED, databaseAccepted: flag("INPUT_OLD_API_WORKS_WITH_NEW_DATABASE"),
  };
}

/** Reads GitHub with the token of the job. An answer that is not good is a fault. */
export const githubReader = (env, get = fetch) => async (path) => {
  const answer = await get(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}${path}`, {
    headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
  });
  if (!answer.ok) throw new Error(`GitHub answered ${answer.status} for ${path.split("?")[0]}`);
  return answer.json();
};

/** GitHub makes an environment with no protection when a workflow names a missing one, so the protection is checked first. */
export async function checkEnvironments(github, policy) {
  if (!policy.approverIds.length) throw new Error("No approver is set in scripts/production/policy.json.");
  if (policy.approverIds.some((id) => !Number.isInteger(id) || policy.agentAccountIds.includes(id))) {
    throw new Error("An approver must be an account that no agent can use.");
  }
  for (const name of ["production", "production-preview"]) {
    const found = await github(`/environments/${name}`);
    const branches = await github(`/environments/${name}/deployment-branch-policies`);
    const rules = found.deployment_branch_policy;
    if (!rules?.custom_branch_policies || branches.branch_policies?.length !== 1 || branches.branch_policies[0].name !== "main" || (branches.branch_policies[0].type ?? "branch") !== "branch") {
      throw new Error(`The environment ${name} must allow the branch main only.`);
    }
    if (name !== "production") continue;
    const review = found.protection_rules?.find((rule) => rule.type === "required_reviewers");
    const people = review?.reviewers ?? [];
    if (!people.length || people.some(({ type, reviewer }) => type !== "User" || !policy.approverIds.includes(reviewer?.id))) throw new Error("The environment production must have the approver as its only reviewer.");
    if (review.prevent_self_review !== true) throw new Error("The environment production must refuse an approval by the person who started the run.");
    if (found.can_admins_bypass !== false) throw new Error("The environment production must not let an administrator skip the approval.");
  }
}

async function newestRun(github, file, commit, event) {
  const { workflow_runs: runs = [] } = await github(`/actions/workflows/${file}/runs?head_sha=${commit}&event=${event}&branch=main&per_page=100`);
  return runs.filter((run) => run.head_sha === commit && run.event === event && run.head_branch === "main").sort((a, b) => b.run_number - a.run_number)[0];
}
export async function checkCi(github, commit) {
  const run = await newestRun(github, "ci.yml", commit, "push");
  if (run?.status !== "completed" || run.conclusion !== "success") throw new Error(`CI did not pass on main for ${commit.slice(0, 12)}.`);
  return run.id;
}
/** The workflow also ends well when it skips its deploy job, so the job itself is checked. */
export async function checkDevDeploy(github, commit) {
  const run = await newestRun(github, "deploy.yml", commit, "workflow_run");
  if (run?.status !== "completed" || run.conclusion !== "success") throw new Error(`Deploy a11-dev did not pass for ${commit.slice(0, 12)}.`);
  const { jobs = [] } = await github(`/actions/runs/${run.id}/jobs?per_page=100`);
  const job = jobs.find(({ name }) => name === "deploy");
  if (job?.conclusion !== "success") throw new Error(`Deploy a11-dev did not deploy ${commit.slice(0, 12)}.`);
  return { run: run.id, completedAt: job.completed_at };
}

/** Files that change neither the app nor what a test of the app proves. Everything else needs a new live test. */
const NO_APP = [/^docs\//, /^[^/]+\.md$/, /^\.github\//, /^scripts\//, /^infra\/test\//, /^infra\/lib\/github-deploy-stack\.ts$/, /^\.env\.example$/, /\.test\.(?:ts|tsx|mjs)$/];
export const changesApp = (file) => !NO_APP.some((pattern) => pattern.test(file));

export function readEvidence(status, policy) {
  const [, passed, total, digest] = /^(\d+)\/(\d+) images=yes skipped=0 sha256=([0-9a-f]{64})$/.exec(status?.description ?? "") ?? [];
  if (status?.state !== "success" || !passed || passed !== total || Number(total) < policy.liveTestsNeeded) return null;
  return { passed: Number(passed), total: Number(total), reportSha256: digest, at: status.created_at, by: status.creator?.login ?? "unknown" };
}
/** The full live test with images: on this commit, or on an earlier one when nothing in the app changed since. */
export async function checkLiveTest(github, git, commit, policy) {
  for (const tested of git("rev-list", "--first-parent", "-n", "50", commit).split("\n")) {
    const changed = tested === commit ? [] : git("diff", "--name-only", "--no-renames", tested, commit).split("\n").filter(Boolean).filter(changesApp);
    if (changed.length) throw new Error(`No full live test with images covers this commit. Since the last commit that could count, these files changed: ${changed.slice(0, 5).join(", ")}.`);
    const statuses = await github(`/commits/${tested}/statuses?per_page=100`);
    // GitHub gives the newest first. A newer failed test takes the place of an older good one.
    const status = statuses.find(({ context }) => context === policy.liveTestStatus);
    if (!status) continue;
    const evidence = readEvidence(status, policy);
    if (!evidence) throw new Error(`The newest live test with images on ${tested.slice(0, 12)} did not pass in full.`);
    await checkDevDeploy(github, tested);
    return { ...evidence, commit: tested };
  }
  throw new Error("No full live test with images is on record for this commit.");
}

/** A release is for the newest commit of main. One that waited for its approval while main went on is too old. */
export async function checkNewest(github, commit) {
  const branch = await github("/branches/main");
  if (branch?.commit?.sha !== commit) throw new Error("main has another newest commit now. Start a new run.");
}

/**
 * The words that the approver types. They tie the approval to one commit, one scope and one preview.
 * 16 characters, because the output hides 12 digits in a row as an AWS account.
 */
export const approvalWords = ({ kind, scope, commit, undo }, digest) =>
  `${kind === "release" ? "release" : "roll back"} ${scope} ${kind === "release" ? commit.slice(0, 16) : `run ${undo}`} preview ${digest.slice(0, 16)}`;

export async function checkApproval(github, env, policy, request, digest) {
  const run = await github(`/actions/runs/${request.run}`);
  if (run.head_sha !== request.commit || run.event !== "workflow_dispatch" || run.head_branch !== "main" || run.run_attempt !== 1) throw new Error("GitHub's record of this run does not match the request.");
  const reviews = (await github(`/actions/runs/${request.run}/approvals`)).filter(({ environments }) => environments?.some(({ name }) => name === "production"));
  if (reviews.length !== 1 || reviews[0].state !== "approved") throw new Error("There is no single approval for this run.");
  const [{ user, comment }] = reviews;
  if (!policy.approverIds.includes(user?.id)) throw new Error("The approval is not from the approver in the policy.");
  if ([run.actor?.id, run.triggering_actor?.id].includes(user.id)) throw new Error("The person who started the run cannot approve it.");
  const words = approvalWords(request, digest);
  if ((comment ?? "").trim() !== words) throw new Error(`The approval comment is not exactly: ${words}`);
  return { approver: user.id, words };
}
