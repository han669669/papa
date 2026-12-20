import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

for (const stage of ["Dev", "Prod"]) {
  test(`${stage} AlarmTopic uses DataKey KMS encryption with scoped CloudWatch and SNS key policy`, () => {
    const template = new URL(`../cdk.out/Papa${stage}Stack.template.json`, import.meta.url);
    const { Resources } = JSON.parse(readFileSync(template, "utf8"));

    const keyEntry = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::KMS::Key" && id.startsWith("DataKey"),
    );
    assert.ok(keyEntry, `${stage}: missing DataKey`);
    const [dataKeyId, dataKey] = keyEntry;

    const topicEntry = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::SNS::Topic" && id.startsWith("AlarmTopic"),
    );
    assert.ok(topicEntry, `${stage}: missing AlarmTopic`);
    const [topicId, topic] = topicEntry;

    assert.deepEqual(topic.Properties.KmsMasterKeyId, { "Fn::GetAtt": [dataKeyId, "Arn"] });

    // Confirm TLS enforcement and CloudWatch publish policy remain intact.
    const topicPolicy = Object.values(Resources).find(
      (r) => r.Type === "AWS::SNS::TopicPolicy" && r.Properties.Topics?.some((t) => t.Ref === topicId),
    );
    assert.ok(topicPolicy, `${stage}: missing AlarmTopic policy`);
    const topicStatements = topicPolicy.Properties.PolicyDocument.Statement;
    assert.ok(
      topicStatements.some(
        (s) =>
          s.Effect === "Deny" &&
          String(s.Condition?.Bool?.["aws:SecureTransport"]) === "false",
      ),
      `${stage}: AlarmTopic must enforce TLS`,
    );
    assert.ok(
      topicStatements.some(
        (s) =>
          s.Effect === "Allow" &&
          asArray(s.Action).includes("sns:Publish") &&
          asArray(s.Principal?.Service).includes("cloudwatch.amazonaws.com") &&
          s.Condition?.StringEquals?.["aws:SourceAccount"]?.Ref === "AWS::AccountId",
      ),
      `${stage}: AlarmTopic must allow CloudWatch publish scoped to SourceAccount`,
    );

    // Confirm DataKey allows CloudWatch and SNS to decrypt and generate data keys for this account.
    const keyStatements = dataKey.Properties.KeyPolicy.Statement;
    const serviceStatement = keyStatements.find(
      (s) =>
        s.Effect === "Allow" &&
        asArray(s.Principal?.Service).includes("cloudwatch.amazonaws.com") &&
        asArray(s.Principal?.Service).includes("sns.amazonaws.com"),
    );
    assert.ok(serviceStatement, `${stage}: DataKey missing CloudWatch/SNS service policy`);
    assert.deepEqual(asArray(serviceStatement.Action).sort(), ["kms:Decrypt", "kms:GenerateDataKey*"]);
    assert.deepEqual(serviceStatement.Condition, {
      StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
    });
  });

  test(`${stage} Lambdas with AlarmTopic as dead-letter topic have KMS publish permissions on DataKey`, () => {
    const template = new URL(`../cdk.out/Papa${stage}Stack.template.json`, import.meta.url);
    const { Resources } = JSON.parse(readFileSync(template, "utf8"));

    const [dataKeyId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::KMS::Key" && id.startsWith("DataKey"),
    );
    const [topicId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::SNS::Topic" && id.startsWith("AlarmTopic"),
    );

    const dlqLambdas = Object.entries(Resources).filter(
      ([, r]) => r.Type === "AWS::Lambda::Function" && r.Properties.DeadLetterConfig?.TargetArn?.Ref === topicId,
    );
    const dlqIds = dlqLambdas.map(([id]) => id);
    assert.ok(
      dlqIds.some((id) => id.startsWith("ActivityRetentionFunction")),
      `${stage}: expected ActivityRetentionFunction to use AlarmTopic DLQ`,
    );
    assert.ok(
      dlqIds.some((id) => id.startsWith("PlanCheckFunction")),
      `${stage}: expected PlanCheckFunction to use AlarmTopic DLQ`,
    );

    for (const [fnId, fn] of dlqLambdas) {
      const roleId = fn.Properties.Role["Fn::GetAtt"][0];
      const statements = Object.values(Resources)
        .filter((r) => r.Type === "AWS::IAM::Policy" && r.Properties.Roles?.some((ref) => ref.Ref === roleId))
        .flatMap((r) => r.Properties.PolicyDocument.Statement);
      const kmsAllow = statements.find(
        (s) =>
          s.Effect === "Allow" &&
          asArray(s.Action).includes("kms:Decrypt") &&
          asArray(s.Action).includes("kms:GenerateDataKey*") &&
          asArray(s.Resource).some((res) => res?.["Fn::GetAtt"]?.[0] === dataKeyId && res?.["Fn::GetAtt"]?.[1] === "Arn"),
      );
      assert.ok(kmsAllow, `${stage}: ${fnId} role missing kms:Decrypt + kms:GenerateDataKey* on DataKey`);
    }
  });
}
