import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assetsOf } from "../../scripts/production/changes.mjs";

// The production roles and the release storage, read from the synthesised template. Nothing here is applied to AWS.
const { Resources } = JSON.parse(readFileSync(new URL("../cdk.out/PapaGithubDeployStack.template.json", import.meta.url), "utf8"));
const list = (value) => (Array.isArray(value) ? value : [value]);
const find = (type, prefix) => {
  const found = Object.entries(Resources).filter(([id, { Type }]) => Type === type && id.startsWith(prefix));
  assert.equal(found.length, 1, `${prefix} must exist once`);
  return found[0];
};
const ROLES = ["ProdDeployRole", "ProdPreviewRole", "ProdMigrateRole"];
const statements = (name) => {
  const [id] = find("AWS::IAM::Role", name);
  return Object.values(Resources).filter(({ Type, Properties }) => Type === "AWS::IAM::Policy" && Properties.Roles.some(({ Ref }) => Ref === id)).flatMap(({ Properties }) => Properties.PolicyDocument.Statement);
};
const actions = (name) => statements(name).flatMap(({ Action }) => list(Action));

test("each production role trusts only its environment, main and the files that run production", () => {
  for (const [name, environment, runs] of [["ProdDeployRole", "production", ["release", "rollback"]], ["ProdPreviewRole", "production-preview", ["release", "rollback"]], ["ProdMigrateRole", "production", ["release"]]]) {
    const trust = find("AWS::IAM::Role", name)[1].Properties.AssumeRolePolicyDocument.Statement;
    assert.equal(trust.length, 1);
    assert.equal(trust[0].Action, "sts:AssumeRoleWithWebIdentity");
    assert.deepEqual(Object.keys(trust[0].Condition), ["StringEquals"], "no pattern in the trust");
    const issuer = "token.actions.githubusercontent.com";
    const { [`${issuer}:sub`]: subject, [`${issuer}:job_workflow_ref`]: files, ...rest } = trust[0].Condition.StringEquals;
    assert.match(subject, new RegExp(`^repo:.+:environment:${environment}$`));
    // GitHub gives this claim for a job in a reusable workflow, so the files must be the called ones.
    assert.deepEqual(files, runs.map((kind) => `han669669/papa/.github/workflows/production-${kind}-run.yml@refs/heads/main`));
    assert.deepEqual(Object.keys(rest).sort(), [`${issuer}:aud`, `${issuer}:ref`, `${issuer}:repository_id`, `${issuer}:repository_owner_id`]);
    assert.equal(rest[`${issuer}:ref`], "refs/heads/main");
    assert.doesNotMatch(JSON.stringify(trust), /\*/);
  }
});

test("no production role can delete, restore a database, or change access", () => {
  for (const name of ROLES) for (const action of actions(name)) {
    assert.doesNotMatch(action, /\*|Delete|Restore|Tagging|Lifecycle|Versioning|^iam:(?!PassRole)|^kms:|^cognito|^dynamodb:|^lambda:(?!GetFunctionConfiguration)|UpdateStack|CreateStack/i, `${name}: ${action}`);
  }
});

test("only the deploy role can run a change set, and only one that a production run made", () => {
  for (const name of ["ProdPreviewRole", "ProdMigrateRole"]) assert.ok(!actions(name).includes("cloudformation:ExecuteChangeSet"), name);
  for (const statement of ROLES.flatMap(statements).filter(({ Action }) => list(Action).some((action) => /ChangeSet$/.test(action) && !action.includes("Describe")))) {
    assert.deepEqual(statement.Condition, { StringLike: { "cloudformation:ChangeSetName": "papa-*" } });
    assert.match(JSON.stringify(statement.Resource), /stack\/PapaProdStack\/\*/);
  }
  // The CDK deploy role would be a way round the change set.
  assert.doesNotMatch(JSON.stringify(statements("ProdDeployRole").filter(({ Action }) => Action === "sts:AssumeRole")), /-deploy-role-/);
});

test("the preview role writes previews only", () => {
  const writes = statements("ProdPreviewRole").filter(({ Action }) => list(Action).some((action) => /Put|Create|Execute|Invalidation|AssumeRole|secrets|rds-data/i.test(action)));
  assert.deepEqual(writes.flatMap(({ Action }) => list(Action)).sort(), ["cloudformation:CreateChangeSet", "s3:PutObject"]);
  assert.match(JSON.stringify(writes.find(({ Action }) => Action === "s3:PutObject").Resource), /\/previews\/\*/);
});

