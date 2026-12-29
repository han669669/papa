// What a release would change in AWS, in a form that a person can judge. No AWS call is made here.
import { sha256 } from "./guards.mjs";

/** These hold customers, money, sign-in, names or addresses. A release never replaces or removes one. */
const PROTECTED = [
  "AWS::RDS::DBCluster", "AWS::RDS::DBInstance", "AWS::RDS::DBSubnetGroup", "AWS::Cognito::UserPool", "AWS::Cognito::UserPoolClient", "AWS::Cognito::UserPoolDomain",
  "AWS::Cognito::UserPoolResourceServer", "AWS::S3::Bucket", "AWS::KMS::Key", "AWS::SecretsManager::Secret", "AWS::DynamoDB::Table", "AWS::SQS::Queue", "AWS::CloudFront::Distribution",
  "AWS::ApiGatewayV2::Api", "AWS::ApiGatewayV2::DomainName", "AWS::Route53::RecordSet", "AWS::Route53::HostedZone", "AWS::EC2::VPC", "AWS::EC2::Subnet", "AWS::WAFv2::WebACL", "AWS::Logs::LogGroup",
];
const ACCESS = /^AWS::(?:IAM::|Lambda::Permission$|S3::BucketPolicy$|KMS::Key$|SQS::QueuePolicy$|SNS::TopicPolicy$|EC2::SecurityGroup|SecretsManager::ResourcePolicy$)/;
/** List prices per month in Sydney, for types with a fixed fee. Use fees are not estimated. */
const FIXED = {
  "AWS::KMS::Key": 1, "AWS::SecretsManager::Secret": 0.4, "AWS::CloudWatch::Alarm": 0.1, "AWS::WAFv2::WebACL": 5, "AWS::Route53::HostedZone": 0.5,
};
const NO_FIXED = [
  "AWS::Lambda::", "AWS::IAM::", "AWS::Logs::", "AWS::Events::", "AWS::ApiGatewayV2::", "AWS::SQS::", "AWS::SNS::", "AWS::S3::", "AWS::DynamoDB::", "AWS::Cognito::", "AWS::StepFunctions::",
  "AWS::CloudFront::", "AWS::SSM::", "AWS::CDK::", "AWS::EC2::SecurityGroup", "AWS::Route53::RecordSet", "AWS::SES::", "AWS::KMS::Alias", "AWS::RDS::DBSubnetGroup",
];

