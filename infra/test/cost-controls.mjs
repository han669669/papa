import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

function loadTemplate(stackName) {
  return JSON.parse(readFileSync(new URL(`../cdk.out/${stackName}.template.json`, import.meta.url), "utf8"));
}

const EXPECTED_SCHEDULES = [
  { input: '{"planCheck":true}', expression: "cron(0 * * * ? *)" },
  { input: '{"planMail":true}', expression: "cron(2 * * * ? *)" },
  { input: '{"prune":true}', expression: "cron(2 18 * * ? *)" },
  { input: '{"removeClosedOrgs":true}', expression: "cron(2 18 * * ? *)" },
  { input: '{"trialMail":true}', expression: "cron(2 18 * * ? *)" },
  { input: '{"readOnlyKeep":true}', expression: "cron(2 18 * * ? *)" },
  { input: '{"removeUnconfirmed":true}', expression: "cron(2 18 * * ? *)" },
];

test("PapaProdStack keeps all 7 aligned schedules enabled, WAF active, 21 alarms active, and public sign-up open", () => {
  const { Resources } = loadTemplate("PapaProdStack");
  const rules = Object.entries(Resources).filter(([, r]) => r.Type === "AWS::Events::Rule");
  assert.equal(rules.length, EXPECTED_SCHEDULES.length, "expected exactly 7 EventBridge rules on prod (no SearchOutboxReconcile)");

  for (const { input, expression } of EXPECTED_SCHEDULES) {
    const match = rules.filter(([, r]) => (r.Properties.Targets ?? []).some((t) => t.Input === input));
    assert.equal(match.length, 1, `prod: expected exactly one rule for ${input}`);
    assert.equal(match[0][1].Properties.State, "ENABLED", `prod: ${input} must be ENABLED`);
    assert.equal(match[0][1].Properties.ScheduleExpression, expression, `prod: ${input} schedule mismatch`);
  }

  assert.equal(Object.values(Resources).filter((r) => r.Type === "AWS::WAFv2::WebACL").length, 1);
  assert.equal(Object.values(Resources).filter((r) => r.Type === "AWS::WAFv2::WebACLAssociation").length, 1);
  assert.equal(Object.values(Resources).filter((r) => r.Type === "AWS::CloudWatch::Alarm").length, 21);

  const userPools = Object.values(Resources).filter((r) => r.Type === "AWS::Cognito::UserPool");
  assert.equal(userPools.length, 1);
  assert.equal(userPools[0].Properties.AdminCreateUserConfig?.AllowAdminCreateUserOnly, false);
});

test("PapaDevStack disables all 7 aligned schedules, omits WAF and alarms, and closes self-signup", () => {
  const { Resources } = loadTemplate("PapaDevStack");
  const rules = Object.entries(Resources).filter(([, r]) => r.Type === "AWS::Events::Rule");
  assert.equal(rules.length, EXPECTED_SCHEDULES.length, "expected exactly 7 EventBridge rules on dev (no SearchOutboxReconcile)");

  for (const { input, expression } of EXPECTED_SCHEDULES) {
    const match = rules.filter(([, r]) => (r.Properties.Targets ?? []).some((t) => t.Input === input));
    assert.equal(match.length, 1, `dev: expected exactly one rule for ${input}`);
    assert.equal(match[0][1].Properties.State, "DISABLED", `dev: ${input} must be DISABLED`);
    assert.equal(match[0][1].Properties.ScheduleExpression, expression, `dev: ${input} schedule mismatch`);
  }

  assert.equal(Object.values(Resources).filter((r) => r.Type === "AWS::WAFv2::WebACL").length, 0);
  assert.equal(Object.values(Resources).filter((r) => r.Type === "AWS::WAFv2::WebACLAssociation").length, 0);
  assert.equal(Object.values(Resources).filter((r) => r.Type === "AWS::CloudWatch::Alarm").length, 0);

  const userPools = Object.values(Resources).filter((r) => r.Type === "AWS::Cognito::UserPool");
  assert.equal(userPools.length, 1);
  assert.equal(userPools[0].Properties.AdminCreateUserConfig?.AllowAdminCreateUserOnly, true);
});

