import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";

const GITHUB_ISSUER = "token.actions.githubusercontent.com";

export interface PapaGithubDeployStackProps extends StackProps {
  repository: { owner: string; ownerId: number; name: string; id: number };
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
      description: "GitHub Actions deploy role for Papa a11-dev (develop branch only).",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          [`${GITHUB_ISSUER}:aud`]: "sts.amazonaws.com",
          [`${GITHUB_ISSUER}:sub`]: immutableSubject(props.repository, "ref:refs/heads/develop"),
        },
      }),
    });
    // Isolated CDK bootstrap qualifier so develop workflows cannot assume production deploy roles.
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

    new CfnOutput(this, "DevDeployRoleArn", { value: devRole.roleArn });
    new CfnOutput(this, "ProdDeployRoleArn", { value: prodRole.roleArn });
  }
}
