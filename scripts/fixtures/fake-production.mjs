/* global Buffer, Response, structuredClone, URLSearchParams */
// A stand-in for the production account and for GitHub, for the offline tests of the release and the rollback.
// SIMULATED: nothing here proves how the real AWS or the real GitHub behaves.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REQUIRED } from "../production/evidence.mjs";
import { clearCache, fakeAws, putObject, serve } from "./fake-aws.mjs";
import { ACCOUNT, needsOf, needsOfProgram } from "./iam.mjs";

export const COMMIT = "c".repeat(64);
export const OLD = "d3bda71".padEnd(64, "0");
export const OLD_SITE = "6a2dfb2".padEnd(64, "0");
export const LIVE_RUN = 13;
export const APPROVER = 4242;
export const STARTER = 167999031;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const refuse = (code) => { throw Object.assign(new Error(code), { aws: `An error occurred (${code})`, stderr: `An error occurred (${code})` }); };

export const template = (version, extra = {}, checkout = "on") => ({
  Parameters: { BootstrapVersion: { Type: "AWS::SSM::Parameter::Value<String>", Default: "/cdk-bootstrap/papaprod/version" } },
  Resources: {
    ApiFunction: { Type: "AWS::Lambda::Function", Properties: { Code: { S3Bucket: "assets", S3Key: `${hash(`api-${version}`)}.zip` }, Environment: { Variables: { BILLING_CHECKOUT: checkout, BILLING_LOCK: "on" } } } },
    PixelFunction: { Type: "AWS::Lambda::Function", Properties: { Code: { ImageUri: { "Fn::Sub": `repo:${hash(`pixel-${version}`)}` } } } },
    UserPool: { Type: "AWS::Cognito::UserPool", Properties: { AdminCreateUserConfig: { AllowAdminCreateUserOnly: false } } },
    Database: { Type: "AWS::RDS::DBCluster", Properties: { Engine: "aurora-postgresql" } },
    ...extra,
  },
});
const site = (version) => ({
  web: {
    "index.html": `<script src="/assets/index-${version}.js"></script>`,
    [`assets/index-${version}.js`]: `"https://api.heypapa.pro";"https://auth.heypapa.pro";"client-1";"${version}"`,
  },
  marketing: {
    "index.html": `<link href="/_astro/site.${version}.css"><a href="/pricing">Papa.</a><a href="https://app.heypapa.pro/sign-in">${version}</a>`,
    "404.html": "<h1>Not here</h1>", "pricing/index.html": '<a href="https://app.heypapa.pro/sign-in?mode=signup">Papa.</a>', "mcp/index.html": "https://api.heypapa.pro/mcp",
    [`_astro/site.${version}.css`]: `/*${version}*/`, "robots.txt": "User-agent: *", "llms.txt": `# Papa. ${version}`,
    "sitemap.xml": "<urlset><url><loc>https://heypapa.pro/</loc></url><url><loc>https://heypapa.pro/pricing</loc></url></urlset>",
  },
});
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", txt: "text/plain", xml: "application/xml" };

const zipBytes = (key) => `the zip file ${key}`;
const imageDigest = (tag) => hash(`image ${tag}`);
/** What Lambda says about its code: base64 of the checksum for a zip file, the digest for an image. */
const codeSha = ({ S3Key: key, ImageUri: image }) => (key ? createHash("sha256").update(zipBytes(key)).digest("base64") : imageDigest(image["Fn::Sub"].split(":")[1]));