test("enableOpenSearch=true synthesises SearchOutboxReconcileSchedule ENABLED on prod and DISABLED on dev", () => {
  const infraDir = fileURLToPath(new URL("..", import.meta.url));
  const outDir = mkdtempSync(join(tmpdir(), "papa-cdk-os-"));
  try {
    execFileSync(
      "npx",
      [
        "cdk",
        "synth",
        "--quiet",
        "--output",
        outDir,
        "--bundling-stacks",
        "none",
        "-c",
        "enableOpenSearch=true",
        "PapaDevStack",
        "PapaProdStack",
      ],
      { cwd: infraDir, stdio: "pipe" },
    );

    for (const [stackName, expectedState] of [
      ["PapaProdStack", "ENABLED"],
      ["PapaDevStack", "DISABLED"],
    ]) {
      const { Resources } = JSON.parse(readFileSync(join(outDir, `${stackName}.template.json`), "utf8"));
      const reconcileRules = Object.entries(Resources).filter(
        ([id, r]) => r.Type === "AWS::Events::Rule" && id.startsWith("SearchOutboxReconcileSchedule"),
      );
      assert.equal(reconcileRules.length, 1, `${stackName}: expected SearchOutboxReconcileSchedule when enableOpenSearch=true`);
      assert.equal(reconcileRules[0][1].Properties.State, expectedState, `${stackName}: unexpected SearchOutboxReconcileSchedule state`);
      assert.equal(reconcileRules[0][1].Properties.ScheduleExpression, "cron(0 * * * ? *)");
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("PapaDevStack and PapaProdStack grant ApiFunction and PlanCheckFunction exact single-writer SSM billing-gate access", () => {
  const paramArn = (stage, leaf) => ({
    "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":ssm:ap-southeast-2:", { Ref: "AWS::AccountId" }, `:parameter/papa/${stage}/billing-gate/${leaf}`]],
  });
  const toList = (v) => (Array.isArray(v) ? v : [v]);

  for (const [stackName, stage] of [
    ["PapaDevStack", "dev"],
    ["PapaProdStack", "prod"],
  ]) {
    const { Resources } = loadTemplate(stackName);
    const expectedPrefix = `/papa/${stage}/billing-gate`;
    const expectations = [
      {
        prefix: "ApiFunction",
        getArns: [paramArn(stage, "mail-dirty"), paramArn(stage, "mail-state")],
        putArns: [paramArn(stage, "plan-dirty"), paramArn(stage, "mail-dirty"), paramArn(stage, "mail-state")],
      },
      {
        prefix: "PlanCheckFunction",
        getArns: [paramArn(stage, "plan-dirty"), paramArn(stage, "plan-state")],
        putArns: [paramArn(stage, "plan-state"), paramArn(stage, "mail-dirty")],
      },
    ];
    for (const { prefix, getArns, putArns } of expectations) {
      const fnEntry = Object.entries(Resources).find(
        ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith(prefix) && !id.includes("ServiceRole"),
      );
      assert.ok(fnEntry, `${stackName}: missing ${prefix}`);
      const [fnId, fnRes] = fnEntry;
      assert.equal(fnRes.Properties.Environment?.Variables?.BILLING_GATE_PREFIX, expectedPrefix, `${stackName}: ${prefix} BILLING_GATE_PREFIX mismatch`);

      const roleRef = fnRes.Properties.Role["Fn::GetAtt"][0];
      const statements = Object.values(Resources)
        .filter((r) => r.Type === "AWS::IAM::Policy" && (r.Properties.Roles ?? []).some((role) => role.Ref === roleRef))
        .flatMap((p) => p.Properties.PolicyDocument?.Statement ?? []);

      const gatePutStatements = statements.filter((s) => toList(s.Action).includes("ssm:PutParameter"));
      assert.equal(gatePutStatements.length, 1, `${stackName}: ${fnId} must have exactly one ssm:PutParameter statement`);
      assert.deepEqual(toList(gatePutStatements[0].Action), ["ssm:PutParameter"]);
      assert.deepEqual(toList(gatePutStatements[0].Resource), putArns, `${stackName}: ${fnId} PutParameter ARNs mismatch`);

      const gateGetStatements = statements.filter(
        (s) => toList(s.Action).includes("ssm:GetParameter") && JSON.stringify(s.Resource).includes(`/papa/${stage}/billing-gate/`),
      );
      assert.equal(gateGetStatements.length, 1, `${stackName}: ${fnId} must have exactly one billing-gate ssm:GetParameter statement`);
      assert.deepEqual(toList(gateGetStatements[0].Action), ["ssm:GetParameter"]);
      assert.deepEqual(toList(gateGetStatements[0].Resource), getArns, `${stackName}: ${fnId} GetParameter ARNs mismatch`);

      // No broader SSM wildcard (e.g. parameter/papa/<stage>/* or billing-gate/*) on any SSM statement.
      for (const s of statements.filter((st) => toList(st.Action).some((a) => String(a).startsWith("ssm:")))) {
        for (const resource of toList(s.Resource)) {
          const flat = JSON.stringify(resource);
          assert.ok(!flat.includes("*"), `${stackName}: ${fnId} has a wildcard SSM resource ${flat}`);
        }
      }
    }

    // plan-dirty and mail-dirty are CDK-created so their server-assigned Version is always >= 1.
    const params = Object.values(Resources)
      .filter((r) => r.Type === "AWS::SSM::Parameter")
      .map((r) => r.Properties);
    for (const leaf of ["plan-dirty", "mail-dirty"]) {
      const param = params.find((p) => p.Name === `${expectedPrefix}/${leaf}`);
      assert.ok(param, `${stackName}: missing StringParameter ${expectedPrefix}/${leaf}`);
      assert.equal(param.Type, "String");
      assert.equal(param.Value, "init");
      assert.equal(param.Tier ?? "Standard", "Standard");
    }
    for (const leaf of ["plan-state", "mail-state"]) {
      assert.ok(!params.some((p) => p.Name === `${expectedPrefix}/${leaf}`), `${stackName}: ${leaf} must stay Lambda-owned, not CDK-managed`);
    }

    // PlanCheckFunction has exact self-invoke lambda:InvokeFunction for durable mail-dirty fallback.
    const [planCheckLogicalId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith("PlanCheckFunction"),
    ) ?? [];
    assert.ok(planCheckLogicalId, `${stackName}: missing PlanCheckFunction`);
    const fallbackPolicies = Object.entries(Resources).filter(
      ([id, r]) => r.Type === "AWS::IAM::Policy" && id.startsWith("PlanCheckBillingGateFallback"),
    );
    assert.equal(fallbackPolicies.length, 1, `${stackName}: expected PlanCheckBillingGateFallback policy`);
    const fallbackStatements = fallbackPolicies[0][1].Properties.PolicyDocument.Statement;
    assert.equal(fallbackStatements.length, 1);
    assert.deepEqual(toList(fallbackStatements[0].Action), ["lambda:InvokeFunction"]);
    assert.deepEqual(fallbackStatements[0].Resource, { "Fn::GetAtt": [planCheckLogicalId, "Arn"] });
  }
});
