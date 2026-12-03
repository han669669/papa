# Custom domain

`heypapa.pro` serves the marketing site, `www.heypapa.pro` redirects to it, and `app.heypapa.pro` serves the workspace.

## What CDK owns

- The Route 53 hosted zone (`PapaDnsStack`).
- The DNS validation records for the certificate (`certificateValidationRecords` in `infra/cdk.json`).
- The CloudFront aliases, the alias records, the Cognito callback and sign-out addresses, and API CORS (`PapaStack`, when `-c domainStage=dev` or `-c domainStage=prod` is set). Only one stage can hold the domain at a time.

## One-time manual steps

1. **Registrar.** The owner set the four name servers of the hosted zone at the registrar.
2. **Certificate.** CloudFront reads certificates only from `us-east-1`. An organisation policy blocks CloudFormation in that Region, so CDK cannot make the certificate. The owner approved one manual request (4 December 2026):

   ```bash
   aws acm request-certificate --region us-east-1 --domain-name heypapa.pro \
     --subject-alternative-names www.heypapa.pro app.heypapa.pro --validation-method DNS
   ```

   The certificate id is `certificateId` in `infra/cdk.json`. ACM renews the certificate by itself while the validation records exist.

## Deploy

```bash
cd infra
npx cdk deploy PapaDnsStack                       # validation records
npx cdk deploy PapaDevStack -c domainStage=dev    # after the certificate status is ISSUED
```

Every later deploy of the stage that holds the domain must pass the same `-c domainStage` value, or the aliases are removed.
