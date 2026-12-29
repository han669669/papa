# Set up Papa.

## First five minutes

1. Read [AGENTS.md](../AGENTS.md) for the rules. Read [progress.md](progress.md) for the current release, open work and owner decisions.
2. From the repository root run `npm run preflight`. You can run it before you install dependencies. A failure means Node or Git needs attention. Warnings show what you need for other tasks.
3. Check the current branch, recent changes, open pull requests and the last dev deployment.

```sh
git status -sb
git log --oneline -20
gh pr list
gh run list --workflow "Deploy a11-dev" --limit 1 --json headSha,status,conclusion,url
```

Match the deployed commit to the progress record. Check the live test result separately. Finish work in flight first.

## Local tools

Use Git, Node.js 22 or later with npm, GitHub CLI (`gh`), AWS CLI v2, and Docker (required when deploying `PixelFunction`'s container image with AWS CDK). Use Node 22.18 or later for the orphan workspace script. Run these commands in a fresh checkout.

```sh
npm ci
npx playwright install --with-deps chromium webkit firefox
npm run preflight
```

Preflight checks the full browser binaries. A machine with only the Chromium headless shell can run the offline Checkout test but shows a Chromium warning.

For `services/pixels`, install Python 3.13 and Tesseract 5.5.1 with English and French language data to match the Lambda image. Create and activate a virtual environment in a POSIX shell.

```sh
python3.13 -m venv .venv
. .venv/bin/activate
python3 -m pip install --only-binary=:all: -r services/pixels/requirements.txt
PYTHONPATH=services/pixels python3 -m unittest discover -s services/pixels/tests
```

## Accounts and access

- **GitHub & code review.** Use `gh auth login` and check the active login with `gh api user --jq .login`. Open PRs as the owner, `han669669`. Qodo reviews pull requests until its trial ends on 09-01-2027, then cubic.dev takes over. Follow [AGENTS.md](../AGENTS.md) section 3, rule 6.
- **AWS.** Use the a11 Startup project in Sydney (`ap-southeast-2`). The agent runs the CLI. Han does not use the console. Use `aws login --remote` or `aws sso login` for a configured SSO profile. Before each live test or deploy, check `aws sts get-caller-identity` privately. Keep the output out of logs and chat. Both `papa-dev-db` and `papa-prod-db` use Aurora Serverless v2 with `MinCapacity: 0` (5-minute auto-pause): a first request after idle can return `DatabaseResumingException` or a transient `503` while the cluster wakes (~15–20s); wait and retry rather than treating it as a regression. Follow [the deployment guide](deploy.md) and the approval rules in AGENTS.md.
- **Mail.** Amazon SES sends from han@heypapa.pro. Only Han reads the Purelymail inbox. For test invitations use `success+<label>@simulator.amazonses.com`. Never invent an address. The dev suites use AgentMail for tests that need real delivery.
- **Stripe.** Han manages live Stripe. The billing test reads `STRIPE_PAPA_SANDBOX_SECRET_KEY` from AWS Secrets Manager. The live dev suite also needs access to `STRIPE_PAPA_SANDBOX_WEBHOOK_SECRET`.

### Where secrets live (never commit values)

| Store | What lives there | Used by |
| --- | --- | --- |
| **AWS Secrets Manager (`ap-southeast-2`)** | Database admin & app credentials, Stripe sandbox/live keys & webhook secrets | Runtime Lambdas, `prod-db-init.mjs`, `e2e-billing.mjs` |
| **AWS SSM Parameter Store** | `/papa/alarm-email`, `/papa/*/billing-gate/*` | CloudWatch alarms, `PlanCheck` & `PlanMail` zero-wake gate |
| **GitHub Actions (OIDC + Variables)** | `PAPA_DEV_DEPLOY_ROLE_ARN`. After the [set-up](production-releases.md#one-time-set-up) also the names of the production roles and the test keys, in protected environments | `Deploy a11-dev`, and the production and live test workflows |
| **Agent harness / local secret store** | GitHub token (`han669669`), `PAPA_E2E_FAL_KEY`, `PAPA_AGENTMAIL_API_KEY`, optional `PAPA_E2E_PARALLEL_KEY` | Opening/merging PRs, `npm run test:e2e:live`, `npm run test:e2e:billing` |

## Environment

Use [the blank template](../.env.example) as a checklist. The scripts read the process environment. Export only the settings you need. Empty strings can override defaults. Keep secrets in a private secret store and inject them at run time.

| Name | Purpose | Source |
| --- | --- | --- |
| `AWS_PROFILE` | Select the AWS sign-in | Local AWS CLI profile |
| `AWS_REGION` | Select Sydney for the CLI, tests and static builds | Shell |
| `PAPA_E2E_STACK` | Select the live stack. Billing accepts only dev. | Shell |
| `PAPA_E2E_FAL_KEY` | Required for the full dev suite, even without images. Bind the fal.ai test key under this name. | Private test secrets |
| `PAPA_AGENTMAIL_API_KEY` | Read dev test mail for both suites | Private test secrets |
| `PAPA_AGENTMAIL_INBOX` | Select the test inbox when the key lists several | Private test settings |
| `PAPA_E2E_PARALLEL_KEY` | Add a real Parallel search | Private test secrets |
| `PAPA_E2E_IMAGES` | Enable paid image steps under AGENTS.md section 3 | One command |
| `PAPA_E2E_COLD_START` | Allow the live cold-start test, on dev only. Ask Han first. | One command |
| `PAPA_E2E_SHORT` | Allow a partial run with missing test keys. Report skipped steps. | One command |
| `PAPA_E2E_ENGINES` | Require the extra browser checks | One command |
| `PAPA_E2E_ENGINES_TRACE` | Enable engine diagnostics. Keep output private. | One command |
| `PAPA_E2E_REPORT` | Override the local report path. Keep it outside Git. | Shell |
| `PAPA_E2E_WEB_URL` | Override the web address for a trusted test build | Shell |
| `PAPA_E2E_ALLOW_PROD` | Production guard for the live test only | One approved command |
| `PAPA_ALLOW_PROD` | Production guard for orphan checks. The production workflow sets it for the websites | One approved command |
| `PAPA_RELEASE_DIR` | Private folder outside Git for saved website releases. Required to publish or go back. | Shell |
| `PAPA_PROD_STACK` | Select the stack for database initialisation. Writes require `--apply`. | Shell |
| `DEBUG`, `PWDEBUG`, `NODE_DEBUG` | Unset all three for billing tests | Shell |
| `VITE_PAPA_API_URL`, `VITE_PAPA_COGNITO_DOMAIN`, `VITE_PAPA_COGNITO_CLIENT_ID` | Build the workspace with the stage API and sign-in settings | Stack outputs via `deploy-static.sh` |
| `PUBLIC_PAPA_WEB_URL`, `PUBLIC_PAPA_API_URL` | Build the marketing site with the stage web and API addresses | Stack outputs via `deploy-static.sh` |

For local contact tests, point `PUBLIC_PAPA_API_URL` at a local mock when building. The default sends to production. The orphan script takes `--stack` and lists work by default. Its `--apply` option deletes confirmed orphans permanently.

## Daily commands

Run one command at a time. Preflight checks sign-in and installed binaries without opening a browser. The live suites create temporary data. Paid image steps are off by default. Use the image command only when section 3 permits it. Check the count, image mode and mail results before you record a pass.

```sh
npm run preflight
npm run check
PAPA_E2E_STACK=PapaDevStack npm run test:e2e:live
PAPA_E2E_STACK=PapaDevStack PAPA_E2E_IMAGES=yes npm run test:e2e:live
PAPA_E2E_STACK=PapaDevStack npm run test:e2e:billing
aws cloudwatch describe-alarms --state-value ALARM --region ap-southeast-2
```

`npm run test:e2e:cold-start` opens the workspace while the dev database sleeps. A live run needs `PAPA_E2E_COLD_START=yes` and Han's yes, takes up to about 35 minutes and needs the dev site left alone. With `-- --replay <report>` it judges a saved report again, offline. Only `passed` (exit 0) is a pass. It needs all three browsers, and the first request, the wake, the answers and the open workspace in that order within two minutes. AWS can show its records later than that. Only the time in the record counts. AWS files the pause and wake messages of the database under the cluster: ask `describe-events` with `--source-type db-cluster`.

The alarm command covers all stacks in Sydney. Check the `PapaProdStack` entries and keep raw output private. For production, get Han's approval first. Set `PAPA_E2E_ALLOW_PROD=yes` for a live test or `PAPA_ALLOW_PROD=yes` for an orphan check. Scope each guard to that command. Release production only with its workflows, see [production-releases.md](production-releases.md).

## Image repair

See the [owner's decision on the six pixel tools](progress.md#decisions-the-owner-made) before you work on label or carton repair.
