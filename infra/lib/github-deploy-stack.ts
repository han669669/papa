import { ArnFormat, CfnOutput, CfnParameter, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";

/** Holds the operator address for alarm emails. The stage stacks read it at deploy time. */
export const ALARM_EMAIL_PARAMETER = "/papa/alarm-email";

export const contactTableName = (stage: "dev" | "prod") => `papa-${stage}-contact-rate-limit`;

const GITHUB_ISSUER = "token.actions.githubusercontent.com";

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

    // Production deploys are manual (docs/deploy.md); keep ProdDeployRole minimal without static-site sync rights.
    const prodRole = new iam.Role(this, "ProdDeployRole", {
      description: "GitHub Actions deploy role for Papa a11-prod (production environment only).",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          [`${GITHUB_ISSUER}:aud`]: "sts.amazonaws.com",
          [`${GITHUB_ISSUER}:sub`]: immutableSubject(props.repository, "environment:production"),
        },
      }),
    });
    prodRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: bootstrapRoleArns("papaprod"),
      }),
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
    new CfnOutput(this, "DevCfnExecPolicyArn", { value: devCfnExecPolicy.managedPolicyArn });
    new CfnOutput(this, "ProdCfnExecPolicyArn", { value: prodCfnExecPolicy.managedPolicyArn });
  }
}
