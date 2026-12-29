#!/usr/bin/env node
/* global Buffer, setTimeout */
// Runs one phase of a production release or rollback. Only the two production workflows call it (docs/production-releases.md).
//   node scripts/production/release.mjs <check|preview|begin|database|stack|websites|verify|finish>
// The approver sees the output of "preview". Everything after that must match it exactly, or it stops.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LOCK_KEY, run as websiteTool } from "../static-release.mjs";
import { assetsOf, changesDigest, codeOf, judge, judgeMigration, launchChanges, launchSettings, partsOf, summarise } from "./changes.mjs";
import { checkLiveTest } from "./evidence.mjs";
import { approvalWords, checkApproval, checkCi, checkDevDeploy, checkEnvironments, checkNewest, githubReader, readRequest, sha256 } from "./guards.mjs";
import { databaseFacts, databaseFaults, differences, only, stackHead, websiteFacts } from "./state.mjs";
import { awsCaller, recordStore, redact, withoutAccess } from "./store.mjs";
import { browserFaults, functionFaults, publicChecks, publicRound, readAlarms, readTarget, watch } from "./verify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SETTLED = ["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE"];
const ROLES = { preview: "ProdPreviewRole", begin: "ProdDeployRole", database: "ProdMigrateRole", stack: "ProdDeployRole", websites: "ProdDeployRole", verify: "ProdDeployRole", finish: "ProdDeployRole" };
const MIGRATIONS = "services/api/src/db/migrations";
const short = (commit) => (commit ? commit.slice(0, 12) : "not known");
const PHASES = { release: ["begin", "database", "stack", "websites", "verify"], rollback: ["begin", "websites", "stack", "verify"] };