test("the database and its secrets are for the migration role alone", () => {
  for (const name of ["ProdDeployRole", "ProdPreviewRole"]) assert.ok(!actions(name).some((action) => /^(?:secretsmanager|rds-data):/.test(action)), name);
  assert.deepEqual([...new Set(actions("ProdMigrateRole").map((action) => action.split(":")[0]))].sort(), ["cloudformation", "rds", "rds-data", "secretsmanager"]);
  assert.deepEqual(actions("ProdMigrateRole").filter((action) => action.startsWith("rds:")), ["rds:DescribeDBClusters"]);
  assert.match(JSON.stringify(statements("ProdMigrateRole")), /cluster:papa-prod-db/);
});

test("every production right names Papa.'s production, except reads that IAM cannot narrow", () => {
  for (const name of ROLES) for (const { Action, Resource, Condition } of statements(name)) {
    const text = JSON.stringify(Resource);
    assert.doesNotMatch(text, /papadev|PapaDevStack|papa-dev/, `${name}: ${Action}`);
    if (Resource === "*") assert.deepEqual(list(Action).sort(), ["cloudwatch:DescribeAlarms", "cloudwatch:GetMetricData"]);
    if (/distribution\/\*/.test(text)) assert.deepEqual(Condition, { StringEquals: { "aws:ResourceTag/papa:stack": "PapaProdStack" } });
  }
});

test("release records are private, kept and written once", () => {
  const [id, bucket] = find("AWS::S3::Bucket", "ProdReleases");
  assert.equal(bucket.DeletionPolicy, "Retain");
  assert.equal(bucket.Properties.VersioningConfiguration.Status, "Enabled");
  assert.deepEqual(Object.values(bucket.Properties.PublicAccessBlockConfiguration), [true, true, true, true]);
  assert.equal(bucket.Properties.LifecycleConfiguration, undefined);
  const policy = Object.values(Resources).find(({ Type, Properties }) => Type === "AWS::S3::BucketPolicy" && Properties.Bucket.Ref === id).Properties.PolicyDocument.Statement;
  assert.ok(policy.every(({ Effect }) => Effect === "Deny"));
  const bySid = Object.fromEntries(policy.filter(({ Sid }) => Sid).map((statement) => [statement.Sid, statement]));
  assert.deepEqual(bySid.WriteOnce.Condition, { Null: { "s3:if-none-match": "true" }, Bool: { "s3:ObjectCreationOperation": "true" } });
  assert.match(JSON.stringify(bySid.NoOtherDeployRole), /DevDeployRole/);
  assert.equal(bySid.NoDeletionByAWorkflow.Condition.ArnLike["aws:PrincipalArn"].length, 3);
});

test("the release finds the code of every function in the real template, the container image too", () => {
  const template = JSON.parse(readFileSync(new URL("../cdk.out/PapaProdStack.template.json", import.meta.url), "utf8"));
  const images = Object.values(template.Resources).filter(({ Type, Properties }) => Type === "AWS::Lambda::Function" && Properties.PackageType === "Image");
  assert.equal(images.length, 1);
  assert.equal(assetsOf(template).images.length, 1);
  assert.ok(assetsOf(template).files.length > 0);
});

test("the preview role and the deploy role can read the old code, and neither can change it", () => {
  for (const name of ["ProdPreviewRole", "ProdDeployRole"]) {
    const reads = statements(name).filter(({ Resource }) => /cdk-papaprod-(?:container-)?assets-/.test(JSON.stringify(Resource)));
    assert.deepEqual(reads.flatMap(({ Action }) => list(Action)).sort(), ["ecr:DescribeImages", "s3:GetObject", "s3:ListBucket"], name);
  }
});

test("the live test role trusts only the live test file, and has no right on production", () => {
  const issuer = "token.actions.githubusercontent.com";
  const [trust, ...more] = find("AWS::IAM::Role", "DevLiveTestRole")[1].Properties.AssumeRolePolicyDocument.Statement;
  assert.equal(more.length, 0);
  assert.deepEqual(Object.keys(trust.Condition), ["StringEquals"]);
  assert.match(trust.Condition.StringEquals[`${issuer}:sub`], /:environment:live-test$/);
  assert.deepEqual(trust.Condition.StringEquals[`${issuer}:job_workflow_ref`], ["han669669/papa/.github/workflows/live-test-run.yml@refs/heads/main"]);
  for (const { Action, Resource, Condition } of statements("DevLiveTestRole")) {
    const text = JSON.stringify(Resource);
    assert.doesNotMatch(text, /papaprod|PapaProdStack|papa-prod|LIVE/, String(Action));
    for (const action of list(Action)) assert.doesNotMatch(action, /\*|^iam:|^sts:|PutObject|DeleteObject|ChangeSet/);
    if (Resource === "*") assert.deepEqual(list(Action), ["events:ListRuleNamesByTarget"]);
    if (/userpool\/\*/.test(text)) assert.deepEqual(Condition, { StringEquals: { "aws:ResourceTag/papa:stack": "PapaDevStack" } });
  }
});
