# Custom domain

`heypapa.pro` serves the marketing site, `www.heypapa.pro` redirects to it, `app.heypapa.pro` serves the workspace, `api.heypapa.pro` serves the API and MCP connector (`https://api.heypapa.pro/mcp`), and `auth.heypapa.pro` serves Cognito sign-in on production.

## What CDK owns

- The Route 53 hosted zone (`PapaDnsStack`).
- The DNS validation records for all three ACM certificates (`certificateValidationRecords` in `infra/cdk.json`).
- The CloudFront aliases, API Gateway custom domain (`api.heypapa.pro`), Cognito custom domain (`auth.heypapa.pro`), Route 53 alias records, Cognito callback and sign-out addresses, MCP OAuth resource server identifier, and API CORS (`PapaStack`). `domainStage` in `infra/cdk.json` names the stage that holds the domain. It is `prod` now. Only one stage can hold the domain at a time.

## One-time manual steps

1. **Registrar.** The owner set the four name servers of the hosted zone at the registrar.
2. **Certificates.** CloudFront and Cognito custom domains read certificates only from `us-east-1` (where an organisation policy blocks CloudFormation), and `ProdCfnExecPolicy` grants read-only ACM access, so all three certificates were requested once by hand with owner approval (`heypapa.pro`/`www`/`app` on 4 December 2026; `api.heypapa.pro` and `auth.heypapa.pro` on 14 December 2026):

   ```bash
   aws acm request-certificate --region us-east-1 --domain-name heypapa.pro \
     --subject-alternative-names www.heypapa.pro app.heypapa.pro --validation-method DNS
   aws acm request-certificate --region ap-southeast-2 --domain-name api.heypapa.pro \
     --validation-method DNS
   aws acm request-certificate --region us-east-1 --domain-name auth.heypapa.pro \
     --validation-method DNS
   ```

   The certificate ids are `certificateId` (`us-east-1`), `apiCertificateId` (`ap-southeast-2`), and `authCertificateId` (`us-east-1`) in `infra/cdk.json`. ACM renews all three certificates by itself while the validation records exist.

## Deploy

- **`a11-dev`:** Never run `cdk deploy` locally against `a11-dev`. Merge the change to `main` and let the `Deploy a11-dev` workflow deploy `PapaDnsStack`, `PapaDevStack`, and both static sites (see `AGENTS.md` section 3).
- **Moving the domain to production (owner approval required):** Change `domainStage` in `infra/cdk.json` to `prod`, merge to `main` so `Deploy a11-dev` releases the dev aliases and writes any new ACM validation CNAMEs in `PapaDnsStack`, then release production with its workflow ([production-releases.md](production-releases.md)). The preview stops when a public address would be removed or replaced, so plan such a move with the owner first.
- **Switching Cognito from the prefix domain to `auth.heypapa.pro`:** Cognito allows one prefix domain and one custom domain on the same User Pool at the same time, so CloudFormation creates `auth.heypapa.pro` while `papa-prod-a11studio` stays live and removes the prefix during cleanup (preserving rollback safety). Wait for the `auth.heypapa.pro` ACM certificate in `us-east-1` to reach `ISSUED` after `PapaDnsStack` deploys, then release `everything` with the workflow ([production-releases.md](production-releases.md)) so the web app builds with `VITE_PAPA_COGNITO_DOMAIN=https://auth.heypapa.pro`.
