import { ArnFormat, CfnOutput, CfnParameter, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as ssm from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";

/** Holds the operator address for alarm emails. The stage stacks read it at deploy time. */
export const ALARM_EMAIL_PARAMETER = "/papa/alarm-email";

export const contactTableName = (stage: "dev" | "prod") => `papa-${stage}-contact-rate-limit`;

const GITHUB_ISSUER = "token.actions.githubusercontent.com";

/** GitHub documents "job_workflow_ref" for a job of a reusable workflow only, so every job that signs in is in one of these files. */
const RELEASE_RUN = "production-release-run.yml";
const ROLLBACK_RUN = "production-rollback-run.yml";
const LIVE_TEST_RUN = "live-test-run.yml";

const CDK_CLI_BOOTSTRAP_ROLES = [
  "deploy-role",
  "file-publishing-role",
  "image-publishing-role",
  "lookup-role",
] as const;

const COMMON_CFN_EXEC_ACTIONS = [
  "acm:DescribeCertificate",
  "acm:ListCertificates",
  "apigateway:*",
  "cloudformation:*",
  "cloudfront:*",
  "cloudwatch:*",
  "cognito-idp:*",
  "ecr:*",
  "events:*",
  "kms:*",
  "lambda:*",
  "logs:*",
  "rds:*",
  "route53:ChangeResourceRecordSets",
  "route53:ChangeTagsForResource",
  "route53:CreateHostedZone",
  "route53:GetChange",
  "route53:GetHostedZone",
  "route53:ListHostedZones",
  "route53:ListQueryLoggingConfigs",
  "route53:ListResourceRecordSets",
  "route53:ListTagsForResource",
  "s3:*",
  "secretsmanager:*",
  "ses:*",
  "sns:*",
  "sqs:*",
  "ssm:*",
  "states:*",
  "wafv2:*",
];

const PROD_ONLY_CFN_EXEC_ACTIONS = ["aoss:*", "ec2:*"];

const STACK_ROLE_IAM_ACTIONS = [
  "iam:CreateRole",
  "iam:DeleteRole",
  "iam:DeleteRolePolicy",
  "iam:DetachRolePolicy",
  "iam:GetRole",
  "iam:GetRolePolicy",
  "iam:ListAttachedRolePolicies",
  "iam:ListInstanceProfilesForRole",
  "iam:ListRolePolicies",
  "iam:PassRole",
  "iam:PutRolePolicy",
  "iam:TagRole",
  "iam:UntagRole",
  "iam:UpdateAssumeRolePolicy",
  "iam:UpdateRole",
  "iam:UpdateRoleDescription",
];

const ACCOUNT_AND_IDENTITY_DENY_ACTIONS = [
  "account:*",
  "aws-portal:*",
  "billing:*",
  "budgets:*",
  "ce:*",
  "iam:AddClientIDToOpenIDConnectProvider",
  "iam:AddUserToGroup",
  "iam:AttachGroupPolicy",
  "iam:AttachUserPolicy",
  "iam:CreateAccessKey",
  "iam:CreateLoginProfile",
  "iam:CreateOpenIDConnectProvider",
  "iam:CreatePolicy",
  "iam:CreatePolicyVersion",
  "iam:CreateUser",
  "iam:PutGroupPolicy",
  "iam:PutUserPolicy",
  "iam:SetDefaultPolicyVersion",
  "iam:UpdateLoginProfile",
  "iam:UpdateOpenIDConnectProviderThumbprint",
  "organizations:*",
  "route53:DeleteHostedZone",
];

export interface PapaGithubDeployStackProps extends StackProps {
  repository: { owner: string; ownerId: number; name: string; id: number };
  /** The monthly AWS cost, in US dollars, at which the owner gets an email. */
  monthlyBudgetUsd: number;
}

export function immutableSubject(
  repo: PapaGithubDeployStackProps["repository"],
  claim: string,
): string {
  return `repo:${repo.owner}@${repo.ownerId}/${repo.name}@${repo.id}:${claim}`;
}

export class PapaGithubDeployStack extends Stack {
  constructor(scope: Construct, id: string, props: PapaGithubDeployStackProps) {
    super(scope, id, props);

    const provider = new iam.OidcProviderNative(this, "GithubOidc", {
      url: `https://${GITHUB_ISSUER}`,
      clientIds: ["sts.amazonaws.com"],
    });

    const bootstrapRoleArns = (qualifier: "papadev" | "papaprod") =>
      CDK_CLI_BOOTSTRAP_ROLES.map((suffix) =>
        this.formatArn({
          service: "iam",
          region: "",
          resource: "role",
          resourceName: `cdk-${qualifier}-${suffix}-*`,
        }),
      );

    const denyAccountAndIdentity = new iam.PolicyStatement({
      sid: "DenyAccountAndIdentityEscalation",
      effect: iam.Effect.DENY,
      actions: ACCOUNT_AND_IDENTITY_DENY_ACTIONS,
      resources: ["*"],
    });

    const denyDeployInfra = new iam.PolicyStatement({
      sid: "DenyDeployInfraModification",
      effect: iam.Effect.DENY,
      actions: [
        "cloudformation:CreateChangeSet",
        "cloudformation:DeleteStack",
        "cloudformation:ExecuteChangeSet",
        "cloudformation:SetStackPolicy",
        "cloudformation:UpdateStack",
        "iam:*",
      ],
      resources: [
        this.formatArn({ service: "iam", region: "", resource: "role", resourceName: "*PapaGithubDeployStack*" }),
        this.formatArn({ service: "iam", region: "", resource: "policy", resourceName: "*PapaGithubDeployStack*" }),
        this.formatArn({ service: "iam", region: "", resource: "role", resourceName: "AccountFullAccessRole" }),
        this.formatArn({ service: "iam", region: "", resource: "oidc-provider", resourceName: GITHUB_ISSUER }),
        this.formatArn({ service: "cloudformation", resource: "stack", resourceName: "PapaGithubDeployStack/*" }),
      ],
    });

    const stageIsolationResources = (otherStage: "dev" | "prod") => {
      const stackName = otherStage === "prod" ? "PapaProdStack" : "PapaDevStack";
      const bucketPrefix = otherStage === "prod" ? "papaprodstack" : "papadevstack";
      const qualifier = otherStage === "prod" ? "papaprod" : "papadev";
      const secretPatterns = [
        `/papa/${otherStage}/*`,
        `papa/${otherStage}/*`,
        `${stackName}*`,
        ...(otherStage === "dev" ? ["DevAppDbSecret*"] : []),
      ];
      return [
        this.formatArn({ service: "cloudformation", resource: "stack", resourceName: `${stackName}/*` }),
        this.formatArn({ service: "iam", region: "", resource: "role", resourceName: `cdk-${qualifier}-*` }),
        this.formatArn({ service: "iam", region: "", resource: "role", resourceName: `${stackName}-*` }),
        this.formatArn({ service: "iam", region: "", resource: "policy", resourceName: `${stackName}-*` }),
        this.formatArn({
          service: "lambda",
          resource: "function",
          resourceName: `${stackName}-*`,
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
        `arn:${this.partition}:s3:::${bucketPrefix}-*`,
        `arn:${this.partition}:s3:::${bucketPrefix}-*/*`,
        this.formatArn({ service: "ssm", resource: "parameter", resourceName: `papa/${otherStage}/*` }),
        ...secretPatterns.map((resourceName) =>
          this.formatArn({
            service: "secretsmanager",
            resource: "secret",
            resourceName,
            arnFormat: ArnFormat.COLON_RESOURCE_NAME,
          }),
        ),
        this.formatArn({
          service: "rds",
          resource: "cluster",
          resourceName: `papa-${otherStage}-*`,
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
        this.formatArn({
          service: "rds",
          resource: "db",
          resourceName: `papa-${otherStage}-*`,
          arnFormat: ArnFormat.COLON_RESOURCE_NAME,
        }),
        this.formatArn({ service: "kms", resource: "alias", resourceName: `papa-${otherStage}-*` }),
      ];
    };

    const buildCfnExecPolicy = (
      constructId: string,
      stage: "dev" | "prod",
      extraActions: string[],
      allowedAttachManagedPolicyNames: string[],
    ) => {
      const ownStackName = stage === "dev" ? "PapaDevStack" : "PapaProdStack";
      const otherStage = stage === "dev" ? "prod" : "dev";
      const otherStackName = stage === "dev" ? "PapaProdStack" : "PapaDevStack";
      const ownRoleArn = this.formatArn({
        service: "iam",
        region: "",
        resource: "role",
        resourceName: `${ownStackName}-*`,
      });
      return new iam.ManagedPolicy(this, constructId, {
        description: `Least-privilege CloudFormation execution policy for CDK qualifier papa${stage} (${ownStackName} and PapaDnsStack).`,
        statements: [
          new iam.PolicyStatement({
            sid: stage === "dev" ? "AllowDevStackServices" : "AllowProdStackServices",
            actions: [...COMMON_CFN_EXEC_ACTIONS, ...extraActions].sort(),
            resources: ["*"],
          }),
          new iam.PolicyStatement({
            sid: "ManageContactRateLimitTable",
            actions: [
              "dynamodb:CreateTable", "dynamodb:UpdateTable", "dynamodb:DeleteTable",
              "dynamodb:DescribeTable", "dynamodb:DescribeTimeToLive", "dynamodb:UpdateTimeToLive",
              "dynamodb:DescribeContinuousBackups", "dynamodb:DescribeContributorInsights",
              "dynamodb:DescribeKinesisStreamingDestination", "dynamodb:GetResourcePolicy",
              "dynamodb:ListTagsOfResource", "dynamodb:TagResource", "dynamodb:UntagResource",
            ],
            resources: [this.formatArn({ service: "dynamodb", resource: "table", resourceName: contactTableName(stage) })],
          }),
          new iam.PolicyStatement({
            sid: "AllowOwnStackRoles",
            actions: STACK_ROLE_IAM_ACTIONS,
            resources: [ownRoleArn],
          }),
          new iam.PolicyStatement({
            sid: "AllowLambdaManagedPolicyAttach",
            actions: ["iam:AttachRolePolicy"],
            resources: [ownRoleArn],
            conditions: {
              ArnEquals: {
                "iam:PolicyARN": allowedAttachManagedPolicyNames.map(
                  (name) => `arn:${this.partition}:iam::aws:policy/service-role/${name}`,
                ),
              },
            },
          }),
          new iam.PolicyStatement({
            sid: "AllowAwsServiceLinkedRoles",
            actions: ["iam:CreateServiceLinkedRole"],
            resources: [
              this.formatArn({
                service: "iam",
                region: "",
                resource: "role",
                resourceName: "aws-service-role/*",
              }),
            ],
          }),
          denyAccountAndIdentity,
          denyDeployInfra,
          new iam.PolicyStatement({
            sid: stage === "dev" ? "DenyProductionTaggedResources" : "DenyDevTaggedResources",
            effect: iam.Effect.DENY,
            actions: ["*"],
            resources: ["*"],
            conditions: {
              StringEquals: { "aws:ResourceTag/papa:stack": otherStackName },
            },
          }),
          new iam.PolicyStatement({
            sid: stage === "dev" ? "DenyProductionResources" : "DenyDevResources",
            effect: iam.Effect.DENY,
            actions: ["*"],
            resources: stageIsolationResources(otherStage),
          }),
        ],
      });
    };

    const devCfnExecPolicy = buildCfnExecPolicy("DevCfnExecPolicy", "dev", [], ["AWSLambdaBasicExecutionRole"]);
    const prodCfnExecPolicy = buildCfnExecPolicy("ProdCfnExecPolicy", "prod", PROD_ONLY_CFN_EXEC_ACTIONS, [
      "AWSLambdaBasicExecutionRole",
      "AWSLambdaVPCAccessExecutionRole",
    ]);

    const devRole = new iam.Role(this, "DevDeployRole", {
      description: "GitHub Actions deploy role for Papa a11-dev (main branch only).",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          [`${GITHUB_ISSUER}:aud`]: "sts.amazonaws.com",
          [`${GITHUB_ISSUER}:sub`]: immutableSubject(props.repository, "ref:refs/heads/main"),
        },
      }),
    });
    // Isolated CDK CLI bootstrap roles only: CloudFormation assumes cfn-exec-role, not this role.
    devRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: bootstrapRoleArns("papadev"),
      }),
    );

    // The static sites are published after the stack: read the stack outputs, sync two buckets, clear the CDN.
    // The media bucket is not in this list, so the deploy role cannot read customer files.
    devRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["cloudformation:DescribeStacks"],
        resources: [this.formatArn({ service: "cloudformation", resource: "stack", resourceName: "PapaDevStack/*" })],
      }),
    );
    devRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["s3:ListBucket", "s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: ["webbucket", "marketingbucket"].flatMap((name) => [
          `arn:${this.partition}:s3:::papadevstack-${name}*`,
          `arn:${this.partition}:s3:::papadevstack-${name}*/*`,
        ]),
      }),
    );
    devRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["cloudfront:CreateInvalidation"],
        resources: [this.formatArn({ service: "cloudfront", region: "", resource: "distribution", resourceName: "*" })],
        conditions: { StringEquals: { "aws:ResourceTag/papa:stack": "PapaDevStack" } },
      }),
    );

    // --- Production (docs/production-releases.md). Only the files that run a production release or rollback can use these roles. ---
    // A role trusts the workflow file, the branch and the environment together. A missing claim is refused.
    const trust = (environment: string, files: string[]) =>
      new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          [`${GITHUB_ISSUER}:aud`]: "sts.amazonaws.com",
          [`${GITHUB_ISSUER}:sub`]: immutableSubject(props.repository, `environment:${environment}`),
          [`${GITHUB_ISSUER}:repository_id`]: String(props.repository.id),
          [`${GITHUB_ISSUER}:repository_owner_id`]: String(props.repository.ownerId),
          [`${GITHUB_ISSUER}:ref`]: "refs/heads/main",
          [`${GITHUB_ISSUER}:job_workflow_ref`]: files.map(
            (file) => `${props.repository.owner}/${props.repository.name}/.github/workflows/${file}@refs/heads/main`,
          ),
        },
      });
    const prodRole = new iam.Role(this, "ProdDeployRole", {
      description: "GitHub Actions deploy role for Papa a11-prod (approved production workflows on main only).",
      maxSessionDuration: Duration.hours(1),
      assumedBy: trust("production", [RELEASE_RUN, ROLLBACK_RUN]),
    });
    const previewRole = new iam.Role(this, "ProdPreviewRole", {
      description: "GitHub Actions role that shows what a Papa a11-prod release would change. It cannot release.",
      maxSessionDuration: Duration.hours(1),
      assumedBy: trust("production-preview", [RELEASE_RUN, ROLLBACK_RUN]),
    });
    const migrateRole = new iam.Role(this, "ProdMigrateRole", {
      description: "GitHub Actions role for approved Papa a11-prod database migrations. It has no other rights.",
      maxSessionDuration: Duration.hours(1),
      assumedBy: trust("production", [RELEASE_RUN]),
    });
    prodRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        // Only to store the code. Without the CDK deploy role, a change set is the only way to change the stack.
        resources: bootstrapRoleArns("papaprod").filter((arn) => !arn.includes("-deploy-role-")),
      }),
    );

    // Release records and saved website copies. Nobody in GitHub can delete or replace them.
    const releases = new s3.Bucket(this, "ProdReleases", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // S3 takes a new object only when the request says "only if there is none yet".
    releases.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "WriteOnce",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:PutObject"],
        resources: [releases.arnForObjects("*")],
        conditions: { Null: { "s3:if-none-match": "true" }, Bool: { "s3:ObjectCreationOperation": "true" } },
      }),
    );
    releases.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "NoOtherDeployRole",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:*"],
        resources: [releases.bucketArn, releases.arnForObjects("*")],
        conditions: { ArnLike: { "aws:PrincipalArn": [devRole.roleArn, `arn:${this.partition}:iam::${this.account}:role/cdk-papa*`] } },
      }),
    );
    releases.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: "NoDeletionByAWorkflow",
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ["s3:DeleteObject", "s3:DeleteObjectVersion"],
        resources: [releases.arnForObjects("*")],
        conditions: { ArnLike: { "aws:PrincipalArn": [prodRole.roleArn, previewRole.roleArn, migrateRole.roleArn] } },
      }),
    );

    const prodStack = this.formatArn({ service: "cloudformation", resource: "stack", resourceName: "PapaProdStack/*" });
    const websiteBuckets = ["webbucket", "marketingbucket"].map((name) => `arn:${this.partition}:s3:::papaprodstack-${name}*`);
    const prodFunctions = this.formatArn({ service: "lambda", resource: "function", resourceName: "PapaProdStack-*", arnFormat: ArnFormat.COLON_RESOURCE_NAME });
    const cfnExecRole = this.formatArn({ service: "iam", region: "", resource: "role", resourceName: "cdk-papaprod-cfn-exec-role-*" });
    const changeSets = { StringLike: { "cloudformation:ChangeSetName": "papa-*" } };
    for (const role of [previewRole, prodRole]) {
      const allow = (actions: string[], resources: string[], conditions?: Record<string, Record<string, string>>) =>
        role.addToPolicy(new iam.PolicyStatement({ actions, resources, ...(conditions ? { conditions } : {}) }));
      allow(["cloudformation:DescribeStacks", "cloudformation:DescribeStackEvents", "cloudformation:GetTemplate", "cloudformation:DescribeChangeSet", "cloudformation:ListStackResources"], [prodStack]);
      allow(["cloudformation:CreateChangeSet"], [prodStack], changeSets);
      // CloudFormation needs a role to work out a change set. It runs with that role only when somebody executes the change set.
      allow(["iam:PassRole"], [cfnExecRole], { StringEquals: { "iam:PassedToService": "cloudformation.amazonaws.com" } });
      // CloudFormation reads these parameters as the caller: the alarm address and the CDK version.
      allow(["ssm:GetParameters"], ["papa/alarm-email", "cdk-bootstrap/papaprod/version"].map((resourceName) => this.formatArn({ service: "ssm", resource: "parameter", resourceName })));
      allow(["s3:ListBucket", "s3:GetObject"], websiteBuckets.flatMap((arn) => [arn, `${arn}/*`]));
      allow(["lambda:GetFunctionConfiguration"], [prodFunctions]);
      allow(["rds:DescribeDBClusters"], [this.formatArn({ service: "rds", resource: "cluster", resourceName: "papa-prod-db", arnFormat: ArnFormat.COLON_RESOURCE_NAME })]);
      // These two reads have no resource scope in IAM.
      allow(["cloudwatch:DescribeAlarms", "cloudwatch:GetMetricData"], ["*"]);
      allow(["s3:ListBucket"], [releases.bucketArn]);
      allow(["s3:GetObject"], [releases.arnForObjects("*")]);
      // The old code must still be in storage, whole and the same, before anybody relies on a way back.
      allow(["s3:GetObject", "s3:ListBucket"], [`arn:${this.partition}:s3:::cdk-papaprod-assets-*`, `arn:${this.partition}:s3:::cdk-papaprod-assets-*/*`]);
      allow(["ecr:DescribeImages"], [this.formatArn({ service: "ecr", resource: "repository", resourceName: "cdk-papaprod-container-assets-*" })]);
    }
    previewRole.addToPolicy(new iam.PolicyStatement({ actions: ["s3:PutObject"], resources: [releases.arnForObjects("previews/*")] }));

    const prodAllow = (actions: string[], resources: string[], conditions?: Record<string, Record<string, string>>) =>
      prodRole.addToPolicy(new iam.PolicyStatement({ actions, resources, ...(conditions ? { conditions } : {}) }));
    prodAllow(["s3:PutObject"], [releases.arnForObjects("releases/*"), releases.arnForObjects("website-copies/*")]);
    prodAllow(["cloudformation:ExecuteChangeSet"], [prodStack], changeSets);
    // No s3:DeleteObject: a production release and a rollback never delete a website file.
    prodAllow(["s3:PutObject"], websiteBuckets.map((arn) => `${arn}/*`));
    prodAllow(
      ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"],
      [this.formatArn({ service: "cloudfront", region: "", resource: "distribution", resourceName: "*" })],
      { StringEquals: { "aws:ResourceTag/papa:stack": "PapaProdStack" } },
    );

    migrateRole.addToPolicy(new iam.PolicyStatement({ actions: ["cloudformation:DescribeStacks"], resources: [prodStack] }));
    // It reads the backup settings again just before a migration.
    migrateRole.addToPolicy(
      new iam.PolicyStatement({ actions: ["rds:DescribeDBClusters"], resources: [this.formatArn({ service: "rds", resource: "cluster", resourceName: "papa-prod-db", arnFormat: ArnFormat.COLON_RESOURCE_NAME })] }),
    );
    migrateRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["rds-data:BeginTransaction", "rds-data:CommitTransaction", "rds-data:ExecuteStatement", "rds-data:RollbackTransaction"],
        resources: [this.formatArn({ service: "rds", resource: "cluster", resourceName: "papa-prod-db", arnFormat: ArnFormat.COLON_RESOURCE_NAME })],
      }),
    );
    migrateRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["secretsmanager:GetSecretValue"],
        resources: ["/papa/prod/db-admin-*", "ProdAppDbSecret*", "PapaProdStack-ProdAppDbSecret*"].map((resourceName) =>
          this.formatArn({ service: "secretsmanager", resource: "secret", resourceName, arnFormat: ArnFormat.COLON_RESOURCE_NAME })),
      }),
    );

    // --- The live test with images on a11-dev, whose signed result a production release needs. It has only what scripts/e2e-live.mjs uses. ---
    const liveTestRole = new iam.Role(this, "DevLiveTestRole", {
      description: "GitHub Actions role for the approved live test on Papa a11-dev. It has no right on production.",
      maxSessionDuration: Duration.hours(1),
      assumedBy: trust("live-test", [LIVE_TEST_RUN]),
    });
    const testAllow = (actions: string[], resources: string[], conditions?: Record<string, Record<string, string>>) =>
      liveTestRole.addToPolicy(new iam.PolicyStatement({ actions, resources, ...(conditions ? { conditions } : {}) }));
    const colon = (service: string, resource: string, resourceName: string) => this.formatArn({ service, resource, resourceName, arnFormat: ArnFormat.COLON_RESOURCE_NAME });
    testAllow(["cloudformation:DescribeStacks", "cloudformation:GetTemplate", "cloudformation:ListStackResources"], [this.formatArn({ service: "cloudformation", resource: "stack", resourceName: "PapaDevStack/*" })]);
    testAllow(["s3:GetObject"], ["webbucket", "marketingbucket"].map((name) => `arn:${this.partition}:s3:::papadevstack-${name}*/.papa-release/lock.json`));
    testAllow(["lambda:GetFunctionConfiguration", "lambda:InvokeFunction"], [colon("lambda", "function", "PapaDevStack-*")]);
    testAllow(["events:DescribeRule", "events:ListTargetsByRule"], [this.formatArn({ service: "events", resource: "rule", resourceName: "PapaDevStack-*" })]);
    // This read has no resource scope in IAM.
    testAllow(["events:ListRuleNamesByTarget"], ["*"]);
    testAllow(["rds-data:BeginTransaction", "rds-data:CommitTransaction", "rds-data:ExecuteStatement", "rds-data:RollbackTransaction"], [colon("rds", "cluster", "papa-dev-db")]);
    // CloudFormation chooses the name of the database secret. AWS shows names with and without the stack name, so both forms of this one secret fit.
    testAllow(["secretsmanager:GetSecretValue"], ["DevAppDbSecret*", "PapaDevStack-DevAppDbSecret*", "STRIPE_PAPA_SANDBOX_SECRET_KEY-*", "STRIPE_PAPA_SANDBOX_WEBHOOK_SECRET-*"].map((name) => colon("secretsmanager", "secret", name)));
    testAllow(
      ["cognito-idp:AdminCreateUser", "cognito-idp:AdminDeleteUser", "cognito-idp:AdminGetUser", "cognito-idp:AdminSetUserMFAPreference", "cognito-idp:AdminSetUserPassword", "cognito-idp:CreateUserPoolClient", "cognito-idp:DeleteUserPoolClient", "cognito-idp:DescribeUserPool"],
      [this.formatArn({ service: "cognito-idp", resource: "userpool", resourceName: "*" })],
      { StringEquals: { "aws:ResourceTag/papa:stack": "PapaDevStack" } },
    );

    // The operator address is a stack parameter. The first deploy sets it by hand; a later deploy keeps the
    // stored value, so the budget and the parameter stay. It is never in the repository or in a GitHub log.
    const alarmEmail = new CfnParameter(this, "AlarmEmailAddress", {
      type: "String",
      noEcho: true,
      allowedPattern: "^[^@\\s]+@[^@\\s]+$",
      description: "Address for alarm and budget emails.",
    }).valueAsString;
    new ssm.StringParameter(this, "AlarmEmail", { parameterName: ALARM_EMAIL_PARAMETER, stringValue: alarmEmail });
    const notify = (notificationType: "ACTUAL" | "FORECASTED", threshold: number) => ({
      notification: { notificationType, comparisonOperator: "GREATER_THAN", threshold, thresholdType: "PERCENTAGE" },
      subscribers: [{ subscriptionType: "EMAIL", address: alarmEmail }],
    });
    // No fixed name: a new address replaces the budget, and a fixed name would block that.
    new budgets.CfnBudget(this, "MonthlyBudget", {
      budget: {
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: props.monthlyBudgetUsd, unit: "USD" },
        // Count use before credits. Credits would hide it, and the card pays once they end.
        costTypes: { includeCredit: false, includeRefund: false },
      },
      notificationsWithSubscribers: [notify("ACTUAL", 80), notify("ACTUAL", 100), notify("FORECASTED", 100)],
    });

    new CfnOutput(this, "DevDeployRoleArn", { value: devRole.roleArn });
    new CfnOutput(this, "ProdDeployRoleArn", { value: prodRole.roleArn });
    new CfnOutput(this, "ProdPreviewRoleArn", { value: previewRole.roleArn });
    new CfnOutput(this, "ProdMigrateRoleArn", { value: migrateRole.roleArn });
    new CfnOutput(this, "DevLiveTestRoleArn", { value: liveTestRole.roleArn });
    new CfnOutput(this, "ProdReleaseBucketName", { value: releases.bucketName });
    new CfnOutput(this, "DevCfnExecPolicyArn", { value: devCfnExecPolicy.managedPolicyArn });
    new CfnOutput(this, "ProdCfnExecPolicyArn", { value: prodCfnExecPolicy.managedPolicyArn });
  }
}
