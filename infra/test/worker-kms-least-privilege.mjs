import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const asArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

// Original SqsEventSource logical IDs — changing these causes CloudFormation HTTP 409 duplicate mapping errors.
const EXPECTED_SEARCH_MAPPING_IDS = {
  Dev: "SearchIndexerFunctionSqsEventSourcePapaDevStackSearchIndexQueueA974FB3B4444C20A",
  Prod: "SearchIndexerFunctionSqsEventSourcePapaProdStackSearchIndexQueueBB02940ED089830F",
};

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

  test(`${stage} PixelFunction S3 and KMS grants are scoped to MediaBucket only`, () => {
    const template = new URL(`../cdk.out/${stackName}.template.json`, import.meta.url);
    const { Resources } = JSON.parse(readFileSync(template, "utf8"));

    const [dataKeyId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::KMS::Key" && id.startsWith("DataKey"),
    );
    const [mediaBucketId] = Object.entries(Resources).find(
      ([id, r]) => r.Type === "AWS::S3::Bucket" && id.startsWith("MediaBucket"),
    );
    const mediaBucketObjArn = { "Fn::Join": ["", [{ "Fn::GetAtt": [mediaBucketId, "Arn"] }, "/obj/*"]] };

    const { statements } = roleStatements(Resources, "PixelFunction");

    const s3Statements = statements.filter(
      (s) => s.Effect === "Allow" && asArray(s.Action).some((action) => action.startsWith("s3:")),
    );
    assert.equal(s3Statements.length, 1, `${stage}: PixelFunction must have exactly one S3 statement`);
    assert.deepEqual(asArray(s3Statements[0].Action).sort(), ["s3:GetObject", "s3:PutObject"]);
    assert.deepEqual(asArray(s3Statements[0].Resource), [mediaBucketObjArn]);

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
          mediaBucketObjArn,
        ],
      },
    });
  });

  test(`${stage} SearchIndexerFunction KMS grant is scoped to SQS SearchIndexQueue and keeps its mapping logical ID`, () => {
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

    const mappings = Object.entries(Resources).filter(
      ([, r]) =>
        r.Type === "AWS::Lambda::EventSourceMapping" &&
        r.Properties.FunctionName?.Ref === fnId &&
        r.Properties.EventSourceArn?.["Fn::GetAtt"]?.[0] === searchQueueId,
    );
    assert.equal(mappings.length, 1, `${stage}: expected exactly one SearchIndexQueue EventSourceMapping`);
    const [[mappingId, mapping]] = mappings;
    assert.equal(mappingId, EXPECTED_SEARCH_MAPPING_IDS[stage]);
    assert.notEqual(mapping.Properties.Enabled, false);
    assert.equal(mapping.Properties.BatchSize, 5);
    assert.ok(
      policyIds.some((pid) => asArray(mapping.DependsOn).includes(pid)),
      `${stage}: EventSourceMapping must depend on SearchIndexerFunction role policy`,
    );
  });
}
