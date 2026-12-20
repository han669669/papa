import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

for (const stage of ["Dev", "Prod"]) {
  const stackName = `Papa${stage}Stack`;

  test(`${stage} AlarmTopic uses DataKey KMS encryption with split scoped CloudWatch and SNS key policies`, () => {
    const template = new URL(`../cdk.out/${stackName}.template.json`, import.meta.url);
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

    // Confirm DataKey has exactly two split service statements: cloudwatch.amazonaws.com and sns.amazonaws.com.
    const keyStatements = dataKey.Properties.KeyPolicy.Statement;
    const serviceStatements = keyStatements.filter((s) => s.Principal?.Service !== undefined);
    assert.equal(serviceStatements.length, 2, `${stage}: expected exactly two DataKey service policy statements`);

    const cwStatement = serviceStatements.find(
      (s) => asArray(s.Principal.Service).length === 1 && asArray(s.Principal.Service)[0] === "cloudwatch.amazonaws.com",
    );
    assert.ok(cwStatement, `${stage}: missing dedicated cloudwatch.amazonaws.com DataKey statement`);
    assert.equal(cwStatement.Effect, "Allow");
    assert.deepEqual(asArray(cwStatement.Action).sort(), ["kms:Decrypt", "kms:GenerateDataKey*"]);
    assert.deepEqual(cwStatement.Condition, {
      StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
      ArnLike: {
        "aws:SourceArn": {
          "Fn::Join": [
            "",
            [
              "arn:",
              { Ref: "AWS::Partition" },
              ":cloudwatch:ap-southeast-2:",
              { Ref: "AWS::AccountId" },
              `:alarm:${stackName}-*`,
            ],
          ],
        },
      },
    });

    const snsStatement = serviceStatements.find(
      (s) => asArray(s.Principal.Service).length === 1 && asArray(s.Principal.Service)[0] === "sns.amazonaws.com",
    );
    assert.ok(snsStatement, `${stage}: missing dedicated sns.amazonaws.com DataKey statement`);
    assert.equal(snsStatement.Effect, "Allow");
    assert.deepEqual(asArray(snsStatement.Action).sort(), ["kms:Decrypt", "kms:GenerateDataKey*"]);
    assert.deepEqual(snsStatement.Condition, {
      StringEquals: { "aws:SourceAccount": { Ref: "AWS::AccountId" } },
      ArnLike: {
        "aws:SourceArn": {
          "Fn::Join": [
            "",
            [
              "arn:",
              { Ref: "AWS::Partition" },
              ":sns:ap-southeast-2:",
              { Ref: "AWS::AccountId" },
              `:${stackName}-AlarmTopic*`,
            ],
          ],
        },
      },
    });

    // CloudWatch alarms are prod-only (dev omits them to save fixed alarm fees); every prod alarm uses
    // default stack-prefixed naming and routes AlarmActions to AlarmTopic.
    const alarms = Object.entries(Resources).filter(([, r]) => r.Type === "AWS::CloudWatch::Alarm");
    if (stage === "Prod") {
      assert.equal(alarms.length, 21, `${stage}: expected 21 CloudWatch alarms`);
    } else {
      assert.equal(alarms.length, 0, `${stage}: expected no CloudWatch alarms on dev`);
    }
    for (const [alarmId, alarm] of alarms) {
      assert.equal(
        alarm.Properties.AlarmName,
        undefined,
        `${stage}: alarm ${alarmId} has custom AlarmName that may not match ${stackName}-* SourceArn condition`,
      );
      const actions = asArray(alarm.Properties.AlarmActions);
      assert.ok(
        actions.length > 0 && actions.every((action) => action?.Ref === topicId),
        `${stage}: alarm ${alarmId} AlarmActions must reference AlarmTopic`,
      );
    }
  });

  test(`${stage} Lambdas with AlarmTopic as dead-letter topic have exact SNS and SNS-scoped KMS permissions`, () => {
    const template = new URL(`../cdk.out/${stackName}.template.json`, import.meta.url);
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

      const snsStatements = statements.filter(
        (s) => s.Effect === "Allow" && asArray(s.Action).some((action) => action.startsWith("sns:")),
      );
      assert.equal(snsStatements.length, 1, `${stage}: ${fnId} should have exactly one SNS statement`);
      const [snsPublish] = snsStatements;
      assert.deepEqual(asArray(snsPublish.Action), ["sns:Publish"]);
      assert.deepEqual(asArray(snsPublish.Resource), [{ Ref: topicId }]);

      const kmsStatements = statements.filter(
        (s) => s.Effect === "Allow" && asArray(s.Action).some((action) => action.startsWith("kms:")),
      );
      assert.equal(kmsStatements.length, 1, `${stage}: ${fnId} should have exactly one KMS statement`);
      const [kmsAllow] = kmsStatements;
      assert.deepEqual(asArray(kmsAllow.Action).sort(), ["kms:Decrypt", "kms:GenerateDataKey*"]);
      assert.deepEqual(asArray(kmsAllow.Resource), [{ "Fn::GetAtt": [dataKeyId, "Arn"] }]);
      assert.deepEqual(kmsAllow.Condition, {
        StringEquals: {
          "kms:ViaService": "sns.ap-southeast-2.amazonaws.com",
          "kms:EncryptionContext:aws:sns:topicArn": { Ref: topicId },
        },
      });
    }
  });
}
