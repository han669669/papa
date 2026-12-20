import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function loadTemplate(stackName) {
  return JSON.parse(readFileSync(new URL(`../cdk.out/${stackName}.template.json`, import.meta.url), "utf8"));
}

const EXPECTED_SCHEDULES = [
  { input: '{"planCheck":true}', expression: "cron(0 * * * ? *)" },
  { input: '{"planMail":true}', expression: "cron(1 * * * ? *)" },
  { input: '{"prune":true}', expression: "cron(1 18 * * ? *)" },
  { input: '{"removeClosedOrgs":true}', expression: "cron(1 18 * * ? *)" },
  { input: '{"trialMail":true}', expression: "cron(1 18 * * ? *)" },
  { input: '{"readOnlyKeep":true}', expression: "cron(1 18 * * ? *)" },
  { input: '{"removeUnconfirmed":true}', expression: "cron(1 18 * * ? *)" },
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
