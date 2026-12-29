// Decides if a role of the synthesised access stack may make a call. The offline tests and the rehearsal ask it for every call,
// so the simulated AWS cannot give a right that the real roles would not have. A call that is not in the list below is refused.
// It is a model of IAM, not IAM: it knows the operators that this stack uses and throws on every other one.
export const ACCOUNT = "1".repeat(12);
const REGION = "ap-southeast-2";
const list = (value) => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const like = (pattern, text, fold = false) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, fold ? "is" : "s").test(text);
const PROD = "PapaProdStack";
const arn = {
  stack: (name) => `arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/${name}/1`,
  bucket: (name) => `arn:aws:s3:::${name}`,
  object: (bucket, key) => `arn:aws:s3:::${bucket}/${key}`,
};

/** What a command of the AWS CLI needs: [action, resource, values for the conditions]. */
export function needsOf(args) {
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const [service, action] = args;
  const call = `${service} ${action}`;
  const stack = arn.stack(option("--stack-name") ?? PROD);
  const set = { "cloudformation:ChangeSetName": option("--change-set-name") };
  const bucket = option("--bucket");
  const key = option("--key");
  switch (call) {
    case "sts get-caller-identity": return [];
    case "cloudformation describe-stacks": case "cloudformation wait": return [["cloudformation:DescribeStacks", stack]];
    case "cloudformation get-template": return [["cloudformation:GetTemplate", stack]];
    case "cloudformation list-stack-resources": return [["cloudformation:ListStackResources", stack]];
    case "cloudformation describe-change-set": return [["cloudformation:DescribeChangeSet", stack, set]];
    case "cloudformation execute-change-set": return [["cloudformation:ExecuteChangeSet", stack, set]];
    case "cloudformation create-change-set": {
      const url = new URL(option("--template-url"));
      return [
        ["cloudformation:CreateChangeSet", stack, set],
        ["iam:PassRole", option("--role-arn"), { "iam:PassedToService": "cloudformation.amazonaws.com" }],
        ["s3:GetObject", arn.object(url.hostname.split(".s3.")[0], url.pathname.slice(1))],
        ...["papa/alarm-email", "cdk-bootstrap/papaprod/version"].map((name) => ["ssm:GetParameters", `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter/${name}`]),
      ];
    }
    case "rds describe-db-clusters": return [["rds:DescribeDBClusters", `arn:aws:rds:${REGION}:${ACCOUNT}:cluster:${option("--db-cluster-identifier") ?? "*"}`]];
    case "lambda get-function-configuration": return [["lambda:GetFunctionConfiguration", `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${option("--function-name")}`]];
    case "cloudwatch describe-alarms": return [["cloudwatch:DescribeAlarms", "*"]];
    case "cloudwatch get-metric-data": return [["cloudwatch:GetMetricData", "*"]];
    case "ecr describe-images": return [["ecr:DescribeImages", `arn:aws:ecr:${REGION}:${ACCOUNT}:repository/${option("--repository-name")}`]];
    case "s3api list-objects-v2": return [["s3:ListBucket", arn.bucket(bucket)]];
    case "s3api head-object": case "s3api get-object": return [["s3:GetObject", arn.object(bucket, key)]];
    case "s3api put-object": return [["s3:PutObject", arn.object(bucket, key), { "s3:if-none-match": option("--if-none-match"), "s3:ObjectCreationOperation": "true" }]];
    case "s3api delete-object": return [["s3:DeleteObject", arn.object(bucket, key)]];
    case "cloudfront create-invalidation": return [["cloudfront:CreateInvalidation", `arn:aws:cloudfront::${ACCOUNT}:distribution/${option("--distribution-id")}`, { "aws:ResourceTag/papa:stack": PROD }]];
    case "cloudfront wait": return [["cloudfront:GetInvalidation", `arn:aws:cloudfront::${ACCOUNT}:distribution/${option("--distribution-id")}`, { "aws:ResourceTag/papa:stack": PROD }]];
    default: throw new Error(`The access model does not know "${call}". Add what it needs before a test uses it.`);
  }
}
/** What the programs need that a phase starts: the CDK takes on two roles that only store code, the migration script uses the Data API. */
export function needsOfProgram(name, args) {
  if (args.includes("publish-assets")) return ["file-publishing-role", "image-publishing-role"].map((role) => ["sts:AssumeRole", `arn:aws:iam::${ACCOUNT}:role/cdk-papaprod-${role}-${ACCOUNT}-${REGION}`]);
  if (args[0] === "scripts/prod-db-init.mjs") {
    const cluster = `arn:aws:rds:${REGION}:${ACCOUNT}:cluster:papa-prod-db`;
    return [
      ["cloudformation:DescribeStacks", arn.stack(PROD)],
      ...["BeginTransaction", "ExecuteStatement", "CommitTransaction", "RollbackTransaction"].map((action) => [`rds-data:${action}`, cluster]),
      ...["/papa/prod/db-admin-AbCdEf", "ProdAppDbSecretAbCdEf"].map((secret) => ["secretsmanager:GetSecretValue", `arn:aws:secretsmanager:${REGION}:${ACCOUNT}:secret:${secret}`]),
    ];
  }
  return [];
}

