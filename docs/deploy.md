# Deploy

## a11-dev: automatic

A merge to `main` deploys a11-dev. The workflow `.github/workflows/deploy.yml` starts after CI passes on that commit.

1. GitHub proves its identity to AWS (OIDC). There is no stored AWS key.
2. AWS gives a 1-hour session for the dev deploy role. Only the `main` branch of this repository can use the role.
3. The workflow deploys `PapaDevStack`, then publishes the workspace and the marketing site.

The role cannot read customer media and cannot deploy production.

One repository variable is necessary (Settings, Secrets and variables, Actions, Variables):

| Name | Value |
|---|---|
| `PAPA_DEV_DEPLOY_ROLE_ARN` | Output `DevDeployRoleArn` of `PapaGithubDeployStack` |

After a deploy, run the live test: `PAPA_E2E_STACK=PapaDevStack npm run test:e2e:live`.

## Mail

- **Sending:** Papa. sends mail from `han@heypapa.pro` through Amazon SES. `PapaDnsStack` holds the SES identity, its DKIM records and the mail-from subdomain `mail.heypapa.pro`.
- **Receiving:** the owner's one mailbox, `han@heypapa.pro`, is at Purelymail. `PapaDnsStack` holds the records Purelymail asks for (MX, SPF, 3 DKIM, DMARC, ownership, autoconfig, autodiscover). The ownership value is in `infra/cdk.json`; it is a public DNS record, not a secret.
- **DMARC** is Purelymail's record, with policy "reject". SES mail passes it because SES signs with the domain's own DKIM keys.
- `cdk deploy PapaDevStack` also deploys `PapaDnsStack`, so the deploy from `main` removes anything in the DNS stack that `main` does not have. Merge a DNS stack change before you rely on it. Never deploy a11-dev from a branch.
- **Daily check:** the Mail DNS check workflow looks up the mail records each morning and opens an issue if one is missing. Run it by hand from the Actions tab after any DNS change.

## Database changes

The deploy does not change the database. Apply a new file in `services/api/src/db/migrations/` to the stage as the database owner before the code that needs it merges. Each file is additive and safe to run again.

## Production: manual

Production needs the owner's approval each time. It is not deployed from a workflow.

## Alarms, budget and backups

- `PapaDevStack` and `PapaProdStack` hold the alarms: API server errors, function errors and throttles, dead-letter queues, and image jobs that failed, were stopped or passed their 5-minute limit. Each alarm emails the address in the Parameter Store value `/papa/alarm-email`, which CloudFormation reads at deploy time.
- `PapaGithubDeployStack` holds the monthly cost budget. It emails at 80% and 100% of the amount, and when the forecast passes 100%. It also holds `/papa/alarm-email`. Deploy it by hand, before the stage stacks. The first deploy needs `--parameters AlarmEmailAddress=<address>`; a later deploy keeps the stored address. The address is never in the repository or in a GitHub log.
- The database keeps automatic backups with point-in-time restore: 1 day on a11-dev, 35 days on production. The AWS Free account plan refuses more than 1 day, so a longer period on a11-dev needs a paid account plan.
- The AWS account is on the Free account plan. AWS closes a Free plan account when its credits are used up or its end date passes (21 May 2027), whichever is first. Upgrade to a paid plan in Billing and Cost Management before then, and before real customers use Papa.
- A new alarm address must confirm the subscription email from AWS.