export async function phase(name, given = {}) {
  const { env = process.env, root = ROOT, now = Date.now, fetch: get = globalThis.fetch } = given;
  const say = given.log ?? console.log;
  const log = (line) => say(redact(line));
  const policy = given.policy ?? JSON.parse(readFileSync(path.join(root, "scripts/production/policy.json"), "utf8"));
  const git = given.git ?? ((...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim());
  const command = given.command ?? ((file, args, options = {}) => execFileSync(file, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "inherit", "inherit"], ...options }));
  const summary = (text) => { if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${redact(text)}\n`); };
  if (name !== "check" && !Object.hasOwn(ROLES, name)) throw new Error("The phase is not known.");
  const request = readRequest(env, env.PAPA_RELEASE_KIND === "rollback" ? "rollback" : "release");
  if (git("rev-parse", "HEAD") !== request.commit) throw new Error("This checkout is not at the approved commit.");
  if (git("status", "--porcelain")) throw new Error("This checkout has changes that are not in the approved commit.");
  const github = given.github ?? githubReader(env, get);

  const work = path.join(env.RUNNER_TEMP ?? "", "papa-production");
  if (!path.isAbsolute(work)) throw new Error("RUNNER_TEMP is missing.");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  /** What GitHub proves about the commit of a release at this moment: CI, the deployment on a11-dev and the live test with images. */
  const readProofs = async () => ({
    ci: await checkCi(github, request.commit),
    deploy: await checkDevDeploy(github, request.commit),
    liveTest: await checkLiveTest({ github, git, command, commit: request.commit, policy, now: now(), work }),
  });

  // --- Before any AWS session. ---
  if (name === "check") {
    await checkEnvironments(github, policy);
    if (request.kind === "rollback") return log("The request and the protection of production are correct.");
    const { ci, deploy, liveTest } = await readProofs();
    log(`CI ${ci.run} passed, a11-dev has this commit (run ${deploy.run}), and the signed live test with images (run ${liveTest.run}) passed all ${liveTest.passed} steps at ${short(liveTest.commit)}.`);
    return liveTest;
  }

  const stateFile = path.join(work, "state.json");
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  const save = (value) => { Object.assign(state, value); writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 }); };
  const aws = given.aws ?? awsCaller(env, policy.region);

  // --- The right account, role and stack. ---
  const identity = aws("sts", "get-caller-identity");
  if (!new RegExp(`:assumed-role/PapaGithubDeployStack-${ROLES[name]}[A-Za-z0-9]*-[A-Za-z0-9]+/`).test(identity?.Arn ?? "")) throw new Error(`This AWS session is not the ${ROLES[name]} of Papa.`);
  if ((env.AWS_REGION ?? "") !== policy.region) throw new Error("The AWS region is not Sydney.");
  const describe = () => {
    const found = aws("cloudformation", "describe-stacks", "--stack-name", policy.stack)?.Stacks?.[0];
    const outputs = Object.fromEntries((found?.Outputs ?? []).map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
    if (found?.StackName !== policy.stack || found.StackId?.split(":")[4] !== identity.Account) throw new Error("This is not the production stack of Papa.");
    if (outputs.MarketingPublicUrl !== policy.websites.marketing || outputs.WebPublicUrl !== policy.websites.app) throw new Error("This stack does not serve Papa.'s production addresses.");
    return { found, outputs };
  };
  const { found: live, outputs } = describe();
  // The migration role cannot read the records. It needs none: the approved list is in the state of this job.
  const store = name === "database" ? null : recordStore(aws, env.PAPA_PROD_RELEASE_BUCKET);
  const releaseFolder = path.join(work, "website-releases");
  const readTemplate = () => {
    const body = aws("cloudformation", "get-template", "--stack-name", policy.stack, "--template-stage", "Original").TemplateBody;
    const text = typeof body === "string" ? body : JSON.stringify(body);
    // The CLI gives a JSON template as an object, so the digest is over one fixed form.
    return { template: JSON.parse(text), sha256: sha256(JSON.stringify(JSON.parse(text))) };
  };
  const readLocks = () => Object.fromEntries(["web", "marketing"].map((site) => {
    const file = path.join(work, `lock-${site}.json`);
    try {
      aws("s3api", "get-object", "--bucket", outputs[site === "web" ? "WebBucketName" : "MarketingBucketName"], "--key", LOCK_KEY, file);
      return [site, readFileSync(file, "utf8")];
    } catch (error) {
      if (/NoSuchKey|\b404\b/.test(error.aws ?? "")) return [site, null];
      throw error;
    }
  }));
  const lastOf = (part) => {
    for (const { run } of store.runs()) {
      const result = store.get(run, "result");
      if (result?.parts?.[part]) return { run, ...result.parts[part] };
    }
    return null;
  };
  /** What is live now, each part by itself, and how sure that is. */
  function baseline() {
    const { template, sha256: templateSha256 } = readTemplate();
    const stack = lastOf("stack");
    const data = lastOf("database");
    const locks = readLocks();
    const websites = Object.fromEntries(Object.entries(locks).map(([site, text]) => {
      let last = null;
      try { last = JSON.parse(text)?.last ?? null; } catch { throw new Error(`The release lock of the ${site} website is damaged. See "A damaged lock" in docs/static-releases.md.`); }
      return [site, last?.commit ? { commit: last.commit, result: last.result, source: "the release lock of the website" } : { commit: policy.firstBaseline.websites, source: policy.firstBaseline.source }];
    }));
    const { cluster, facts: databaseNow } = readDatabase();
    const functions = readFunctions();
    return {
      template,
      value: {
        websites,
        stack: { ...(stack?.templateSha256 === templateSha256 ? { commit: stack.commit, source: `release run ${stack.run}, proved by the template` } : { commit: policy.firstBaseline.stack, source: stack ? "NOT PROVED: the live template is not the one of the last recorded release" : policy.firstBaseline.source }), status: live.StackStatus, templateSha256, functions, images: assetsOf(template).images },
        database: { ...(data ? { migration: data.migration, source: `release run ${data.run}` } : { migration: policy.firstBaseline.migration, source: policy.firstBaseline.source }), status: cluster.Status, backupDays: cluster.BackupRetentionPeriod, restorableTo: cluster.LatestRestorableTime },
      },
      // Everything that must stay as the approver saw it. What moves by itself is not in it, such as the time of the last backup.
      facts: { stack: stackHead(live), code: { templateSha256, functions }, database: databaseNow, alarms: alarmFacts(), locks, records: { database: data?.migration ?? null, stack: stack?.run ?? null } },
    };
  }
  function readDatabase() {
    const cluster = aws("rds", "describe-db-clusters", "--db-cluster-identifier", "papa-prod-db")?.DBClusters?.[0];
    if (!cluster) throw new Error("The production database cannot be read.");
    return { cluster, facts: databaseFacts(cluster), faults: databaseFaults(cluster, policy, now()) };
  }
  function readFunctions() {
    return readTarget(aws, policy).functions.map(({ id, name: physical }) => {
      const found = aws("lambda", "get-function-configuration", "--function-name", physical);
      return { id, codeSha256: found.CodeSha256, updated: found.LastModified, package: found.PackageType, settings: sha256(JSON.stringify(Object.entries(found.Environment?.Variables ?? {}).sort())) };
    }).sort((a, b) => (a.id < b.id ? -1 : 1));
  }
  const alarmFacts = () => readAlarms(aws, policy).map(({ name: alarm, on, settings }) => ({ alarm, on, settings })).sort((a, b) => (a.alarm < b.alarm ? -1 : 1));
  /** Reads one part of production again, for a comparison just before an operation. */
  const READ = {
    stack: () => stackHead(describe().found), code: () => ({ templateSha256: readTemplate().sha256, functions: readFunctions() }), database: () => readDatabase().facts, alarms: alarmFacts, locks: readLocks,
  };
  /** Stops when a part is not as this run left it. "state.expected" starts as the approved preview and follows only this run's own approved changes. */
  function unchanged(parts) {
    const changed = differences(only(parts, state.expected), Object.fromEntries(parts.map((part) => [part, READ[part]()])));
    if (changed.length) throw new Error(`Production changed after the preview, and not by this run: ${changed.join(", ")}. Nothing more is changed. Start a new run.`);
  }
  const follow = (parts) => save({ expected: { ...state.expected, ...Object.fromEntries(parts.map((part) => [part, READ[part]()])) } });
  /** A rollback needs only the parts that it changes to be as approved: it must work when the rest of production is in trouble. */
  const factsToCompare = () => (request.kind === "release" ? ["stack", "code", "database", "alarms", "locks", "records"] : [...(request.parts.includes("stack") ? ["stack", "code", "database", "records"] : []), ...(request.parts.includes("websites") ? ["locks"] : [])]);
  /**
   * Asks GitHub again if this run may go on: the protection, the approval, and for a release every proof of the commit, each
   * still the one that the approver saw. A rollback needs no healthy commit. "main" and the age count until the first change:
   * after it, a stop would leave production half done.
   */
  async function stillAllowed(manifest, digest) {
    await checkEnvironments(github, policy);
    const approval = await checkApproval(github, env, policy, request, digest);
    if (!Object.keys(state.done ?? {}).length) {
      if (now() - Date.parse(manifest.createdAt) > policy.previewHours * 3_600_000) throw new Error(`The preview is older than ${policy.previewHours} hours. Start a new run.`);
      if (request.kind === "release") await checkNewest(github, request.commit);
    }
    if (request.kind === "release") {
      const other = differences(manifest.proofs, await readProofs());
      if (other.length) throw new Error(`The proof of this commit is another one than in the preview: ${other.join(", ")}. Start a new run.`);
    }
    return approval;
  }
  /** A stack in trouble must not stop a rollback of the websites alone. */
  function checkSettled() {
    if (request.kind === "rollback" && !request.parts.includes("stack")) return;
    if (!SETTLED.includes(live.StackStatus)) throw new Error(`The production stack is ${live.StackStatus}. See "A stack that stopped" in docs/production-releases.md.`);
  }
  /** Prepares a change set and reads it. It never runs one. */
  function changeSet(label, templateKey) {
    const title = `papa-${request.run}-${label}`;
    const { template } = templateFrom(templateKey);
    const known = new Set((live.Parameters ?? []).map(({ ParameterKey }) => ParameterKey));
    const parameters = Object.keys(template.Parameters ?? {}).filter((key) => known.has(key)).map((key) => ({ ParameterKey: key, UsePreviousValue: true }));
    aws("cloudformation", "create-change-set", "--stack-name", policy.stack, "--change-set-name", title, "--change-set-type", "UPDATE",
      "--template-url", `https://${env.PAPA_PROD_RELEASE_BUCKET}.s3.${policy.region}.amazonaws.com/${templateKey}`,
      ...(parameters.length ? ["--parameters", JSON.stringify(parameters)] : []),
      "--capabilities", "CAPABILITY_IAM", "CAPABILITY_NAMED_IAM", "CAPABILITY_AUTO_EXPAND",
      "--role-arn", `arn:aws:iam::${identity.Account}:role/cdk-papaprod-cfn-exec-role-${identity.Account}-${policy.region}`);
    for (let i = 0; i < 120; i += 1) {
      const answer = aws("cloudformation", "describe-change-set", "--stack-name", policy.stack, "--change-set-name", title);
      if (answer.Status === "CREATE_COMPLETE") {
        if (answer.ExecutionStatus !== "AVAILABLE") throw new Error(`The change set cannot run: ${answer.ExecutionStatus}`);
        return { title, rows: summarise(answer.Changes ?? []) };
      }
      if (answer.Status === "FAILED") {
        if (/didn't contain changes|No updates are to be performed/i.test(answer.StatusReason ?? "")) return { title, rows: [] };
        throw new Error(redact(`AWS could not prepare the change set: ${answer.StatusReason}`));
      }
      (given.pause ?? ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)))(5000);
    }
    throw new Error("AWS did not prepare the change set in ten minutes.");
  }
  function templateFrom(key) {
    const text = store.getText(key);
    if (text === null) throw new Error("The template is not in the release storage.");
    return { text, template: JSON.parse(text) };
  }
  /**
   * The code of a saved stack must still be in storage, whole and the same, or CloudFormation would fail halfway through a rollback.
   * "functions" holds what Lambda said about the running code: the checksum of a zip file, or the digest of an image.
   */
  function checkAssets(template, functions) {
    const code = codeOf(template);
    for (const { id, file, image } of code) {
      if (!file && !image) continue;
      const wanted = functions.find((one) => one.id === id)?.codeSha256;
      if (!wanted) throw new Error(`The checksum of the old code of ${id} is not known, so there is no way back.`);
      let found;
      if (file) {
        const copy = path.join(work, "asset.zip");
        aws("s3api", "get-object", "--bucket", `cdk-papaprod-assets-${identity.Account}-${policy.region}`, "--key", file, copy);
        found = Buffer.from(sha256(readFileSync(copy)), "hex").toString("base64");
        rmSync(copy);
      } else found = aws("ecr", "describe-images", "--repository-name", `cdk-papaprod-container-assets-${identity.Account}-${policy.region}`, "--image-ids", `imageTag=${image}`)?.imageDetails?.[0]?.imageDigest?.replace(/^sha256:/, "");
      if (found !== wanted) throw new Error(`The stored code of ${id} is damaged or is not the code that ran, so there is no way back.`);
    }
    const { files, images } = assetsOf(template);
    return { files: files.length, images: images.length };
  }
  function hydrate(wanted) {
    // The website tool names an older copy as the way back only when it can read it.
    const ids = [...new Set([...(wanted ? [wanted] : []), ...store.copies().slice(0, 5)])];
    for (const id of ids) if (!existsSync(path.join(releaseFolder, "prod", id))) store.getCopy(id, path.join(releaseFolder, "prod"));
  }
  async function websites(args, options = {}) {
    const lines = [];
    const back = [];
    const answer = await (given.websiteTool ?? websiteTool)(args, {
      root, now, ...(given.fetch ? { fetch: given.fetch } : {}), ...(given.sleep ? { sleep: given.sleep } : {}),
      // Without GITHUB_ACTIONS the tool names the copies that work: here they are kept.
      env: { ...env, PAPA_ALLOW_PROD: "yes", PAPA_RELEASE_DIR: releaseFolder, GITHUB_ACTIONS: "" },
      ...(given.aws ? { aws: async (call) => { const found = given.aws(...call); return found === null || found === undefined ? "" : JSON.stringify(found); } } : {}),
      ...(given.allowTemporary ? { allowTemporary: true } : {}),
      git, ...options,
      log: (line) => {
        const found = /rollback PapaProdStack --release (\S+) --site (web|marketing|all)( --retired skip)?/.exec(line);
        const text = found ? `${line.split(/ preview this: |: PAPA_RELEASE_DIR/)[0]}: start "Roll back production" with scope ${found[2] === "all" ? "websites" : found[2]}, website copy ${found[1]}${found[3] ? ", retired files skip" : ""}` : line.replace(/^Then add --apply.*$/, "That workflow shows a preview and waits for the approval.");
        if (found) back.push({ copy: found[1], scope: found[2] === "all" ? "websites" : found[2], retired: found[3] ? "skip" : "stop" });
        lines.push(redact(text));
        log(text);
      },
    });
    return { ...answer, lines, back };
  }
  // --- 1. Preview: works out everything and changes nothing in production. ---
  async function preview() {
    checkSettled();
    const { template, value, facts } = baseline();
    const manifest = { format: 2, ...request, createdAt: new Date(now()).toISOString(), baseline: value, warnings: [] };
    const stops = [];
    const key = (file) => `previews/${request.run}/${file}`;
    if (request.kind === "release") {
      manifest.proofs = await readProofs();
      sayCommits(manifest, value);
      if (request.scope === "websites" && manifest.leftOut.stack + manifest.leftOut.database > 0) manifest.warnings.push("The API, the stack and the database stay as they are. Check that the new websites work with the older API.");
      const pending = readdirSync(path.join(root, MIGRATIONS)).filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file) && file > value.database.migration).sort();
      if (pending.length && request.parts.includes("stack") && !request.parts.includes("database")) stops.push("There are new migrations. Use a scope with the database, because the new API can need them.");
      if (request.parts.includes("database")) {
        manifest.database = pending.map((file) => { const sql = readFileSync(path.join(root, MIGRATIONS, file), "utf8"); return { file, sha256: sha256(sql), ...judgeMigration(sql) }; });
        for (const { file, verdict, reason } of manifest.database) if (verdict === "stop") stops.push(`The migration ${file} can lose data: ${reason}`);
      }
      if (request.parts.some((part) => part !== "websites")) stops.push(...readDatabase().faults);
      build(manifest);
      const text = readFileSync(path.join(root, "infra/cdk.out/PapaProdStack.template.json"), "utf8");
      if (request.parts.includes("stack")) {
        checkAssets(template, value.stack.functions);
        // The live test ran one build of PixelFunction. Another one is not tested, whatever the commit says.
        const next = assetsOf(JSON.parse(text));
        if (next.images.some((tag) => !manifest.proofs.liveTest.images.includes(tag))) stops.push("The image of PixelFunction is not the one that the live test used");
        const other = next.files.filter((file) => !manifest.proofs.liveTest.files.includes(file)).length;
        if (other) manifest.warnings.push(`${other} of ${next.files.length} code files have another checksum than on a11-dev. The place of the build can cause this. The commit is the same.`);
        store.putText(key("template.json"), text);
        showStack(key("template.json"), template, manifest, stops);
      }
      const paid = (commit) => /PAID_PLANS_OPEN = (true|false)/.exec(git("show", `${commit}:apps/marketing/src/data/launch.ts`))?.[1];
      if (request.parts.includes("websites")) {
        const [old, next] = [paid(value.websites.marketing.commit), paid(request.commit)];
        if (!old || !next) stops.push("PAID_PLANS_OPEN of the website cannot be read, so nobody can say if paid plans change");
        else if (old !== next) (manifest.launch ??= []).push("PAID_PLANS_OPEN on the website");
      }
      if (request.parts.includes("websites")) {
        await previewWebsites(manifest, ["deploy", policy.stack, "--commit", request.commit]);
      }
      if (manifest.launch?.length && !request.allowLaunchChange) stops.push(`Launch settings would change: ${manifest.launch.join(", ")}. This needs Han's own yes and the choice "allow launch change".`);
    } else {
      await showRollback(template, manifest, stops, key);
    }
    const moved = differences(facts, baseline().facts);
    if (moved.length) throw new Error(`Production changed during the preview: ${moved.join(", ")}. Start a new run.`);
    manifest.facts = facts;
    const text = JSON.stringify(manifest, null, 2);
    if (stops.length) { summary(describeManifest(manifest, stops)); for (const stop of stops) log(`STOP: ${stop}`); throw new Error("This preview has a stop, so it cannot be approved."); }
    const digest = store.putText(key("manifest.json"), text);
    summary(`${describeManifest(manifest, stops)}\n### To approve\n\nWrite exactly this as the comment:\n\n\`\`\`\n${approvalWords(request, digest)}\n\`\`\`\n`);
    log(`Preview ${digest.slice(0, 12)} is ready. Nothing was changed.`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `digest=${digest}\n`);
    return { digest, manifest };
  }
  /** Runs the website tool without a change, and keeps what it found and what it would do. */
  async function previewWebsites(manifest, call) {
    let found = null;
    const { lines } = await websites(call, { afterBackup: (folder) => { found = websiteFacts(folder); } });
    if (!found) throw new Error("The website tool made no list of the live files.");
    Object.assign(manifest, { websites: lines, websiteCall: call, websiteFacts: found });
  }
  function sayCommits(manifest, value) {
    manifest.commits = {};
    manifest.leftOut = { websites: 0, stack: 0, database: 0 };
    const from = { websites: value.websites.marketing.commit, stack: value.stack.commit, database: value.stack.commit };
    for (const part of ["websites", "stack", "database"]) {
      const range = git("log", "--first-parent", "--format=%H%x09%s", `${from[part]}..${request.commit}`).split("\n").filter(Boolean);
      const rows = range.filter((line) => partsOf(git("diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--first-parent", line.split("\t")[0]).split("\n")).includes(part)).map((line) => { const [id, title] = line.split("\t"); return `${id.slice(0, 12)} ${title}`; });
      if (request.parts.includes(part)) manifest.commits[part] = rows; else manifest.leftOut[part] = rows.length;
    }
  }
  /** Builds with no AWS session and no GitHub identity in the environment. */
  function build(manifest) {
    const clean = withoutAccess(env);
    const npm = (...args) => command("npm", args, { env: { ...clean, VITE_PAPA_API_URL: outputs.ApiUrl, VITE_PAPA_COGNITO_DOMAIN: outputs.CognitoDomainUrl, VITE_PAPA_COGNITO_CLIENT_ID: outputs.WebClientId, PUBLIC_PAPA_WEB_URL: outputs.WebPublicUrl, PUBLIC_PAPA_API_URL: outputs.ApiUrl } });
    npm("run", "build");
    npm("run", "synth");
    const file = path.join(work, "bundle.tar");
    // The same files give the same bytes, so the digest names the content and not the time of the build.
    execFileSync("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-cf", file, "-C", root, "infra/cdk.out", "apps/web/dist", "apps/marketing/dist"]);
    manifest.bundle = { key: `previews/${request.run}/bundle.tar`, sha256: store.putFile(`previews/${request.run}/bundle.tar`, file) };
  }
  function showStack(templateKey, old, manifest, stops) {
    const { rows } = changeSet("preview", templateKey);
    const { template } = templateFrom(templateKey);
    const judged = judge(rows);
    manifest.stack = { rows, digest: changesDigest(rows), templateKey, templateSha256: sha256(JSON.stringify(template)), access: judged.access, cost: judged.cost };
    stops.push(...judged.stops);
    manifest.warnings.push(...judged.warnings);
    const launch = launchChanges(launchSettings(old), launchSettings(template));
    if (launch.length) manifest.launch = [...(manifest.launch ?? []), ...launch];
  }
  async function showRollback(template, manifest, stops, key) {
    const before = store.get(request.undo, "before");
    if (!before) throw new Error(`Run ${request.undo} has no saved state to go back to.`);
    if (request.parts.includes("stack")) {
      const saved = store.getText(`releases/${request.undo.padStart(19, "0")}/template.json`);
      if (saved === null || sha256(saved) !== before.templateFileSha256) throw new Error("The saved template is missing or damaged.");
      manifest.oldCode = before.baseline.stack.functions;
      manifest.assets = checkAssets(JSON.parse(saved), manifest.oldCode);
      // The way back from this rollback is the code that runs now.
      checkAssets(template, manifest.baseline.stack.functions);
      // Every migration since that state counts, also one of a release that failed later. The database itself never goes back.
      const newer = store.runs().filter(({ run }) => BigInt(run) >= BigInt(request.undo)).flatMap(({ run }) => store.get(run, "approved")?.manifest.database ?? []);
      manifest.migrationsThatStay = newer.map(({ file, verdict }) => ({ file, verdict }));
      if (newer.some(({ verdict }) => verdict !== "additive") && !request.databaseAccepted) stops.push(`The old API must work with these newer migrations: ${newer.filter(({ verdict }) => verdict !== "additive").map(({ file }) => file).join(", ")}. Check that first, then choose "old API works with new database".`);
      store.putText(key("template.json"), saved);
      showStack(key("template.json"), template, manifest, stops);
      if (manifest.launch) manifest.warnings.push(`Launch settings go back too: ${manifest.launch.join(", ")}`);
      manifest.stackCommit = before.baseline.stack.commit;
    }
    if (request.parts.includes("websites")) {
      const site = ["web", "marketing"].includes(request.scope) ? request.scope : "all";
      const back = store.get(request.undo, "result")?.wayBack?.find(({ scope }) => site === "all" ? scope === "websites" : [site, "websites"].includes(scope));
      const copy = request.copy ?? back?.copy ?? store.get(request.undo, "website-copy")?.id;
      if (!copy) throw new Error(`Run ${request.undo} saved no website copy. Give the website copy yourself.`);
      hydrate(copy);
      manifest.websiteCopy = { id: copy, sha256: store.copyDigest(copy) };
      await previewWebsites(manifest, ["rollback", policy.stack, "--release", copy, "--site", site, ...(request.retired === "stop" ? [] : ["--retired", request.retired])]);
    }
  }

  // --- 2. After the approval: prove that it is for this preview, and save the state to go back to. ---
  async function begin() {
    const digest = env.PAPA_PREVIEW_DIGEST;
    if (!/^[0-9a-f]{64}$/.test(digest ?? "")) throw new Error("The preview has no checksum.");
    const text = store.getText(`previews/${request.run}/manifest.json`);
    if (text === null || sha256(text) !== digest) throw new Error("The stored preview is not the one that was approved.");
    const manifest = JSON.parse(text);
    for (const key of Object.keys(request)) if (JSON.stringify(manifest[key]) !== JSON.stringify(request[key])) throw new Error("The preview is for another request.");
    const approval = await stillAllowed(manifest, digest);
    const lease = await store.take(request.run, async (run) => (await github(`/actions/runs/${run}`)).status !== "completed");
    if (lease.after) log(`Run ${lease.after} ended without its last step. This run goes on after it.`);
    try { await start(manifest, digest, approval, lease.key); } catch (error) { store.free(lease.key, request.run); throw error; }
  }
  async function start(manifest, digest, approval, lease) {
    checkSettled();
    const { template, value, facts } = baseline();
    const changed = differences(only(factsToCompare(), manifest.facts), only(factsToCompare(), facts));
    if (changed.length) throw new Error(`Production changed after the preview: ${changed.join(", ")}. Start a new run.`);
    if (request.kind === "release") {
      const open = store.runs().find(({ run, names }) => run !== request.run && names.includes("approved"));
      const result = open && store.get(open.run, "result");
      const parts = open ? store.get(open.run, "approved").manifest.parts : [];
      if (open && (!result || (!result.ok && result.changed.length)) && !parts.every((part) => request.parts.includes(part))) throw new Error(`Run ${open.run} did not finish. Roll it back, or release at least the same parts.`);
      if (request.parts.some((part) => part !== "websites")) { const { faults } = readDatabase(); if (faults.length) throw new Error(faults.join(" ")); }
      const file = path.join(work, "bundle.tar");
      store.getFile(manifest.bundle.key, file);
      if (sha256(readFileSync(file)) !== manifest.bundle.sha256) throw new Error("The stored build is not the one that was approved.");
      execFileSync("tar", ["-xf", file, "--no-same-owner", "-C", root]);
    }
    // Without the old code there is no way back, so nothing starts.
    const assets = request.parts.includes("stack") ? checkAssets(template, value.stack.functions) : null;
    const target = readTarget(aws, policy);
    // A rollback must also work when production is not healthy.
    const functions = functionFaults(aws, target.functions);
    const alarms = readAlarms(aws, policy);
    if (functions.faults.length && request.kind === "release") throw new Error(`Production is not healthy before the release: ${functions.faults.join("; ")}`);
    if (!alarms.length) throw new Error("The alarms of production cannot be read.");
    const loud = alarms.filter(({ state: now }) => now === "ALARM").map(({ name: alarm }) => alarm);
    if (loud.length && request.kind === "release") throw new Error(`Production has an open alarm: ${loud.join(", ")}`);
    if (request.parts.includes("websites")) {
      if (manifest.websiteCopy && store.copyDigest(manifest.websiteCopy.id) !== manifest.websiteCopy.sha256) throw new Error("The website copy is not the one in the preview.");
      hydrate(manifest.websiteCopy?.id);
      await websites(manifest.websiteCall, { afterBackup: (folder) => sameWebsites(manifest, folder) });
    }
    const saved = JSON.stringify(template);
    const folder = `releases/${request.run.padStart(19, "0")}`;
    store.putText(`${folder}/template.json`, saved);
    store.put(request.run, "before", { baseline: value, templateFileSha256: sha256(saved), assets, alarms, settings: functions.settings });
    store.put(request.run, "approved", { digest, approval, at: new Date(now()).toISOString(), manifest });
    save({ digest, begun: true, lease, manifest, alarms, settings: functions.settings, expected: facts, done: {} });
    log(`Approved: ${approval.words}. The state before is saved and was read back.`);
  }
  /** The live files, their headers and the files to publish must be the ones in the preview. */
  function sameWebsites(manifest, folder) {
    const changed = differences(manifest.websiteFacts, websiteFacts(folder));
    if (changed.length) throw new Error(`The websites or the files to publish are not as in the preview: ${changed.join(", ")}. No website file was changed. Start a new run.`);
  }
  function approved() {
    if (!state.begun || state.digest !== env.PAPA_PREVIEW_DIGEST) throw new Error("This run has no checked approval.");
    return state.manifest;
  }
  const doneWith = (part, value) => save({ done: { ...state.done, [part]: value } });

  // --- 3. Database, before the new API. It is never taken back. ---
  async function database() {
    const manifest = approved();
    await stillAllowed(manifest, state.digest);
    const safe = () => { unchanged(["stack", "database"]); const { faults } = readDatabase(); if (faults.length) throw new Error(`${faults.join(" ")} No migration ran.`); };
    safe();
    const tool = (...args) => {
      const text = String((given.command ?? ((file, list, options) => execFileSync(file, list, { cwd: root, encoding: "utf8", ...options })))("node", ["scripts/prod-db-init.mjs", ...args], { env: { ...env, GH_TOKEN: "", PAPA_PROD_STACK: policy.stack }, stdio: ["ignore", "pipe", "pipe"] }));
      if (!/^Base schema \(rls-init\.sql\): present$/m.test(text)) throw new Error("The production database does not look like Papa.'s database.");
      return [...text.matchAll(/^ {2}- (\S+\.sql)$/gm)].map(([, file]) => file);
    };
    const wanted = manifest.database.map(({ file }) => file);
    for (const { file, sha256: digest } of manifest.database) if (sha256(readFileSync(path.join(root, MIGRATIONS, file), "utf8")) !== digest) throw new Error(`The migration ${file} is not the approved one.`);
    const pending = tool();
    // A stopped run can have applied some already. A migration that nobody approved is a stop.
    const extra = pending.filter((file) => !wanted.includes(file));
    if (extra.length) throw new Error(`The database also misses ${extra.join(", ")}, which the preview did not name. No migration ran.`);
    if (pending.length) {
      // The list can take a minute, because the database wakes up. Nothing may change in that time either.
      safe();
      // From here on the record says "started", so an interrupted run never looks like one that did nothing.
      doneWith("database", { started: true });
      tool("--apply");
      if (tool().length) throw new Error("Some migrations are still missing after the run.");
    }
    doneWith("database", { ok: true, migration: wanted.at(-1) ?? manifest.baseline.database.migration, ran: pending });
    log(`Database: ${pending.length} of ${wanted.length} approved migrations had to run. ${pending.join(", ")}`);
  }

  // --- 4. Stack: exactly the approved changes, or none. ---
  async function updateStack() {
    const manifest = approved();
    await stillAllowed(manifest, state.digest);
    unchanged(["stack", "code", "database", ...(request.kind === "release" ? ["alarms"] : [])]);
    if (request.kind === "release") command("npx", ["cdk", "publish-assets", policy.stack, "--app", "cdk.out", "--exclusively", "--unstable=publish-assets"], { cwd: path.join(root, "infra"), env: { ...env, GH_TOKEN: "" } });
    else checkAssets(templateFrom(manifest.stack.templateKey).template, manifest.oldCode);
    if (sha256(JSON.stringify(templateFrom(manifest.stack.templateKey).template)) !== manifest.stack.templateSha256) throw new Error("The stored template is not the approved one.");
    const { title, rows } = changeSet("release", manifest.stack.templateKey);
    if (changesDigest(rows) !== manifest.stack.digest) throw new Error("AWS would now make other changes than the approved ones. Nothing was changed. Start a new run.");
    if (rows.length) {
      // AWS needs up to ten minutes to prepare the changes, so look again just before they run.
      unchanged(["stack", "code", "database"]);
      doneWith("stack", { started: true });
      aws("cloudformation", "execute-change-set", "--stack-name", policy.stack, "--change-set-name", title);
      let fault = null;
      try { aws("cloudformation", "wait", "stack-update-complete", "--stack-name", policy.stack); } catch (error) { fault = error; }
      const { found } = describe();
      if (fault || found.StackStatus !== "UPDATE_COMPLETE") {
        if (found.StackStatus === "UPDATE_ROLLBACK_COMPLETE") doneWith("stack", { undone: true });
        throw new Error(`The stack update did not finish: ${found.StackStatus}. ${found.StackStatus === "UPDATE_ROLLBACK_COMPLETE" ? "AWS put the old version back by itself." : "See \"A stack that stopped\" in docs/production-releases.md."}`);
      }
    }
    const { sha256: digest } = readTemplate();
    if (digest !== manifest.stack.templateSha256) throw new Error("The live stack is not the approved one.");
    followStack(rows);
    doneWith("stack", { ok: true, commit: manifest.stackCommit ?? request.commit, templateSha256: digest, changes: rows.length });
    log(`Stack: ${rows.length} approved changes are live.`);
  }

  /** The approved changes are now the expected state. Everything that they did not name must still be as before. */
  function followStack(rows) {
    const named = new Set(rows.map(({ id }) => id));
    const quiet = (functions) => functions.filter(({ id }) => !named.has(id));
    if (differences({ functions: quiet(state.expected.code.functions) }, { functions: quiet(readFunctions()) }).length) throw new Error("A function changed that the approved changes did not name.");
    unchanged([...(rows.some(({ type }) => type.startsWith("AWS::RDS::")) ? [] : ["database"]), ...(request.kind === "rollback" || rows.some(({ type }) => type.startsWith("AWS::CloudWatch::")) ? [] : ["alarms"])]);
    follow(["stack", "code", "database", "alarms"]);
  }

  // --- 5. Websites, with the reviewed release tool. The copy of both is stored and read back before the first upload. ---
  async function publish() {
    const manifest = approved();
    await stillAllowed(manifest, state.digest);
    unchanged(["locks", ...(request.kind === "release" ? ["stack", "database"] : [])]);
    const call = manifest.websiteCall;
    let copy = null;
    doneWith("websites", { started: true });
    try {
      const answer = await websites([...call, "--apply"], {
        afterBackup: (folder) => {
          // The tool holds its lock now and has read every live file. Compare before the first upload.
          sameWebsites(manifest, folder);
          copy = store.putCopy(folder);
          store.put(request.run, "website-copy", copy);
          store.getCopy(copy.id, path.join(work, "copy-check"));
          log(`The copy ${copy.id} of the websites is stored and was read back.`);
        },
      });
      if (!answer.applied || !copy) throw new Error("The website tool did not publish.");
      doneWith("websites", { ok: true, changes: answer.lines.some((line) => line.includes("this run changed nothing")) ? 0 : null, copy: copy.id, commit: request.kind === "release" ? request.commit : null });
      save({ wayBack: answer.back });
      follow(["locks"]);
    } catch (error) {
      if (!copy) doneWith("websites", { untouched: true });
      throw error;
    } finally {
      const journal = copy && path.join(releaseFolder, "prod", copy.id, "journal.jsonl");
      if (journal && existsSync(journal)) store.putText(`releases/${request.run.padStart(19, "0")}/website-journal.txt`, readFileSync(journal, "utf8"));
    }
  }

  // --- 6. Checks and the watch after the release. ---
  async function verify() {
    approved();
    const same = () => unchanged(["stack", "code", "locks", ...(request.kind === "release" ? ["database"] : [])]);
    same();
    const target = readTarget(aws, policy);
    const billing = Object.entries(state.settings).find(([key]) => key.endsWith("BILLING_CHECKOUT"))?.[1];
    const checks = publicChecks({ outputs: target.outputs, billing }, get);
    const faults = [
      ...functionFaults(aws, target.functions, state.manifest.launch?.length ? null : state.settings).faults,
      ...(await browserFaults(target.outputs.WebPublicUrl, given.browser ?? (async () => (await import("playwright")).chromium.launch({ channel: "chrome" })))),
    ];
    let first = await publicRound(checks);
    if (first.length) { await (given.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(30_000); first = await publicRound(checks); }
    faults.push(...first);
    const watched = faults.length ? { ok: false, rounds: 0, faults } : await watch({ aws, target, policy, before: state, checks, log, now, ...(given.sleep ? { sleep: given.sleep } : {}) });
    if (watched.ok) same();
    save({ verified: watched });
    if (!watched.ok) throw new Error(`Production is not as it must be: ${watched.faults.join("; ")}. Decide now: roll back, or correct with a new release.`);
    log(`Production is good after ${watched.rounds} rounds.`);
  }

  // --- 7. Always: write down how it ended and how to go back. ---
  function finish() {
    const manifest = approved();
    const steps = JSON.parse(env.PAPA_STEPS ?? "{}");
    const failed = Object.entries(steps).filter(([step, { outcome: end }]) => PHASES[request.kind].includes(step) && !["success", "skipped"].includes(end)).map(([step]) => step);
    const parts = Object.fromEntries(Object.entries(state.done).filter(([, value]) => value.ok));
    const ok = !failed.length && request.parts.every((part) => parts[part]) && state.verified?.ok === true;
    // A part that had nothing to do is not a change: no migration to run, or no AWS change.
    const changed = Object.keys(state.done).filter((part) => { const one = state.done[part]; return !one.untouched && !one.undone && one.ran?.length !== 0 && one.changes !== 0; });
    const result = { ok, lease: state.lease, at: new Date(now()).toISOString(), kind: request.kind, scope: request.scope, commit: request.commit, changed, parts, progress: state.done, failed, verified: state.verified ?? null, wayBack: state.wayBack ?? [] };
    store.put(request.run, "result", result);
    store.free(state.lease, request.run);
    const scope = changed.includes("stack") ? (changed.includes("websites") ? "everything" : "stack") : "websites";
    const lines = [
      `## ${request.kind === "release" ? "Release" : "Rollback"} ${ok ? "finished and verified" : "NOT finished"}`, "",
      `Scope ${request.scope}. Changed: ${changed.join(", ") || "nothing"}.${failed.length ? ` Failed at: ${failed.join(", ")}.` : ""}`,
      ...(changed.some((part) => part !== "database") ? ["", `To go back: start "Roll back production" with release ${request.run} and scope ${scope}.`] : []),
      ...(changed.includes("database") ? ["", `Migrations stay: ${manifest.database.map(({ file }) => file).join(", ") || "none"}. A rollback never changes the database.`] : []),
    ];
    summary(lines.join("\n"));
    lines.filter(Boolean).forEach(log);
    if (!ok) throw new Error("This run did not finish well. Read the lines above.");
  }

  return { preview, begin, database, stack: updateStack, websites: publish, verify, finish }[name]();
}

