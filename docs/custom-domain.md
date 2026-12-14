# Custom domain

`heypapa.pro` serves the marketing site, `www.heypapa.pro` redirects to it, `app.heypapa.pro` serves the workspace, and `api.heypapa.pro` serves the API and MCP connector (`https://api.heypapa.pro/mcp`).

## What CDK owns

- The Route 53 hosted zone (`PapaDnsStack`).
- The DNS validation records for both ACM certificates (`certificateValidationRecords` in `infra/cdk.json`).
- The CloudFront aliases, API Gateway custom domain (`api.heypapa.pro`), Route 53 alias records, Cognito callback and sign-out addresses, MCP OAuth resource server identifier, and API CORS (`PapaStack`). `domainStage` in `infra/cdk.json` names the stage that holds the domain. It is `prod` now. Only one stage can hold the domain at a time.

## One-time manual steps

1. **Registrar.** The owner set the four name servers of the hosted zone at the registrar.
2. **Certificates.** CloudFront reads certificates only from `us-east-1` (where an organisation policy blocks CloudFormation), and `ProdCfnExecPolicy` grants read-only ACM access, so both certificates were requested once by hand with owner approval (`heypapa.pro`/`www`/`app` on 4 December 2026; `api.heypapa.pro` on 14 December 2026):

   ```bash
   aws acm request-certificate --region us-east-1 --domain-name heypapa.pro \
     --subject-alternative-names www.heypapa.pro app.heypapa.pro --validation-method DNS
   aws acm request-certificate --region ap-southeast-2 --domain-name api.heypapa.pro \
     --validation-method DNS
   ```

   The certificate ids are `certificateId` (`us-east-1`) and `apiCertificateId` (`ap-southeast-2`) in `infra/cdk.json`. ACM renews both certificates by itself while the validation records exist.

## Deploy

- **`a11-dev`:** Never run `cdk deploy` locally against `a11-dev`. Merge the change to `main` and let the `Deploy a11-dev` workflow deploy `PapaDnsStack`, `PapaDevStack`, and both static sites (see `AGENTS.md` section 3).
- **Moving the domain to production (owner approval required):** Change `domainStage` in `infra/cdk.json` to `prod`, merge to `main` so `Deploy a11-dev` releases the dev aliases, then deploy `PapaProdStack` manually per `docs/deploy.md`.
