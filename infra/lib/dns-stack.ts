import { CfnOutput, Fn, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as route53 from "aws-cdk-lib/aws-route53";
import type { Construct } from "constructs";

export interface PapaDnsStackProps extends StackProps {
  zoneName: string;
}

export class PapaDnsStack extends Stack {
  readonly hostedZone: route53.PublicHostedZone;

  constructor(scope: Construct, id: string, props: PapaDnsStackProps) {
    super(scope, id, props);
    this.hostedZone = new route53.PublicHostedZone(this, "Zone", { zoneName: props.zoneName });
    this.hostedZone.applyRemovalPolicy(RemovalPolicy.RETAIN);
    new CfnOutput(this, "HostedZoneId", { value: this.hostedZone.hostedZoneId });
    new CfnOutput(this, "NameServers", {
      value: Fn.join(",", this.hostedZone.hostedZoneNameServers ?? []),
    });
  }
}