/** The preview in plain words. It is public, so it names no bucket, address of AWS, account or value. */
export function describeManifest(manifest, stops = []) {
  const { baseline: base } = manifest;
  const list = (rows, none = "none") => (rows?.length ? rows.map((row) => `- ${row}`).join("\n") : `- ${none}`);
  const cell = (text) => String(text ?? "").replaceAll("|", "\\|");
  return [
    `## ${manifest.kind === "release" ? `Release ${manifest.scope} at ${short(manifest.commit)}` : `Roll back ${manifest.scope} to the state before run ${manifest.undo}`}`,
    ...(stops.length ? ["", "**STOP. This cannot be approved.**", "", list(stops)] : []),
    "", "### Live now", "", "| Part | Version | How this is known |", "|---|---|---|",
    ...["marketing", "web"].map((site) => `| Website ${site} | ${short(base.websites[site].commit)} | ${cell(base.websites[site].source)} |`),
    `| API and infrastructure | ${short(base.stack.commit)}, ${base.stack.status} | ${cell(base.stack.source)} |`,
    `| Database | ${base.database.migration}, ${base.database.status}, backups ${base.database.backupDays} days | ${cell(base.database.source)} |`,
    ...(manifest.proofs ? ["", "### Proof of the commit", "", `- CI: run ${manifest.proofs.ci.run}`, `- Deploy a11-dev: run ${manifest.proofs.deploy.run}`, `- Live test with images: run ${manifest.proofs.liveTest.run} at ${short(manifest.proofs.liveTest.commit)}, ended ${manifest.proofs.liveTest.endedAt}. All ${manifest.proofs.liveTest.passed} steps and ${manifest.proofs.liveTest.mails} real mails. GitHub signed the file, checksum ${manifest.proofs.liveTest.evidenceSha256.slice(0, 16)}.`, ...manifest.proofs.liveTest.leftOut.map((one) => `- Known part that this test does not cover: ${cell(one)}`)] : []),
    ...(manifest.commits ? ["", "### Commits in this release", ...Object.entries(manifest.commits).flatMap(([part, rows]) => ["", `**${part}**`, "", list(rows)]), "", `Not in this release: ${Object.entries(manifest.leftOut).filter(([part]) => !manifest.commits[part]).map(([part, count]) => `${count} commits for ${part}`).join(", ") || "nothing"}.`] : []),
    ...(manifest.warnings.length ? ["", "### Warnings", "", list(manifest.warnings)] : []),
    ...(manifest.launch ? ["", "### Launch settings that change", "", list(manifest.launch)] : []),
    ...(manifest.stack ? ["", "### AWS changes", "", ...(manifest.stack.rows.length ? ["| Action | Resource | Type | Replaced | Properties |", "|---|---|---|---|---|", ...manifest.stack.rows.map(({ action, id, type, replacement, properties }) => `| ${action} | ${id} | ${type} | ${replacement ?? "no"} | ${properties.join(", ")} |`)] : ["No change."]),
      "", "**Access changes**", "", list(manifest.stack.access), "", `**Cost.** Fixed fees: US$${manifest.stack.cost.fixedUsdPerMonth} more each month at list price. Use fees are not estimated.${manifest.stack.cost.notEstimated.length ? ` Not estimated: ${manifest.stack.cost.notEstimated.join("; ")}.` : ""}`] : []),
    ...(manifest.database ? ["", "### Database migrations", "", list(manifest.database.map(({ file, verdict, reason }) => `${file}: ${verdict === "additive" ? "old code still works" : "old code is NOT PROVED to work"}, ${reason}`)), "", "A migration is never taken back."] : []),
    ...(manifest.migrationsThatStay ? ["", "### Database", "", "It does not change. Newer migrations that stay:", "", list(manifest.migrationsThatStay.map(({ file, verdict }) => `${file} (${verdict})`))] : []),
    ...(manifest.websites ? ["", "### Website files", "", "```", ...manifest.websites, "```"] : []),
    "",
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  phase(process.argv[2]).catch((error) => {
    console.error(redact(error.message));
    process.exitCode = 1;
  });
}
