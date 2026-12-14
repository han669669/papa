import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const file = new URL("../cdk.out/PapaGithubDeployStack.template.json", import.meta.url);
const { Resources, Outputs } = JSON.parse(readFileSync(file, "utf8"));

const entries = (type) => Object.entries(Resources).filter(([, r]) => r.Type === type);
const toArray = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const stringifyResources = (res) => toArray(res).map((item) => JSON.stringify(item));

const findManagedPolicy = (prefix) => {
  const match = entries("AWS::IAM::ManagedPolicy").find(([id]) => id.startsWith(prefix));
  assert.ok(match, `Expected ManagedPolicy starting with ${prefix}`);
  return match;
};

const findRolePolicies = (rolePrefix) => {
  const roleEntry = entries("AWS::IAM::Role").find(([id]) => id.startsWith(rolePrefix));
  assert.ok(roleEntry, `Expected Role starting with ${rolePrefix}`);
  const [roleId] = roleEntry;
  return entries("AWS::IAM::Policy")
    .filter(([, r]) => toArray(r.Properties.Roles).some((ref) => ref?.Ref === roleId))
    .flatMap(([, r]) => r.Properties.PolicyDocument.Statement);
};

test("DevCfnExecPolicy and ProdCfnExecPolicy are exported and stay within AWS 6144-char managed policy limit", () => {
  const [devId, devPolicy] = findManagedPolicy("DevCfnExecPolicy");
  const [prodId, prodPolicy] = findManagedPolicy("ProdCfnExecPolicy");

  assert.deepEqual(Outputs.DevCfnExecPolicyArn?.Value, { Ref: devId });
  assert.deepEqual(Outputs.ProdCfnExecPolicyArn?.Value, { Ref: prodId });

  for (const [label, policy] of [
    ["DevCfnExecPolicy", devPolicy],
    ["ProdCfnExecPolicy", prodPolicy],
  ]) {
    const serialized = JSON.stringify(policy.Properties.PolicyDocument);
    assert.ok(
      serialized.length <= 6144,
      `${label} serialized PolicyDocument is ${serialized.length} chars (limit 6144)`,
    );
    assert.ok(!serialized.includes("AdministratorAccess"), `${label} must not reference AdministratorAccess`);
  }
});

test("Neither CFN execution policy allows wildcard *:* or omits required Deny guardrails", () => {
  const requiredIdentityDenies = [
    "account:*",
    "aws-portal:*",
    "billing:*",
    "budgets:*",
    "ce:*",
    "iam:CreateAccessKey",
    "iam:CreateLoginProfile",
    "iam:CreateUser",
    "iam:UpdateLoginProfile",
    "organizations:*",
  ];

  for (const [prefix, forbiddenStage, forbiddenQualifier, forbiddenStack, forbiddenBucket] of [
    ["DevCfnExecPolicy", "prod", "papaprod", "PapaProdStack", "papaprodstack"],
    ["ProdCfnExecPolicy", "dev", "papadev", "PapaDevStack", "papadevstack"],
  ]) {
    const [, policy] = findManagedPolicy(prefix);
    const statements = policy.Properties.PolicyDocument.Statement;

    for (const stmt of statements) {
      if (stmt.Effect === "Allow") {
        const actions = toArray(stmt.Action);
        assert.ok(!actions.includes("*"), `${prefix} must not Allow action "*"`);
        assert.ok(!actions.includes("*:*"), `${prefix} must not Allow action "*:*"`);
      }
    }

    const identityDeny = statements.find((s) => s.Sid === "DenyAccountAndIdentityEscalation");
    assert.equal(identityDeny?.Effect, "Deny", `${prefix} needs DenyAccountAndIdentityEscalation`);
    for (const action of requiredIdentityDenies) {
      assert.ok(toArray(identityDeny.Action).includes(action), `${prefix} must deny ${action}`);
    }

    const deployInfraDeny = statements.find((s) => s.Sid === "DenyDeployInfraModification");
    assert.equal(deployInfraDeny?.Effect, "Deny", `${prefix} needs DenyDeployInfraModification`);
    const infraRes = stringifyResources(deployInfraDeny.Resource).join("\n");
    assert.ok(infraRes.includes("*PapaGithubDeployStack*"), `${prefix} must protect PapaGithubDeployStack IAM`);
    assert.ok(infraRes.includes("AccountFullAccessRole"), `${prefix} must protect AccountFullAccessRole`);
    assert.ok(
      infraRes.includes("oidc-provider/token.actions.githubusercontent.com"),
      `${prefix} must protect GitHub OIDC provider`,
    );
    assert.ok(infraRes.includes("PapaGithubDeployStack/*"), `${prefix} must protect PapaGithubDeployStack stack`);

    const stageDeny = statements.find(
      (s) => s.Sid === (forbiddenStage === "prod" ? "DenyProductionResources" : "DenyDevResources"),
    );
    assert.equal(stageDeny?.Effect, "Deny", `${prefix} needs cross-stage Deny`);
    assert.deepEqual(toArray(stageDeny.Action), ["*"]);
    const stageRes = stringifyResources(stageDeny.Resource).join("\n");
    assert.ok(stageRes.includes(`${forbiddenStack}/*`), `${prefix} must deny ${forbiddenStack}`);
    assert.ok(stageRes.includes(`cdk-${forbiddenQualifier}-*`), `${prefix} must deny cdk-${forbiddenQualifier}-*`);
    assert.ok(stageRes.includes(`${forbiddenBucket}-*`), `${prefix} must deny ${forbiddenBucket}-* S3 buckets`);
    assert.ok(stageRes.includes(`parameter/papa/${forbiddenStage}/*`), `${prefix} must deny SSM /papa/${forbiddenStage}/*`);
    assert.ok(stageRes.includes(`secret:/papa/${forbiddenStage}/*`), `${prefix} must deny Secrets /papa/${forbiddenStage}/*`);
    assert.ok(stageRes.includes(`cluster:papa-${forbiddenStage}-*`), `${prefix} must deny RDS cluster papa-${forbiddenStage}-*`);
  }
});

