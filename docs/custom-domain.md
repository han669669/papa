# Custom domain

`heypapa.pro` serves the marketing site, `www.heypapa.pro` redirects to it, and `app.heypapa.pro` serves the workspace.

## What CDK owns

- The Route 53 hosted zone (`PapaDnsStack`).
- The DNS validation records for the certificate (`certificateValidationRecords` in `infra/cdk.json`).
- The CloudFront aliases, the alias records, the Cognito callback and sign-out addresses, and API CORS (`PapaStack`). `domainStage` in `infra/cdk.json` names the stage that holds the domain. It is `dev` now. Only one stage can hold the domain at a time.

## One-time manual steps

1. **Registrar.** The owner set the four name servers of the hosted zone at the registrar.
2. **Certificate.** CloudFront reads certificates only from `us-east-1`. An organisation policy blocks CloudFormation in that Region, so CDK cannot make the certificate. The owner approved one manual request (4 December 2026):

   ```bash
   aws acm request-certificate --region us-east-1 --domain-name heypapa.pro \
     --subject-alternative-names www.heypapa.pro app.heypapa.pro --validation-method DNS
   ```

   The certificate id is `certificateId` in `infra/cdk.json`. ACM renews the certificate by itself while the validation records exist.

## Deploy

- **`a11-dev`:** Never run `cdk deploy` locally against `a11-dev`. Merge the change to `main` and let the `Deploy a11-dev` workflow deploy `PapaDnsStack`, `PapaDevStack`, and both static sites (see `AGENTS.md` section 3).
- **Moving the domain to production (owner approval required):** Change `domainStage` in `infra/cdk.json` to `prod`, merge to `main` so `Deploy a11-dev` releases the dev aliases, then deploy `PapaProdStack` manually per `docs/deploy.md`.
