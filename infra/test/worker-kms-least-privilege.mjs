import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

function roleStatements(Resources, fnPrefix) {
  const fnEntry = Object.entries(Resources).find(
    ([id, r]) => r.Type === "AWS::Lambda::Function" && id.startsWith(fnPrefix),
  );
  assert.ok(fnEntry, `missing Lambda ${fnPrefix}`);
  const [fnId, fn] = fnEntry;
  const roleId = fn.Properties.Role["Fn::GetAtt"][0];
  const policies = Object.entries(Resources).filter(
    ([, r]) => r.Type === "AWS::IAM::Policy" && r.Properties.Roles?.some((ref) => ref.Ref === roleId),
  );
  const statements = policies.flatMap(([, r]) => r.Properties.PolicyDocument.Statement);
  return { fnId, roleId, policyIds: policies.map(([id]) => id), statements };
}

for (const stage of ["Dev", "Prod"]) {
  const stackName = `Papa${stage}Stack`;

  test(`${stage} PixelFunction KMS grant on DataKey is scoped to S3 MediaBucket only`, () => {
    const template = new URL(`../cdk.out/${stackName}.template.json`, import.meta.url);
    const { Resources } = JSON.parse(readFileSync(template, "utf8"));

    const [dataKeyId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::KMS::Key" && id.startsWith("DataKey"),
    );
    const [mediaBucketId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::S3::Bucket" && id.startsWith("MediaBucket"),
    );

    const { statements } = roleStatements(Resources, "PixelFunction");
    const kmsStatements = statements.filter(
      (s) => s.Effect === "Allow" && asArray(s.Action).some((action) => action.startsWith("kms:")),
    );
    assert.equal(kmsStatements.length, 1, `${stage}: PixelFunction must have exactly one KMS statement`);
    const [kms] = kmsStatements;
    assert.deepEqual(asArray(kms.Action).sort(), ["kms:Decrypt", "kms:GenerateDataKey*"]);
    assert.deepEqual(asArray(kms.Resource), [{ "Fn::GetAtt": [dataKeyId, "Arn"] }]);
    assert.deepEqual(kms.Condition, {
      StringEquals: { "kms:ViaService": "s3.ap-southeast-2.amazonaws.com" },
      ArnLike: {
        "kms:EncryptionContext:aws:s3:arn": [
          { "Fn::GetAtt": [mediaBucketId, "Arn"] },
          { "Fn::Join": ["", [{ "Fn::GetAtt": [mediaBucketId, "Arn"] }, "/obj/*"]] },
        ],
      },
    });
  });

  test(`${stage} SearchIndexerFunction KMS grant on DataKey is scoped to SQS SearchIndexQueue only`, () => {
    const template = new URL(`../cdk.out/${stackName}.template.json`, import.meta.url);
    const { Resources } = JSON.parse(readFileSync(template, "utf8"));

    const [dataKeyId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::KMS::Key" && id.startsWith("DataKey"),
    );
    const [searchQueueId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::SQS::Queue" && id.startsWith("SearchIndexQueue"),
    );

    const { fnId, policyIds, statements } = roleStatements(Resources, "SearchIndexerFunction");

    const kmsStatements = statements.filter(
      (s) => s.Effect === "Allow" && asArray(s.Action).some((action) => action.startsWith("kms:")),
    );
    assert.equal(kmsStatements.length, 1, `${stage}: SearchIndexerFunction must have exactly one KMS statement`);
    const [kms] = kmsStatements;
    assert.deepEqual(asArray(kms.Action), ["kms:Decrypt"]);
    assert.deepEqual(asArray(kms.Resource), [{ "Fn::GetAtt": [dataKeyId, "Arn"] }]);
    assert.deepEqual(kms.Condition, {
      StringEquals: {
        "kms:ViaService": "sqs.ap-southeast-2.amazonaws.com",
        "kms:EncryptionContext:aws:sqs:arn": { "Fn::GetAtt": [searchQueueId, "Arn"] },
      },
    });

    const sqsStatements = statements.filter(
      (s) => s.Effect === "Allow" && asArray(s.Action).some((action) => action.startsWith("sqs:")),
    );
    assert.equal(sqsStatements.length, 1, `${stage}: SearchIndexerFunction must have exactly one SQS statement`);
    assert.deepEqual(asArray(sqsStatements[0].Action).sort(), [
      "sqs:ChangeMessageVisibility",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
      "sqs:GetQueueUrl",
      "sqs:ReceiveMessage",
    ]);
    assert.deepEqual(asArray(sqsStatements[0].Resource), [{ "Fn::GetAtt": [searchQueueId, "Arn"] }]);

    const mapping = Object.values(Resources).find(
      (r) =>
        r.Type === "AWS::Lambda::EventSourceMapping" &&
        r.Properties.FunctionName?.Ref === fnId &&
        r.Properties.EventSourceArn?.["Fn::GetAtt"]?.[0] === searchQueueId,
    );
    assert.ok(mapping, `${stage}: missing SearchIndexQueue EventSourceMapping`);
    assert.equal(mapping.Properties.BatchSize, 5);
    assert.ok(
      policyIds.some((pid) => asArray(mapping.DependsOn).includes(pid)),
      `${stage}: EventSourceMapping must depend on SearchIndexerFunction role policy`,
    );
  });
}
