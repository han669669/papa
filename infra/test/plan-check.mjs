import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

for (const stage of ["Dev", "Prod"]) {
  test(`${stage} hourly plan check has time for Aurora to wake and for Stripe rechecks`, () => {
    const template = new URL(`../cdk.out/Papa${stage}Stack.template.json`, import.meta.url);
    const { Resources, Outputs } = JSON.parse(readFileSync(template, "utf8"));
    const target = Object.values(Resources)
      .filter((resource) => resource.Type === "AWS::Events::Rule")
      .flatMap((rule) => rule.Properties.Targets ?? [])
      .find((entry) => entry.Input === '{"planCheck":true}');
    assert.ok(target, "missing plan check schedule");
    const [functionId] = target.Arn["Fn::GetAtt"];
    assert.equal(functionId, Outputs.PlanCheckFunctionName.Value.Ref);
    const scheduled = Resources[functionId].Properties;
    const api = Resources[Outputs.ApiFunctionName.Value.Ref].Properties;
    assert.equal(api.Timeout, 30);
    assert.equal(scheduled.Timeout, 90);
    assert.deepEqual(scheduled.LoggingConfig.LogGroup, api.LoggingConfig.LogGroup);
    for (const name of ["PAPA_STAGE", "DB_CLUSTER_ARN", "DB_SECRET_ARN", "DB_NAME", "BYOK_KMS_KEY_ARN", "STRIPE_SECRET_KEY_NAME"]) {
      assert.ok(scheduled.Environment.Variables[name], name);
      assert.deepEqual(scheduled.Environment.Variables[name], api.Environment.Variables[name]);
    }
    assert.equal(scheduled.Environment.Variables.STRIPE_WEBHOOK_SECRET_NAME, undefined);
  });

  test(
    stage === "Prod"
      ? "Prod stale disputes reach the existing hourly plan alarm and SNS topic"
      : "Dev records the stale dispute metric filter and omits plan alarms",
    () => {
    const template = new URL(`../cdk.out/Papa${stage}Stack.template.json`, import.meta.url);
    const { Resources } = JSON.parse(readFileSync(template, "utf8"));
    const resources = Object.values(Resources);
    const filters = resources.filter((r) => r.Type === "AWS::Logs::MetricFilter" && r.Properties.FilterPattern.includes("plan_check_stale_dispute"));
    assert.equal(filters.length, 1);
    const filter = filters[0].Properties;
    assert.equal(filter.FilterPattern, '?"plan_check_corrected" ?"plan_check_missing" ?"plan_check_stale_dispute"');
    const [metric] = filter.MetricTransformations;
    assert.equal(metric.MetricName, "PlanCheckChanged");
    const alarms = resources.filter((r) => r.Type === "AWS::CloudWatch::Alarm" && r.Properties.MetricName === metric.MetricName);
    if (stage === "Prod") {
      assert.equal(alarms.length, 1);
      const alarm = alarms[0].Properties;
      assert.equal(alarm.Namespace, metric.MetricNamespace);
      assert.equal(alarm.Period, 3600);
      assert.equal(alarm.Threshold, 1);
      assert.equal(alarm.EvaluationPeriods, 1);
      assert.equal(Resources[alarm.AlarmActions[0].Ref].Type, "AWS::SNS::Topic");
    } else {
      assert.equal(alarms.length, 0);
    }
  });
}