export function accessModel(template, { releaseBucket = "release-records" } = {}) {
  const { Resources: resources } = template;
  const nameOf = (id) => (resources[id]?.Type === "AWS::S3::Bucket" ? releaseBucket : `PapaGithubDeployStack-${id}`);
  const arnOf = (id) => (resources[id]?.Type === "AWS::S3::Bucket" ? arn.bucket(releaseBucket) : resources[id]?.Type === "AWS::IAM::Role" ? `arn:aws:iam::${ACCOUNT}:role/${nameOf(id)}` : `arn:aws:unknown:::${id}`);
  const flat = (value) => {
    if (typeof value === "string") return value;
    if (value?.["Fn::Join"]) return value["Fn::Join"][1].map(flat).join(value["Fn::Join"][0]);
    if (value?.["Fn::GetAtt"]) return arnOf(value["Fn::GetAtt"][0]);
    const pseudo = { "AWS::Partition": "aws", "AWS::AccountId": ACCOUNT, "AWS::Region": REGION }[value?.Ref];
    if (pseudo) return pseudo;
    if (value?.Ref) return nameOf(value.Ref);
    throw new Error(`The access model cannot read ${JSON.stringify(value)}`);
  };
  const idOf = (role) => {
    const found = Object.keys(resources).filter((id) => resources[id].Type === "AWS::IAM::Role" && id.startsWith(role));
    if (found.length !== 1) throw new Error(`The access stack has no single role ${role}.`);
    return found[0];
  };
  const own = (id) => Object.values(resources).filter(({ Type, Properties }) => Type === "AWS::IAM::Policy" && Properties.Roles.some(({ Ref }) => Ref === id)).flatMap(({ Properties }) => Properties.PolicyDocument.Statement);
  const bucketRules = Object.values(resources).filter(({ Type }) => Type === "AWS::S3::BucketPolicy").flatMap(({ Properties }) => Properties.PolicyDocument.Statement);
  const holds = (condition, values) => Object.entries(condition ?? {}).every(([operator, tests]) => Object.entries(tests).every(([name, wanted]) => {
    const given = values[name];
    const some = (test) => given !== undefined && list(wanted).map(flat).some((one) => test(one, String(given)));
    if (operator === "StringEquals" || operator === "Bool") return some((one, text) => one === text);
    if (operator === "StringLike" || operator === "ArnLike") return some(like);
    if (operator === "Null") return String(given === undefined) === flat(wanted);
    throw new Error(`The access model does not know the condition ${operator}.`);
  }));
  const fits = (statement, [action, resource, given = {}], who) => {
    if (statement.NotAction || statement.NotResource) throw new Error("The access model does not know NotAction or NotResource.");
    return list(statement.Action).some((one) => like(one, action, true)) && list(statement.Resource).map(flat).some((one) => like(one, resource)) && holds(statement.Condition, { "aws:SecureTransport": "true", "aws:PrincipalArn": who, ...given });
  };
  const model = {
    allows(role, need) {
      const id = idOf(role);
      const statements = own(id);
      const rules = need[1].startsWith(arn.bucket(releaseBucket)) ? bucketRules : [];
      if ([...statements, ...rules].some((statement) => statement.Effect === "Deny" && fits(statement, need, arnOf(id)))) return false;
      return statements.some((statement) => statement.Effect === "Allow" && fits(statement, need, arnOf(id)));
    },
    /** The first right that the role does not have, or null. */
    lacks: (role, needs) => needs.find((need) => !model.allows(role, need)) ?? null,
    /** True when AWS would give a session for this GitHub identity. */
    trusts(role, claims) {
      const issuer = "token.actions.githubusercontent.com:";
      const values = Object.fromEntries(Object.entries(claims).map(([name, value]) => [`${issuer}${name}`, value]));
      return resources[idOf(role)].Properties.AssumeRolePolicyDocument.Statement.some((statement) => statement.Effect === "Allow" && statement.Action === "sts:AssumeRoleWithWebIdentity" && holds(statement.Condition, values));
    },
  };
  return model;
}