test("DevCfnExecPolicy omits prod-only services (aoss, ec2) while ProdCfnExecPolicy includes them", () => {
  const [, devPolicy] = findManagedPolicy("DevCfnExecPolicy");
  const [, prodPolicy] = findManagedPolicy("ProdCfnExecPolicy");
  const devAllow = devPolicy.Properties.PolicyDocument.Statement.find((s) => s.Sid === "AllowDevStackServices");
  const prodAllow = prodPolicy.Properties.PolicyDocument.Statement.find((s) => s.Sid === "AllowProdStackServices");

  assert.ok(!toArray(devAllow.Action).includes("aoss:*"));
  assert.ok(!toArray(devAllow.Action).includes("ec2:*"));
  assert.ok(toArray(prodAllow.Action).includes("aoss:*"));
  assert.ok(toArray(prodAllow.Action).includes("ec2:*"));
});

test("DevDeployRole and ProdDeployRole can assume only the 4 CDK CLI bootstrap roles and never cfn-exec-role", () => {
  for (const [rolePrefix, qualifier] of [
    ["DevDeployRole", "papadev"],
    ["ProdDeployRole", "papaprod"],
  ]) {
    const statements = findRolePolicies(rolePrefix);
    const assumeStmts = statements.filter((s) => toArray(s.Action).includes("sts:AssumeRole"));
    assert.equal(assumeStmts.length, 1, `${rolePrefix} should have one sts:AssumeRole statement`);

    const resources = stringifyResources(assumeStmts[0].Resource);
    assert.equal(resources.length, 4, `${rolePrefix} should allow exactly 4 bootstrap roles`);
    for (const suffix of ["deploy-role", "file-publishing-role", "image-publishing-role", "lookup-role"]) {
      assert.ok(
        resources.some((r) => r.includes(`role/cdk-${qualifier}-${suffix}-*`)),
        `${rolePrefix} must allow cdk-${qualifier}-${suffix}-*`,
      );
    }
    const joined = resources.join("\n");
    assert.ok(!joined.includes("cfn-exec-role"), `${rolePrefix} must never assume cfn-exec-role`);
    assert.ok(!joined.includes(`cdk-${qualifier}-*"`), `${rolePrefix} must not use broad cdk-${qualifier}-* wildcard`);
  }
});