/** The changes in a fixed order, without values: values can hold names that stay private. */
export function summarise(changes) {
  return changes.map(({ ResourceChange: change }) => ({
    action: change.Action, id: change.LogicalResourceId, type: change.ResourceType, replacement: change.Replacement ?? null,
    properties: [...new Set((change.Details ?? []).map(({ Target }) => Target?.Name ?? Target?.Attribute).filter(Boolean))].sort(),
  })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export const changesDigest = (rows) => sha256(JSON.stringify(rows));

export function judge(rows) {
  const stops = [];
  const warnings = [];
  let cost = 0;
  const unknownCost = [];
  for (const { action, id, type, replacement, properties } of rows) {
    if (!["Add", "Modify", "Remove"].includes(action)) stops.push(`${id} (${type}): the action ${action} is not known`);
    const gone = action === "Remove" || replacement === "True";
    if (gone && PROTECTED.includes(type)) stops.push(`${id} (${type}) would be ${action === "Remove" ? "removed" : "replaced"}`);
    else if (gone) warnings.push(`${id} (${type}) is ${action === "Remove" ? "removed" : "replaced"}`);
    if (action === "Modify" && replacement === "Conditional") (PROTECTED.includes(type) ? stops : warnings).push(`${id} (${type}): AWS cannot say before the release if it is replaced (${properties.join(", ")})`);
    if (action === "Add" || action === "Remove") {
      if (FIXED[type]) cost += action === "Add" ? FIXED[type] : -FIXED[type];
      else if (!NO_FIXED.some((prefix) => type.startsWith(prefix))) unknownCost.push(`${id} (${type})`);
    } else if (type.startsWith("AWS::RDS::DB")) unknownCost.push(`${id} (${type}): ${properties.join(", ")}`);
  }
  return { stops, warnings, access: rows.filter(({ type }) => ACCESS.test(type)).map(({ action, id, type }) => `${action} ${id} (${type})`), cost: { fixedUsdPerMonth: Math.round(cost * 100) / 100, notEstimated: unknownCost } };
}

/** The settings that open or close Papa. to the public, from a stack template. */
export function launchSettings(template) {
  const found = {};
  for (const [id, { Type: type, Properties: given = {} }] of Object.entries(template.Resources ?? {})) {
    if (type === "AWS::Cognito::UserPool") found[`${id}: sign-up only by an administrator`] = given.AdminCreateUserConfig?.AllowAdminCreateUserOnly ?? null;
    if (type === "AWS::Lambda::Function") for (const [name, value] of Object.entries(given.Environment?.Variables ?? {})) {
      if (/^(?:BILLING_|STRIPE_)/.test(name)) found[`${id}: ${name}`] = value;
    }
  }
  return found;
}
export const launchChanges = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => JSON.stringify(before[name]) !== JSON.stringify(after[name])).sort();

/**
 * What a migration means for the code that runs now. "stop": it can lose data. "check": old code may not work with it.
 * "additive": it only adds things that old code does not see. The list is short on purpose: what is not known is "check".
 */
export function judgeMigration(sql) {
  // Text between quotes and comments stays: a word in it can only make the answer stricter.
  const text = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ");
  const loses = [/\bDROP\s+(?:TABLE|COLUMN|SCHEMA|DATABASE|TYPE|SEQUENCE|MATERIALIZED|OWNED)\b/i, /\bTRUNCATE\b(?!\s*(?:,|ON\b))/i, /\bRENAME\b/i, /\bDELETE\s+FROM\b/i, /\bALTER\s+COLUMN\s+\S+\s+(?:SET\s+DATA\s+)?TYPE\b/i, /\bALTER\s+TABLE\b[^;]*\bDROP\s+(?!CONSTRAINT|POLICY|NOT|DEFAULT|EXPRESSION|IDENTITY)/i].find((pattern) => pattern.test(text));
  if (loses) return { verdict: "stop", reason: `it has ${loses.exec(text)[0].trim().slice(0, 60)}` };
  const additive = [
    /^(?:BEGIN|COMMIT)$/i,
    /^CREATE TABLE\b/i,
    /^CREATE INDEX (?:CONCURRENTLY )?IF NOT EXISTS\b/i,
    /^ALTER TABLE (?:IF EXISTS )?(?:ONLY )?[\w."]+ ADD COLUMN IF NOT EXISTS [\w"]+ (?!.*\b(?:NOT NULL|UNIQUE|CHECK|REFERENCES|PRIMARY)\b)[^,]*$/i,
    /^COMMENT ON\b/i,
  ];
  const other = text.split(";").map((part) => part.trim()).filter(Boolean).find((part) => !additive.some((pattern) => pattern.test(part)));
  return other ? { verdict: "check", reason: `it has "${other.slice(0, 60)}"` } : { verdict: "additive", reason: "it only adds tables, indexes or empty columns" };
}

/** Where the code of each function in a template is stored: a zip file in S3, an image in ECR, or null for code inside the template. */
export function codeOf(template) {
  const flat = (value) => (typeof value === "string" ? value : (value?.["Fn::Sub"] ?? ""));
  return Object.entries(template.Resources ?? {}).filter(([, { Type }]) => Type === "AWS::Lambda::Function").map(([id, { Properties: given }]) => {
    const { S3Key: key, ImageUri: image, ZipFile: inline } = given.Code ?? {};
    if (typeof key === "string") return { id, file: key };
    if (/:[0-9a-f]{64}$/.test(flat(image))) return { id, image: flat(image).split(":").at(-1) };
    if (typeof inline === "string") return { id };
    throw new Error("A function in the saved stack has code that cannot be found.");
  });
}
/** The stored code of a template. A rollback needs every one of them. */
export function assetsOf(template) {
  const code = codeOf(template);
  const all = (kind) => [...new Set(code.map((one) => one[kind]).filter(Boolean))].sort();
  return { files: all("file"), images: all("image") };
}

/** Which commits a release contains, and which it leaves out because of its scope. */
export function partsOf(files) {
  const parts = new Set();
  for (const file of files) {
    if (/^services\/api\/src\/db\/migrations\//.test(file)) parts.add("database");
    else if (/^apps\//.test(file)) parts.add("websites");
    else if (/^services\//.test(file) || (/^infra\//.test(file) && !/^infra\/(?:test\/|lib\/github-deploy-stack\.ts)/.test(file))) parts.add("stack");
    else if (/^packages\/ui\//.test(file)) parts.add("websites");
    else if (/^packages\//.test(file) || /^package(?:-lock)?\.json$/.test(file)) { parts.add("websites"); parts.add("stack"); }
  }
  return [...parts].sort();
}
