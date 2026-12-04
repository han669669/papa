import { CfnOutput, Fn, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as ses from "aws-cdk-lib/aws-ses";
import type { Construct } from "constructs";

export interface PapaDnsStackProps extends StackProps {
  zoneName: string;
  /** DNS validation CNAMEs for the CloudFront certificate: record name (relative to the zone) to value. */
  certificateValidationRecords?: Record<string, string>;
}

/** Public hosted zone. The registrar must point the domain at this zone's name servers. */
export class PapaDnsStack extends Stack {
  readonly hostedZone: route53.PublicHostedZone;

  constructor(scope: Construct, id: string, props: PapaDnsStackProps) {
    super(scope, id, props);
    this.hostedZone = new route53.PublicHostedZone(this, "Zone", { zoneName: props.zoneName });
    this.hostedZone.applyRemovalPolicy(RemovalPolicy.RETAIN);
    Object.entries(props.certificateValidationRecords ?? {}).forEach(([recordName, domainName], index) => {
      new route53.CnameRecord(this, `CertValidation${index}`, { zone: this.hostedZone, recordName, domainName });
    });
    // Papa. sends its own mail (invites) from this domain. The identity adds the DKIM records to the zone,
    // and the mail-from subdomain makes SPF pass for the domain itself, so DMARC passes on both.
    // DMARC starts at "none": the owner's own mailbox on this domain is not set up yet, and a stricter policy could lose its mail.
    new ses.EmailIdentity(this, "MailIdentity", {
      identity: ses.Identity.publicHostedZone(this.hostedZone),
      mailFromDomain: `mail.${props.zoneName}`,
    });
    new route53.TxtRecord(this, "Dmarc", {
      zone: this.hostedZone,
      recordName: "_dmarc",
      values: ["v=DMARC1; p=none"],
    });
    new CfnOutput(this, "HostedZoneId", { value: this.hostedZone.hostedZoneId });
    new CfnOutput(this, "NameServers", {
      value: Fn.join(",", this.hostedZone.hostedZoneNameServers ?? []),
    });
  }
}