/** The signed files of a good live test. "change" can damage them before they are signed. */
export function liveTest(commit, { runner, next, change = () => {} }) {
  const code = Object.values(next.Resources).map(({ Properties }) => Properties.Code).filter(Boolean);
  const images = code.filter(({ ImageUri }) => ImageUri).map(({ ImageUri }) => ImageUri["Fn::Sub"].split(":")[1]);
  const app = { updated: "2026-12-29T09:55:00Z", templateSha256: "a".repeat(64), files: code.map(({ S3Key }) => S3Key).filter(Boolean), images, pixel: { tag: images[0], digest: imageDigest(images[0]), updated: "2026-12-29T09:56:00Z" }, websites: { web: commit, marketing: commit } };
  const report = {
    stack: "PapaDevStack", ranAt: "2026-12-29T10:40:00Z", images: true, passed: REQUIRED.steps.length, failed: 0, skipped: [], mail: { mode: "agentmail", read: REQUIRED.mail.map((what) => ({ what, from: "mail" })) },
    steps: REQUIRED.steps.map((name) => ({ name, ok: true, ...(REQUIRED.leftOutByDesign[name] ? { leftOut: REQUIRED.leftOutByDesign[name] } : {}) })),
  };
  const evidence = {
    format: 1, environment: "live-test", region: "ap-southeast-2", stack: "PapaDevStack", commit, run: String(LIVE_RUN), deploy: { run: 12, attempt: 1 }, runnerSha256: hash(runner), startedAt: "2026-12-29T10:10:00.000Z", endedAt: "2026-12-29T10:50:00.000Z", exitCode: 0,
    app, appAfter: structuredClone(app), rawReportSha256: "b".repeat(64),
  };
  const test = { commit, run: { conclusion: "success", status: "completed", run_attempt: 1 }, artifact: { name: "live-test-evidence", expired: false }, approver: APPROVER, signature: { signer: "live-test-run.yml", commit, run: LIVE_RUN, ref: "refs/heads/main" }, files: {} };
  change({ report, evidence, test });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  evidence.reportSha256 ??= hash(text);
  test.files = { "evidence.json": JSON.stringify(evidence), "report.json": text, ...test.files };
  return test;
}

