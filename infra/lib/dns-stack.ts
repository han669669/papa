import { CfnOutput, Fn, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as ses from "aws-cdk-lib/aws-ses";
import type { Construct } from "constructs";

export interface PapaDnsStackProps extends StackProps {
  zoneName: string;
  /** DNS validation CNAMEs for the CloudFront certificate: record name (relative to the zone) to value. */
  certificateValidationRecords?: Record<string, string>;
  /** The TXT value Purelymail gives to prove the domain is ours. It is a public DNS record, not a secret. */
  mailboxOwnershipProof?: string;
  /** Ownership proofs for search tools (Google Search Console, Bing), one TXT value each. */
  siteVerifications?: string[];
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
    // Papa. sends its own mail (invites) from this domain through Amazon SES. The identity adds the SES DKIM
    // records, and the mail-from subdomain keeps the SES SPF and MX records off the domain itself.
    new ses.EmailIdentity(this, "MailIdentity", {
      identity: ses.Identity.publicHostedZone(this.hostedZone),
      mailFromDomain: `mail.${props.zoneName}`,
    });
    // The owner's mailbox on this domain is at Purelymail. These are the records Purelymail asks for.
    // Its DMARC policy is "reject"; SES mail passes it because SES signs with this domain's own DKIM keys.
    const zone = this.hostedZone;
    new route53.MxRecord(this, "MailboxMx", {
      zone,
      values: [{ priority: 10, hostName: "mailserver.purelymail.com." }],
    });
    new route53.TxtRecord(this, "MailboxTxt", {
      zone,
      values: [
        "v=spf1 include:_spf.purelymail.com ~all",
        ...(props.mailboxOwnershipProof ? [props.mailboxOwnershipProof] : []),
        ...(props.siteVerifications ?? []),
      ],
    });
    [1, 2, 3].forEach((n) => {
      new route53.CnameRecord(this, `MailboxDkim${n}`, {
        zone,
        recordName: `purelymail${n}._domainkey`,
        domainName: `key${n}.dkimroot.purelymail.com.`,
      });
    });
    new route53.CnameRecord(this, "MailboxDmarc", { zone, recordName: "_dmarc", domainName: "dmarcroot.purelymail.com." });
    new route53.CnameRecord(this, "MailboxAutoconfig", { zone, recordName: "autoconfig", domainName: "autoconfig.purelymail.com." });
    new route53.SrvRecord(this, "MailboxAutodiscover", {
      zone,
      recordName: "_autodiscover._tcp",
      values: [{ priority: 0, weight: 0, port: 443, hostName: "autodiscover.purelymail.com." }],
    });
    new CfnOutput(this, "HostedZoneId", { value: this.hostedZone.hostedZoneId });
    new CfnOutput(this, "NameServers", {
      value: Fn.join(",", this.hostedZone.hostedZoneNameServers ?? []),
    });
  }
}
