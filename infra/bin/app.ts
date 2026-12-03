import { App, DefaultStackSynthesizer } from "aws-cdk-lib";
import { PapaStack } from "../lib/papa-stack.js";
import { PapaDnsStack } from "../lib/dns-stack.js";
import { PapaGithubDeployStack } from "../lib/github-deploy-stack.js";

const app = new App();
const region = "ap-southeast-2";

new PapaStack(app, "PapaDevStack", {
  stage: "dev",
  env: { region },
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papadev" }),
});

new PapaStack(app, "PapaProdStack", {
  stage: "prod",
  env: { region },
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papaprod" }),
});

new PapaDnsStack(app, "PapaDnsStack", {
  zoneName: "heypapa.pro",
  env: { region },
  synthesizer: new DefaultStackSynthesizer({ qualifier: "papadev" }),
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