/** One production world: AWS, GitHub, the public websites and a checkout of the repository. "access" holds the rights of the roles. */
export function production(dir, { access, migrations = { "0050_new_column.sql": "BEGIN;\nALTER TABLE brands ADD COLUMN IF NOT EXISTS note text;\nCOMMIT;\n" }, next = template("two") } = {}) {
  if (!access) throw new Error("Give the access model of the synthesised roles: this world gives no right by itself.");
  const root = path.join(dir, "repo");
  const websiteStack = {
    name: "PapaProdStack",
    outputs: {
      ApiUrl: "https://api.heypapa.pro", CognitoDomainUrl: "https://auth.heypapa.pro", WebClientId: "client-1", WebPublicUrl: "https://app.heypapa.pro", MarketingPublicUrl: "https://heypapa.pro",
      WebBucketName: "papaprodstack-webbucket-test", MarketingBucketName: "papaprodstack-marketingbucket-test", WebDistributionId: "EWEB", MarketingDistributionId: "EMARKETING", ApiOriginUrl: "https://apitest.example.com",
    },
    distributions: { EWEB: "papaprodstack-webbucket-test", EMARKETING: "papaprodstack-marketingbucket-test" },
  };
  const world = {
    dir, root, website: websiteStack, calls: [], logs: [], denied: [], role: null, account: ACCOUNT, region: "ap-southeast-2",
    stack: { template: template("one"), status: "UPDATE_COMPLETE", updated: "2026-12-21T00:00:00Z", protected: false },
    changeSets: {}, records: new Map(), assets: new Set(), applied: ["0049_billing_gate_summary_scope.sql"], alarms: [{ AlarmName: "PapaProdStack-ApiErrorAlarm", StateValue: "OK", ActionsEnabled: true }],
    counts: { api: 0, functions: 0, requests: 40 }, assetBytes: {}, functionCode: {}, runs: {}, tests: {}, runner: "the files of the test", faults: {}, publicFault: null, functionState: "Active", database: {
      Status: "available", BackupRetentionPeriod: 35, LatestRestorableTime: "2026-12-29T10:00:00Z", DeletionProtection: true, StorageEncrypted: true, EngineVersion: "17.11", KmsKeyId: "key-1",
      DBClusterMembers: [{ DBInstanceIdentifier: "writer", IsClusterWriter: true }], VpcSecurityGroups: [{ VpcSecurityGroupId: "sg-1" }], DBSubnetGroup: "subnets", ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 4 },
    },
    next, time: Date.parse("2026-12-29T12:00:00Z"),
    // GitHub.
    approvals: [], approver: { id: APPROVER, type: "User" }, github: {},
    ci: "success", dev: "success", dirty: "", head: COMMIT, changedFiles: ["services/api/src/app.ts", "apps/web/src/App.tsx", "services/api/src/db/migrations/0050_new_column.sql"], paid: { old: "true", now: "true" },
  };
  mkdirSync(dir, { recursive: true });
  world.saveWebsite = () => writeFileSync(path.join(dir, "stack.json"), JSON.stringify(websiteStack));
  world.saveWebsite();
  const file = (name, text) => { mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); writeFileSync(path.join(root, name), text); };
  file("scripts/retired-pages.json", '{"web":[],"marketing":[]}');
  file("services/api/src/db/migrations/0049_billing_gate_summary_scope.sql", "SELECT 1;");
  for (const [name, sql] of Object.entries(migrations)) file(`services/api/src/db/migrations/${name}`, sql);
  world.build = (version = "twotwo22") => {
    for (const [name, files] of Object.entries(site(version))) {
      rmSync(path.join(root, "apps", name, "dist"), { recursive: true, force: true });
      for (const [key, text] of Object.entries(files)) file(`apps/${name}/dist/${key}`, text);
    }
    file("infra/cdk.out/PapaProdStack.template.json", JSON.stringify(world.next, null, 1));
  };
  for (const [name, files] of Object.entries(site("oneone11"))) {
    const bucket = websiteStack.outputs[name === "web" ? "WebBucketName" : "MarketingBucketName"];
    for (const [key, text] of Object.entries(files)) putObject(dir, bucket, key, text, { ContentType: TYPES[key.split(".").at(-1)] });
    clearCache(dir, bucket);
  }
  const publishAssets = (one) => { for (const [, { Properties: { Code: code } = {} }] of Object.entries(one.Resources)) if (code) world.assets.add(code.S3Key ?? code.ImageUri["Fn::Sub"].split(":")[1]); };
  publishAssets(world.stack.template);

  const difference = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((id) => JSON.stringify(before[id]) !== JSON.stringify(after[id])).map((id) => ({
    ResourceChange: { Action: !before[id] ? "Add" : !after[id] ? "Remove" : "Modify", LogicalResourceId: id, ResourceType: (after[id] ?? before[id]).Type, ...(before[id] && after[id] ? { Replacement: "False", Details: [{ Target: { Name: "Code" } }] } : {}) },
  }));
  const FUNCTIONS = ["ApiFunction", "PixelFunction"];

  const check = (needs, what) => {
    const lacks = access.lacks(world.role, needs);
    if (!lacks) return;
    world.denied.push(`${world.role} ${lacks[0]}`);
    throw Object.assign(new Error(`${what}: AccessDenied`), { aws: `An error occurred (AccessDenied) when calling ${what}: ${world.role} may not ${lacks[0]}`, stderr: "AccessDenied" });
  };
  const metricRows = (option) => JSON.parse(option("--metric-data-queries")).map(({ Id, Label }) => {
    const values = { api: world.counts.api, requests: world.counts.requests, f0: world.counts.functions }[Id] ?? (Id.startsWith("n") ? 1 : 0);
    return { Id, Label, StatusCode: "Complete", Timestamps: [option("--start-time")], Values: [values] };
  });
  world.metricRows = metricRows;
  world.aws = (...args) => {
    const [service, action] = args;
    const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const call = `${service} ${action}`;
    world.calls.push({ call, role: world.role, key: option("--key"), bucket: option("--bucket") });
    check(needsOf(args), call);
    if (world.faults[call]) { const fault = world.faults[call]; if (typeof fault === "function") { const answer = fault(option); if (answer !== undefined) return answer; } else refuse(fault); }
    const bucket = option("--bucket");
    if (call === "sts get-caller-identity") return { Account: world.account, Arn: `arn:aws:sts::${world.account}:assumed-role/PapaGithubDeployStack-${world.role}1A2B-XyZ/GitHubActions` };
    if (call === "cloudformation describe-stacks") return { Stacks: [{ StackName: option("--stack-name"), StackId: `arn:aws:cloudformation:ap-southeast-2:${ACCOUNT}:stack/PapaProdStack/1`, StackStatus: world.stack.status, LastUpdatedTime: world.stack.updated, EnableTerminationProtection: world.stack.protected, Parameters: [{ ParameterKey: "BootstrapVersion", ParameterValue: world.stack.parameter ?? "x" }], Outputs: Object.entries(websiteStack.outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
    if (call === "cloudformation get-template") return { TemplateBody: world.stack.template };
    if (call === "cloudformation list-stack-resources") return FUNCTIONS.map((id) => [id, `PapaProdStack-${id}-1`]);
    if (call === "cloudformation create-change-set") {
      const key = new URL(option("--template-url")).pathname.slice(1);
      const wanted = JSON.parse(world.records.get(key));
      world.changeSets[option("--change-set-name")] = { wanted, Changes: difference(world.stack.template.Resources, wanted.Resources) };
      return {};
    }
    if (call === "cloudformation describe-change-set") {
      const set = world.changeSets[option("--change-set-name")];
      return set.Changes.length ? { Status: "CREATE_COMPLETE", ExecutionStatus: "AVAILABLE", Changes: set.Changes } : { Status: "FAILED", StatusReason: "The submitted information didn't contain changes." };
    }
    if (call === "cloudformation execute-change-set") {
      const { wanted } = world.changeSets[option("--change-set-name")];
      for (const { Properties: { Code: code } = {} } of Object.values(wanted.Resources)) if (code && !world.assets.has(code.S3Key ?? code.ImageUri["Fn::Sub"].split(":")[1])) refuse("NoSuchKey");
      if (world.stackFails) { world.stack.status = world.stackFails; return null; }
      world.stack = { ...world.stack, template: wanted, status: "UPDATE_COMPLETE", updated: new Date(world.time += 1000).toISOString() };
      return null;
    }
    if (call === "cloudformation wait") { if (world.stack.status !== "UPDATE_COMPLETE") refuse("Waiter StackUpdateComplete failed"); return null; }
    if (call === "rds describe-db-clusters") return { DBClusters: [world.database] };
    if (call === "lambda get-function-configuration") {
      const id = FUNCTIONS.find((name) => option("--function-name").includes(name));
      const given = world.stack.template.Resources[id].Properties;
      return { State: world.functionState, LastUpdateStatus: "Successful", CodeSha256: world.functionCode[id] ?? codeSha(given.Code), LastModified: world.stack.updated, PackageType: given.Code.ImageUri ? "Image" : "Zip", Environment: world.functionSettings?.[id] ?? given.Environment };
    }
    if (call === "cloudwatch describe-alarms") return { MetricAlarms: world.alarms };
    // Like the real service, which reads whole seconds here.
    if (call === "cloudwatch get-metric-data" && option("--start-time").slice(0, 19) >= option("--end-time").slice(0, 19)) throw new Error("The parameter StartTime must not equal parameter EndTime.");
    if (call === "cloudwatch get-metric-data") return { MetricDataResults: metricRows(option), Messages: [] };
    if (call === "ecr describe-images") { if (!world.assets.has(option("--image-ids").split("=")[1])) refuse("ImageNotFoundException"); return { imageDetails: [{ imageDigest: `sha256:${world.imageDigest ?? imageDigest(option("--image-ids").split("=")[1])}` }] }; }
    if (service === "s3api" && bucket?.startsWith("cdk-papaprod-assets-")) { if (!world.assets.has(option("--key"))) refuse("404"); if (action === "get-object") writeFileSync(args.at(-1), world.assetBytes[option("--key")] ?? zipBytes(option("--key"))); return {}; }
    if (service === "s3api" && bucket === "release-records") {
      const key = option("--key");
      if (action === "list-objects-v2") { const found = [...world.records.keys()].filter((name) => name.startsWith(option("--prefix"))).sort(); return found.length ? found : null; }
      if (action === "get-object") { if (!world.records.has(key)) refuse("NoSuchKey"); writeFileSync(args.at(-1), world.records.get(key)); return {}; }
      if (action === "put-object") {
        if (option("--if-none-match") !== "*") refuse("AccessDenied");
        if (world.records.has(key)) refuse("PreconditionFailed");
        const bytes = readFileSync(option("--body"));
        if (createHash("sha256").update(bytes).digest("base64") !== option("--checksum-sha256")) refuse("BadDigest");
        world.records.set(key, world.damage?.(key, bytes) ?? bytes);
        return {};
      }
      return refuse("AccessDenied");
    }
    try {
      const answer = fakeAws(dir, args.filter(Boolean));
      return answer?.trim() ? JSON.parse(answer) : null;
    } catch (error) { throw Object.assign(error, { aws: error.stderr }); }
  };

  /** The programs that a phase starts: npm, cdk and the migration script. */
  world.command = (name, args) => {
    if (name === "unzip") { const files = JSON.parse(readFileSync(args[1], "utf8")); return Buffer.from(args[0] === "-Z1" ? Object.keys(files).join("\n") : files[args[2]]); }
    if (name === "gh") return verifySignature(args);
    world.calls.push({ call: [name, ...args].join(" "), role: world.role });
    check(needsOfProgram(name, args), name);
    if (name === "npm" && args[1] === "synth") world.build();
    if (args[1] === "publish-assets") publishAssets(world.next);
    if (args[0] === "scripts/prod-db-init.mjs") {
      const all = [...Object.keys(migrations), ...(world.extraMigrations ?? [])];
      const pending = all.filter((one) => !world.applied.includes(one));
      if (args[1] === "--apply") { if (world.migrationFails) throw new Error("migration failed"); world.applied.push(...pending); }
      return `Base schema (rls-init.sql): present\nPending migrations: ${pending.length}\n${pending.map((one) => `  - ${one}\n`).join("")}`;
    }
    return "";
  };

  world.tests[COMMIT] = (change) => liveTest(COMMIT, { runner: world.runner, next: world.next, change });
  const testOf = (sha) => { const one = world.tests[sha]; return typeof one === "function" ? one(world.changeTest) : one; };
  const newestTest = () => Object.keys(world.tests).map(testOf).find(Boolean);
  const zipOf = (test) => Buffer.from(JSON.stringify(test.files));
  /** Like "gh attestation verify": the file must be the signed one, and every option must fit the signature. */
  const verifySignature = (args) => {
    const option = (name) => args[args.indexOf(name) + 1];
    const test = newestTest();
    const { signature } = test;
    const good = signature && args[0] === "attestation" && readFileSync(args[2], "utf8") === (signature.text ?? test.files["evidence.json"]) && option("--repo") === "han669669/papa" && option("--signer-workflow") === `han669669/papa/.github/workflows/${signature.signer}`
      && option("--source-ref") === signature.ref && option("--source-digest") === signature.commit && args.includes("--deny-self-hosted-runners");
    if (!good) throw new Error("no attestation");
    return JSON.stringify([{ verificationResult: { signature: { certificate: { runInvocationURI: `https://github.com/han669669/papa/actions/runs/${signature.run}/attempts/1` } } } }]);
  };
  world.githubRead = async (url) => {
    const [name] = url.split("?");
    if (Object.hasOwn(world.github, name)) { const answer = world.github[name]; if (answer instanceof Error) throw answer; return answer; }
    if (name === "/environments/production") return { can_admins_bypass: false, deployment_branch_policy: { custom_branch_policies: true, protected_branches: false }, protection_rules: [{ type: "branch_policy" }, { type: "required_reviewers", prevent_self_review: true, reviewers: [{ type: "User", reviewer: world.approver }] }] };
    if (name === "/environments/production-preview") return { deployment_branch_policy: { custom_branch_policies: true }, protection_rules: [{ type: "branch_policy" }] };
    if (name.endsWith("/deployment-branch-policies")) return { branch_policies: [{ name: "main", type: "branch" }] };
    const sha = new URLSearchParams(url.split("?")[1]).get("head_sha");
    const run = (id, event, conclusion) => ({ workflow_runs: [{ id, run_number: id, head_sha: sha, head_branch: "main", event, run_attempt: world.attempts?.[id] ?? 1, status: "completed", conclusion }] });
    if (name === "/actions/workflows/ci.yml/runs") return run(11, "push", world.ci);
    if (name === "/actions/workflows/deploy.yml/runs") return run(12, "workflow_run", "success");
    if (name === "/actions/runs/12/jobs") return { jobs: [{ name: "gate", conclusion: "success" }, { name: "deploy", conclusion: world.dev, completed_at: "2026-12-29T10:00:00Z" }] };
    if (name === "/actions/workflows/live-test.yml/runs") { const test = testOf(sha); return { workflow_runs: [...(test ? [{ id: LIVE_RUN, run_number: LIVE_RUN, head_sha: sha, head_branch: "main", event: "workflow_dispatch", ...test.run }] : []), ...(world.newerTests ?? []).map((one) => ({ head_sha: sha, head_branch: "main", event: "workflow_dispatch", run_attempt: 1, ...one }))] }; }
    if (name === `/actions/runs/${LIVE_RUN}/approvals`) return [{ state: "approved", user: { id: newestTest().approver }, environments: [{ name: "live-test" }] }];
    if (name === `/actions/runs/${LIVE_RUN}/artifacts`) { const test = newestTest(); return { artifacts: test.artifact ? [{ id: 77, digest: `sha256:${createHash("sha256").update(zipOf(test)).digest("hex")}`, ...test.artifact }] : [] }; }
    if (name === "/branches/main") return { commit: { sha: world.newest ?? COMMIT } };
    if (/^\/actions\/runs\/\d+$/.test(name)) return { path: `.github/workflows/production-${world.runs[name.split("/").at(-1)]?.kind}.yml@refs/heads/main`, status: world.runs[name.split("/").at(-1)]?.status ?? "in_progress", head_sha: COMMIT, event: "workflow_dispatch", head_branch: "main", run_attempt: 1, actor: { id: STARTER }, triggering_actor: { id: STARTER } };
    if (/^\/actions\/runs\/\d+\/approvals$/.test(name)) return world.approvals;
    throw new Error(`GitHub answered 404 for ${name}`);
  };
  world.githubRead.file = async () => zipOf(newestTest());
  world.git = (...args) => {
    const [name] = args;
    if (name === "rev-parse") return world.head;
    if (name === "status") return world.dirty;
    if (name === "ls-tree") return world.runner;
    if (name === "rev-list") return [COMMIT, OLD].join("\n");
    if (name === "diff" || name === "diff-tree") return world.changedFiles.join("\n");
    if (name === "log") return `${COMMIT}\tPAPA-0: A change (#1)`;
    if (name === "show") return `export const PAID_PLANS_OPEN = ${args[1].startsWith(COMMIT) ? world.paid.now : world.paid.old};`;
    throw new Error(`git ${name}`);
  };
  world.fetch = async (url, options = {}) => {
    const { origin, pathname } = new URL(url);
    const wrong = world.publicFault?.(url);
    if (wrong) return new Response("no", { status: wrong });
    const safe = { "strict-transport-security": "max-age=31536000", "x-content-type-options": "nosniff" };
    if (origin === "https://api.heypapa.pro") {
      if (pathname === "/health") return Response.json({ ok: true, stage: "prod" });
      if (pathname === "/.well-known/oauth-protected-resource") return Response.json({ resource: "https://api.heypapa.pro/mcp" });
      if (pathname === "/v1/orgs") return new Response("", { status: 401 });
      if (pathname === "/v1/stripe/webhook") return new Response("", { status: 400 });
      if (pathname === "/mcp") return options.method === "POST" ? new Response("", { status: 401, headers: { "www-authenticate": 'Bearer resource_metadata="x"' } }) : new Response("", { status: 405 });
    }
    if (origin === "https://auth.heypapa.pro") return new Response("<form>Sign in</form>");
    const answer = serve(dir, websiteStack, url);
    return new Response(answer.bytes, { status: answer.status, headers: { ...safe, ...answer.headers } });
  };
  return world;
}
