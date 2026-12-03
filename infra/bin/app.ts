import { App, DefaultStackSynthesizer } from "aws-cdk-lib";
import { PapaCertStack, PapaDnsStack } from "../lib/dns-stack.js";
import { PapaGithubDeployStack } from "../lib/github-deploy-stack.js";
import { PapaStack, type PapaDomainProps } from "../lib/papa-stack.js";

const app = new App();
const region = "ap-southeast-2";
const zoneName = "heypapa.pro";

// Which stage serves the custom domain: "dev", "prod", or unset for none.
// Only one stage can hold the CloudFront aliases at a time.
const domainStage = app.node.tryGetContext("domainStage") as "dev" | "prod" | undefined;

const dns = new PapaDnsStack(app, "PapaDnsStack", {
  zoneName,
  env: { region },
  crossRegionReferences: true,
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papadev" }),
});

let domain: PapaDomainProps | undefined;
if (domainStage) {
  const appHost = `app.${zoneName}`;
  const cert = new PapaCertStack(app, "PapaCertStack", {
    hostedZone: dns.hostedZone,
    domainName: zoneName,
    subjectAlternativeNames: [`www.${zoneName}`, appHost],
    env: { region: "us-east-1" },
    crossRegionReferences: true,
    synthesizer: new DefaultStackSynthesizer({ qualifier: "papadev" }),
  });
  domain = { hostedZone: dns.hostedZone, certificate: cert.certificate, apexHost: zoneName, appHost };
}

new PapaStack(app, "PapaDevStack", {
  stage: "dev",
  domain: domainStage === "dev" ? domain : undefined,
  env: { region },
  crossRegionReferences: true,
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papadev" }),
});

new PapaStack(app, "PapaProdStack", {
  stage: "prod",
  domain: domainStage === "prod" ? domain : undefined,
  env: { region },
  crossRegionReferences: true,
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papaprod" }),
});

new PapaGithubDeployStack(app, "PapaGithubDeployStack", {
  repository: {
    owner: "han669669",
    ownerId: 167999031,
    name: "papa",
    id: 1481174537,
  },
  env: { region },
});
