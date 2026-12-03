import { CfnOutput, Fn, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as route53 from "aws-cdk-lib/aws-route53";
import type { Construct } from "constructs";

export interface PapaDnsStackProps extends StackProps {
  zoneName: string;
}

/** Public hosted zone. The registrar must point the domain at this zone's name servers. */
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

export interface PapaCertStackProps extends StackProps {
  hostedZone: route53.IHostedZone;
  domainName: string;
  subjectAlternativeNames: string[];
}

/** CloudFront only accepts certificates from us-east-1, so this stack lives there. */
export class PapaCertStack extends Stack {
  readonly certificate: acm.Certificate;

  constructor(scope: Construct, id: string, props: PapaCertStackProps) {
    super(scope, id, props);
    this.certificate = new acm.Certificate(this, "Certificate", {
      domainName: props.domainName,
      subjectAlternativeNames: props.subjectAlternativeNames,
      validation: acm.CertificateValidation.fromDns(props.hostedZone),
    });
  }
}
