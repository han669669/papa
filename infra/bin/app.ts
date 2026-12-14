import { App, DefaultStackSynthesizer } from "aws-cdk-lib";
import { PapaDnsStack } from "../lib/dns-stack.js";
import { PapaGithubDeployStack } from "../lib/github-deploy-stack.js";
import { PapaStack, type PapaDomainProps } from "../lib/papa-stack.js";

const app = new App();
const region = "ap-southeast-2";
const zoneName = "heypapa.pro";

// Which stage serves the custom domain: "dev", "prod", or unset for none.
// Only one stage can hold the CloudFront aliases at a time.
const domainStage = app.node.tryGetContext("domainStage") as "dev" | "prod" | undefined;

// The CloudFront certificate lives in us-east-1. An organisation policy blocks CloudFormation there,
// so it was requested once by hand (docs/custom-domain.md). CDK owns its DNS validation records.
const certificateId = app.node.tryGetContext("certificateId") as string | undefined;
// Regional ACM certificate in ap-southeast-2 for the API Gateway custom domain (api.heypapa.pro).
const apiCertificateId = app.node.tryGetContext("apiCertificateId") as string | undefined;
// ACM certificate in us-east-1 for the Cognito custom domain (auth.heypapa.pro).
const authCertificateId = app.node.tryGetContext("authCertificateId") as string | undefined;

const dns = new PapaDnsStack(app, "PapaDnsStack", {
  zoneName,
  certificateValidationRecords: app.node.tryGetContext("certificateValidationRecords") as Record<string, string> | undefined,
  mailboxOwnershipProof: app.node.tryGetContext("mailboxOwnershipProof") as string | undefined,
  // A `-c` override arrives as one string; the file gives a list.
  siteVerifications: [(app.node.tryGetContext("siteVerifications") ?? []) as string | string[]].flat(),
  env: { region },
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papadev" }),
});

const domain: PapaDomainProps | undefined =
  domainStage && certificateId
    ? {
        hostedZone: dns.hostedZone,
        certificateId,
        apexHost: zoneName,
        appHost: `app.${zoneName}`,
        ...(apiCertificateId ? { apiHost: `api.${zoneName}`, apiCertificateId } : {}),
        ...(authCertificateId ? { authHost: `auth.${zoneName}`, authCertificateId } : {}),
      }
    : undefined;

new PapaStack(app, "PapaDevStack", {
  stage: "dev",
  domain: domainStage === "dev" ? domain : undefined,
  // The mail identity is in PapaDnsStack; both stages send through SES independently of web domain cutover.
  mail: { domain: zoneName, fromAddress: `han@${zoneName}` },
  env: { region },
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papadev" }),
});

new PapaStack(app, "PapaProdStack", {
  stage: "prod",
  // Sign-up is closed on production until launch. Set it to true in the pull request that opens paid plans,
  // with `PAID_PLANS_OPEN` on the site.
  signUpOpen: false,
  domain: domainStage === "prod" ? domain : undefined,
  mail: { domain: zoneName, fromAddress: `han@${zoneName}` },
  env: { region },
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papaprod" }),
});

new PapaGithubDeployStack(app, "PapaGithubDeployStack", {
  repository: {
    owner: "han669669",
    ownerId: 167999031,
    name: "papa",
    id: 1481174537,
  },
  monthlyBudgetUsd: 25,
  env: { region },
});
