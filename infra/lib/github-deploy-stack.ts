import { CfnOutput, CfnParameter, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import type { Construct } from "constructs";

/** Holds the operator address for alarm emails. The stage stacks read it at deploy time. */
export const ALARM_EMAIL_PARAMETER = "/papa/alarm-email";

const GITHUB_ISSUER = "token.actions.githubusercontent.com";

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
    // Isolated CDK bootstrap qualifier so this role cannot assume production deploy roles.
    devRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: [
          this.formatArn({
            service: "iam",
            region: "",
            resource: "role",
            resourceName: "cdk-papadev-*",
          }),
        ],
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
        resources: [
          this.formatArn({
            service: "iam",
            region: "",
            resource: "role",
            resourceName: "cdk-papaprod-*",
          }),
        ],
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
        // Count use before credits. Free plan credits would hide it, and the account closes when they end.
        costTypes: { includeCredit: false, includeRefund: false },
      },
      notificationsWithSubscribers: [notify("ACTUAL", 80), notify("ACTUAL", 100), notify("FORECASTED", 100)],
    });

    new CfnOutput(this, "DevDeployRoleArn", { value: devRole.roleArn });
    new CfnOutput(this, "ProdDeployRoleArn", { value: prodRole.roleArn });
  }
}
