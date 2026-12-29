import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const loadTemplate = (name) =>
  JSON.parse(readFileSync(new URL(`../cdk.out/${name}.template.json`, import.meta.url), "utf8"));

const { Resources, Outputs } = loadTemplate("PapaGithubDeployStack");

const entries = (type, resources = Resources) => Object.entries(resources).filter(([, r]) => r.Type === type);
const toArray = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const stringifyResources = (res) => toArray(res).map((item) => JSON.stringify(item));

const findManagedPolicy = (prefix) => {
  const match = entries("AWS::IAM::ManagedPolicy").find(([id]) => id.startsWith(prefix));
  assert.ok(match, `Expected ManagedPolicy starting with ${prefix}`);
  return match;
};

const findRoleAndStatements = (rolePrefix) => {
  const roleEntry = entries("AWS::IAM::Role").find(([id]) => id.startsWith(rolePrefix));
  assert.ok(roleEntry, `Expected Role starting with ${rolePrefix}`);
  const [roleId, roleResource] = roleEntry;
  const inlineStatements = entries("AWS::IAM::Policy")
    .filter(([, r]) => toArray(r.Properties.Roles).some((ref) => ref?.Ref === roleId))
    .flatMap(([, r]) => r.Properties.PolicyDocument.Statement);
  const roleInlineStatements = toArray(roleResource.Properties.Policies).flatMap(
    (p) => p.PolicyDocument.Statement,
  );
  const managedPolicyArns = toArray(roleResource.Properties.ManagedPolicyArns);
  return { roleId, managedPolicyArns, statements: [...inlineStatements, ...roleInlineStatements] };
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

test("Neither CFN execution policy allows wildcard *:*, iam:*, or omits required Deny guardrails", () => {
  const requiredIdentityDenies = [
    "account:*",
    "aws-portal:*",
    "billing:*",
    "budgets:*",
    "ce:*",
    "iam:CreateAccessKey",
    "iam:CreateLoginProfile",
    "iam:CreatePolicy",
    "iam:CreatePolicyVersion",
    "iam:CreateUser",
    "iam:UpdateLoginProfile",
    "organizations:*",
  ];

  for (const [prefix, ownStack, forbiddenStage, forbiddenQualifier, forbiddenStack, forbiddenBucket] of [
    ["DevCfnExecPolicy", "PapaDevStack", "prod", "papaprod", "PapaProdStack", "papaprodstack"],
    ["ProdCfnExecPolicy", "PapaProdStack", "dev", "papadev", "PapaDevStack", "papadevstack"],
  ]) {
    const [, policy] = findManagedPolicy(prefix);
    const statements = policy.Properties.PolicyDocument.Statement;

    for (const stmt of statements) {
      if (stmt.Effect === "Allow") {
        const actions = toArray(stmt.Action);
        assert.ok(!actions.includes("*"), `${prefix} must not Allow action "*"`);
        assert.ok(!actions.includes("*:*"), `${prefix} must not Allow action "*:*"`);
        assert.ok(!actions.includes("iam:*"), `${prefix} must not Allow wildcard "iam:*"`);
        assert.ok(!actions.includes("route53:*"), `${prefix} must not Allow wildcard "route53:*"`);
        assert.ok(!actions.includes("route53:DeleteHostedZone"), `${prefix} must not Allow route53:DeleteHostedZone`);
      }
    }

    const ownRoles = statements.find((s) => s.Sid === "AllowOwnStackRoles");
    assert.equal(ownRoles?.Effect, "Allow");
    assert.ok(stringifyResources(ownRoles.Resource).every((r) => r.includes(`role/${ownStack}-*`)));

    const attachStmt = statements.find((s) => s.Sid === "AllowLambdaManagedPolicyAttach");
    assert.equal(attachStmt?.Effect, "Allow");
    assert.deepEqual(toArray(attachStmt.Action), ["iam:AttachRolePolicy"]);
    assert.ok(stringifyResources(attachStmt.Resource).every((r) => r.includes(`role/${ownStack}-*`)));
    const expectedManagedPolicies =
      ownStack === "PapaDevStack"
        ? ["service-role/AWSLambdaBasicExecutionRole"]
        : ["service-role/AWSLambdaBasicExecutionRole", "service-role/AWSLambdaVPCAccessExecutionRole"];
    const actualPolicyArns = toArray(attachStmt.Condition?.ArnEquals?.["iam:PolicyARN"]).map((v) => JSON.stringify(v));
    assert.equal(
      actualPolicyArns.length,
      expectedManagedPolicies.length,
      `${prefix} must allow exact managed-policy count (${expectedManagedPolicies.length})`,
    );
    for (const suffix of expectedManagedPolicies) {
      assert.ok(
        actualPolicyArns.some((arn) => arn.includes(suffix)),
        `${prefix} must allow attaching ${suffix}`,
      );
    }

    const identityDeny = statements.find((s) => s.Sid === "DenyAccountAndIdentityEscalation");
    assert.equal(identityDeny?.Effect, "Deny", `${prefix} needs DenyAccountAndIdentityEscalation`);
    for (const action of [...requiredIdentityDenies, "route53:DeleteHostedZone"]) {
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

    const tagDeny = statements.find(
      (s) => s.Sid === (forbiddenStage === "prod" ? "DenyProductionTaggedResources" : "DenyDevTaggedResources"),
    );
    assert.equal(tagDeny?.Effect, "Deny", `${prefix} needs tag-based cross-stage Deny`);
    assert.deepEqual(toArray(tagDeny.Action), ["*"]);
    assert.deepEqual(toArray(tagDeny.Resource), ["*"]);
    assert.equal(tagDeny.Condition?.StringEquals?.["aws:ResourceTag/papa:stack"], forbiddenStack);

    const stageDeny = statements.find(
      (s) => s.Sid === (forbiddenStage === "prod" ? "DenyProductionResources" : "DenyDevResources"),
    );
    assert.equal(stageDeny?.Effect, "Deny", `${prefix} needs cross-stage Deny`);
    assert.deepEqual(toArray(stageDeny.Action), ["*"]);
    const stageRes = stringifyResources(stageDeny.Resource).join("\n");
    assert.ok(stageRes.includes(`${forbiddenStack}/*`), `${prefix} must deny ${forbiddenStack}`);
    assert.ok(stageRes.includes(`cdk-${forbiddenQualifier}-*`), `${prefix} must deny cdk-${forbiddenQualifier}-*`);
    assert.ok(stageRes.includes(`function:${forbiddenStack}-*`), `${prefix} must deny ${forbiddenStack} Lambdas`);
    assert.ok(stageRes.includes(`${forbiddenBucket}-*`), `${prefix} must deny ${forbiddenBucket}-* S3 buckets`);
    assert.ok(stageRes.includes(`parameter/papa/${forbiddenStage}/*`), `${prefix} must deny SSM /papa/${forbiddenStage}/*`);
    assert.ok(stageRes.includes(`secret:/papa/${forbiddenStage}/*`), `${prefix} must deny Secrets /papa/${forbiddenStage}/*`);
    assert.ok(stageRes.includes(`cluster:papa-${forbiddenStage}-*`), `${prefix} must deny RDS cluster papa-${forbiddenStage}-*`);
    assert.ok(stageRes.includes(`alias/papa-${forbiddenStage}-*`), `${prefix} must deny KMS alias papa-${forbiddenStage}-*`);
  }
});

test("Stage stacks emit explicit identifiers, aliases, and papa:stack tags matching the cross-stage Deny guardrails", () => {
  const prod = loadTemplate("PapaProdStack");
  const prodClusters = entries("AWS::RDS::DBCluster", prod.Resources);
  assert.equal(prodClusters.length, 1);
  assert.equal(prodClusters[0][1].Properties.DBClusterIdentifier, "papa-prod-db");

  const prodDbSecrets = entries("AWS::SecretsManager::Secret", prod.Resources).filter(([, r]) =>
    String(r.Properties?.Name ?? "").startsWith("/papa/prod/"),
  );
  assert.ok(prodDbSecrets.length >= 1, "PapaProdStack DB secret must use /papa/prod/* name");

  for (const [stackName, stage] of [
    ["PapaDevStack", "dev"],
    ["PapaProdStack", "prod"],
  ]) {
    const tpl = loadTemplate(stackName);
    const aliases = entries("AWS::KMS::Alias", tpl.Resources).map(([, r]) => r.Properties.AliasName);
    assert.ok(aliases.includes(`alias/papa-${stage}-data`), `${stackName} must define alias/papa-${stage}-data`);

    const appLambdas = entries("AWS::Lambda::Function", tpl.Resources).filter(
      ([id]) => !id.startsWith("Custom") && !id.startsWith("AWS"),
    );
    assert.ok(appLambdas.length >= 6);
    for (const [id, fn] of appLambdas) {
      const tags = toArray(fn.Properties.Tags);
      assert.ok(
        tags.some((t) => t.Key === "papa:stack" && t.Value === stackName),
        `${stackName} Lambda ${id} must carry papa:stack=${stackName} tag`,
      );
    }
    for (const type of ["AWS::KMS::Key", "AWS::SecretsManager::Secret", "AWS::RDS::DBCluster"]) {
      for (const [id, resource] of entries(type, tpl.Resources)) {
        const tags = toArray(resource.Properties.Tags);
        assert.ok(
          tags.some((t) => t.Key === "papa:stack" && t.Value === stackName),
          `${stackName} ${type} ${id} must carry papa:stack=${stackName} tag`,
        );
      }
    }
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

test("DevDeployRole and ProdDeployRole can assume only the CDK CLI bootstrap roles that they need and never cfn-exec-role", () => {
  const grantsAssumeRole = (action) => {
    const a = String(action).toLowerCase();
    return a === "*" || a === "*:*" || a === "sts:*" || a.startsWith("sts:assume");
  };

  const publishing = ["file-publishing-role", "image-publishing-role", "lookup-role"];
  for (const [rolePrefix, qualifier, suffixes] of [
    ["DevDeployRole", "papadev", ["deploy-role", ...publishing]],
    ["ProdDeployRole", "papaprod", publishing],
  ]) {
    const { managedPolicyArns, statements } = findRoleAndStatements(rolePrefix);
    assert.equal(managedPolicyArns.length, 0, `${rolePrefix} must not attach ManagedPolicyArns`);

    const assumeStmts = statements.filter(
      (s) => s.Effect === "Allow" && toArray(s.Action).some((a) => grantsAssumeRole(a)),
    );
    assert.equal(assumeStmts.length, 1, `${rolePrefix} should have exactly one STS assume statement`);
    assert.deepEqual(toArray(assumeStmts[0].Action), ["sts:AssumeRole"]);

    const resources = stringifyResources(assumeStmts[0].Resource);
    assert.equal(resources.length, suffixes.length, `${rolePrefix} should allow exactly ${suffixes.length} bootstrap roles`);
    for (const suffix of suffixes) {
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
