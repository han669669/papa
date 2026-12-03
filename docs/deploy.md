# Deploy

## a11-dev: automatic

A merge to `main` deploys a11-dev. The workflow `.github/workflows/deploy.yml` starts after CI passes on that commit.

1. GitHub proves its identity to AWS (OIDC). There is no stored AWS key.
2. AWS gives a 1-hour session for the dev deploy role. Only the `main` branch of this repository can use the role.
3. The workflow deploys `PapaDevStack`, then publishes the workspace and the marketing site.

The role cannot read customer media and cannot deploy production.

Two repository variables are necessary (Settings, Secrets and variables, Actions, Variables):

| Name | Value |
|---|---|
| `PAPA_DEV_DEPLOY_ROLE_ARN` | Output `DevDeployRoleArn` of `PapaGithubDeployStack` |
| `PAPA_ALARM_EMAIL` | The address that gets alarm emails |

After a deploy, run the live test: `PAPA_E2E_STACK=PapaDevStack npm run test:e2e:live`.

## Production: manual

Production needs the owner's approval each time. It is not deployed from a workflow.

## Alarms, budget and backups

- `PapaDevStack` and `PapaProdStack` hold the alarms: API server errors, function errors and throttles, dead-letter queues, a slow image queue and failed image jobs. Each alarm emails the address in the context value `alarmEmail`. Every deploy by hand must pass `-c alarmEmail=<address>`: a deploy without it removes the email subscription.
- `PapaGithubDeployStack` holds the monthly cost budget. It emails at 80% and 100% of the amount, and when the forecast passes 100%. Deploy it by hand with `-c alarmEmail=<address>`.
- The database keeps daily backups with point-in-time restore: 7 days on a11-dev, 35 days on production.
- A new alarm address must confirm the subscription email from AWS.
