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

    // Confirm TLS enforcement and CloudWatch publish policy targeting this exact topic.
    const topicPolicy = Object.values(Resources).find(
      (r) => r.Type === "AWS::SNS::TopicPolicy" && r.Properties.Topics?.some((t) => t.Ref === topicId),
    );
    assert.ok(topicPolicy, `${stage}: missing AlarmTopic policy`);
    const topicStatements = topicPolicy.Properties.PolicyDocument.Statement;
    assert.ok(
      topicStatements.some(
        (s) =>
          s.Effect === "Deny" &&
          String(s.Condition?.Bool?.["aws:SecureTransport"]) === "false" &&
          s.Resource?.Ref === topicId,
      ),
      `${stage}: AlarmTopic must enforce TLS on its own ARN`,
    );
    assert.ok(
      topicStatements.some(
        (s) =>
          s.Effect === "Allow" &&
          asArray(s.Action).includes("sns:Publish") &&
          asArray(s.Principal?.Service).includes("cloudwatch.amazonaws.com") &&
          s.Resource?.Ref === topicId &&
          s.Condition?.StringEquals?.["aws:SourceAccount"]?.Ref === "AWS::AccountId",
      ),
      `${stage}: AlarmTopic must allow CloudWatch publish scoped to topicId and SourceAccount`,
    );

    // Confirm DataKey allows only CloudWatch and SNS as service principals for this account.
    const keyStatements = dataKey.Properties.KeyPolicy.Statement;
    const serviceStatements = keyStatements.filter((s) => s.Principal?.Service !== undefined);
    assert.equal(serviceStatements.length, 1, `${stage}: expected exactly one DataKey service policy statement`);
    const [serviceStatement] = serviceStatements;
    assert.equal(serviceStatement.Effect, "Allow");
    assert.deepEqual(asArray(serviceStatement.Principal.Service).sort(), [
      "cloudwatch.amazonaws.com",
      "sns.amazonaws.com",
    ]);
    assert.deepEqual(asArray(serviceStatement.Action).sort(), ["kms:Decrypt", "kms:GenerateDataKey*"]);
    assert.deepEqual(serviceStatement.Condition, {
      StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
    });

    // Confirm every CloudWatch alarm routes its AlarmActions to AlarmTopic.
    const alarms = Object.entries(Resources).filter(([, r]) => r.Type === "AWS::CloudWatch::Alarm");
    assert.ok(alarms.length > 0, `${stage}: expected CloudWatch alarms`);
    for (const [alarmId, alarm] of alarms) {
      const actions = asArray(alarm.Properties.AlarmActions);
      assert.ok(
        actions.length > 0 && actions.every((action) => action?.Ref === topicId),
        `${stage}: alarm ${alarmId} AlarmActions must reference AlarmTopic`,
      );
    }
  });

  test(`${stage} Lambdas with AlarmTopic as dead-letter topic have SNS-scoped KMS permissions on DataKey`, () => {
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

      const snsPublish = statements.find(
        (s) =>
          s.Effect === "Allow" &&
          asArray(s.Action).includes("sns:Publish") &&
          asArray(s.Resource).some((res) => res?.Ref === topicId),
      );
      assert.ok(snsPublish, `${stage}: ${fnId} role missing sns:Publish on AlarmTopic`);

      const kmsStatements = statements.filter(
        (s) =>
          s.Effect === "Allow" &&
          asArray(s.Resource).some(
            (res) => res?.["Fn::GetAtt"]?.[0] === dataKeyId && res?.["Fn::GetAtt"]?.[1] === "Arn",
          ),
      );
      assert.equal(kmsStatements.length, 1, `${stage}: ${fnId} should have exactly one DataKey KMS statement`);
      const [kmsAllow] = kmsStatements;
      assert.deepEqual(asArray(kmsAllow.Action).sort(), ["kms:Decrypt", "kms:GenerateDataKey*"]);
      assert.deepEqual(kmsAllow.Condition, {
        StringEquals: {
          "kms:ViaService": "sns.ap-southeast-2.amazonaws.com",
          "kms:EncryptionContext:aws:sns:topicArn": { Ref: topicId },
        },
      });
    }
  });
}
