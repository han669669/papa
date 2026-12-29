# Deploy

## a11-dev: automatic

A merge to `main` deploys a11-dev. The workflow `.github/workflows/deploy.yml` starts after CI passes on that commit.

1. GitHub proves its identity to AWS (OIDC). There is no stored AWS key.
2. AWS gives a 1-hour session for the dev deploy role. Only the `main` branch of this repository can use the role.
3. The workflow deploys `PapaDevStack`, then publishes the workspace and the marketing site. [Release the two websites](static-releases.md) describes the publish, the rollback and page removal. Old versioned files stay.

The role cannot read customer media and cannot deploy production.

To keep idle AWS spend low on `a11-dev`, `PapaDevStack` disables all 7 background EventBridge schedules (live E2E invokes the functions directly), omits the Cognito WAF WebACL and CloudWatch alarms, and closes public self-signup so bots cannot abuse the shared SES identity. `PapaProdStack` keeps all 7 schedules enabled (aligned at `cron(0 * * * ? *)` for `PlanCheck`, `cron(2 * * * ? *)` for `PlanMail`, and `cron(2 18 * * ? *)` for daily maintenance so Aurora shares one warm wake), keeps the WAF WebACL and all 21 CloudWatch alarms active, and keeps public self-signup open.

One repository variable is necessary (Settings, Secrets and variables, Actions, Variables):

| Name | Value |
|---|---|
| `PAPA_DEV_DEPLOY_ROLE_ARN` | Output `DevDeployRoleArn` of `PapaGithubDeployStack` |

After a deploy, run the live test: `PAPA_E2E_STACK=PapaDevStack npm run test:e2e:live`. It buys no image at fal.ai unless `PAPA_E2E_IMAGES=yes` is set; set that only for a change to the image code, the checks or the export, and once before a production deploy, which only the workflow [Live test on a11-dev](production-releases.md#the-proof-of-the-live-test) can prove. With `PAPA_AGENTMAIL_API_KEY` set it reads codes and links from a real test mailbox where it can; with no key, a mailbox that does not answer, or a mail that does not come in 90 seconds, it puts its own code or link in the database for that item. The report's `mail` field says which it was, item by item. The day-3 email of the trial is the one exception: nothing in the database can stand in for it, so with a mailbox the step waits 180 seconds and fails if the mail does not come. One step opens the main screens in WebKit and Firefox as well as Chromium; install them once with `npx playwright install --with-deps webkit firefox`, or the step is left out.

### Stripe sandbox and hosted Portal

Run `PAPA_E2E_STACK=PapaDevStack npm run test:e2e:billing` from the repository root with the dev AWS profile signed in and Playwright Chromium installed (`npx playwright install chromium`). Set `PAPA_AGENTMAIL_API_KEY` and, if the key lists several inboxes, `PAPA_AGENTMAIL_INBOX`. Unset `DEBUG`, `PWDEBUG` and `NODE_DEBUG` to keep sensitive data out of logs. The command requires the dev stack in Sydney and reads `STRIPE_PAPA_SANDBOX_SECRET_KEY` from Secrets Manager. It runs separately so Stripe's hosted forms and email waits do not slow each deploy check.

The suite reads the sandbox default Portal settings, the dev webhook's 16 events and the four monthly USD prices with exclusive SaaS tax. It checks flexible billing on the subscription created by Checkout. These checks compare the sandbox with the expected live settings documented here and in the progress record. The Stripe Dashboard's live email switches still need a manual check.

Chromium buys Team, adds a card to the Wallet and selects it for the subscription when prompted. It checks the refreshed quote and verifies that a stale card confirmation returns HTTP 409 with `payment_method_changed`. It then pays for Agency, cancels and renews.

A second workspace uses a flexible Solo subscription for failed payments because Managed Payments limits card changes to the Portal. Each failed payment must return a safe HTTP 402 response and preserve the invoice, saved plan, Stripe lines and brand limit.

When Stripe refuses to attach issuer-decline fixtures, the suite uses the decline-after-attachment and authentication-required insufficient-funds test cards. For insufficient funds it checks the failed charge reason on the direct card. Stripe can cancel the fallback card's off-session PaymentIntent without creating a charge. The suite then requires a cancelled intent and no successful charge on that card. The separate 3D Secure attempt must return `authentication_required`. [Stripe test cards](https://docs.stripe.com/testing#declined-payments)

The Owner code, plan change and scheduled cancellation must arrive in AgentMail. Test payments do not trigger automatic Stripe receipt emails. The suite checks the paid invoice and charge directly. [Stripe receipts](https://docs.stripe.com/receipts)

Cleanup runs even on failure. It deletes the temporary Owner's empty workspaces, sandbox customers and Cognito user. Stripe cancels subscriptions when it deletes the customer and keeps historical records. A failed check or cleanup returns a non-zero exit code with the affected stage.

## Mail

- **Sending:** Papa. sends mail from `han@heypapa.pro` through Amazon SES. `PapaDnsStack` holds the SES identity, its DKIM records and the mail-from subdomain `mail.heypapa.pro`.
- **Invite emails:** the API function may call `ses:SendEmail` only from `han@heypapa.pro`, only through the stack's configuration set. The set suppresses bounced and complaining addresses and needs TLS. Only the stage that holds the domain (`domainStage`) sends mail. Tests must invite `success+<label>@simulator.amazonses.com`, never a made-up address: a bounce harms the sending record.
- **Receiving:** the owner's one mailbox, `han@heypapa.pro`, is at Purelymail. `PapaDnsStack` holds the records Purelymail asks for (MX, SPF, 3 DKIM, DMARC, ownership, autoconfig, autodiscover). The ownership value is in `infra/cdk.json`; it is a public DNS record, not a secret.
- **DMARC** is Purelymail's record, with policy "reject". SES mail passes it because SES signs with the domain's own DKIM keys.
- `cdk deploy PapaDevStack` also deploys `PapaDnsStack`, so the deploy from `main` removes anything in the DNS stack that `main` does not have. Merge a DNS stack change before you rely on it. Never deploy a11-dev from a branch.
- **Search tools:** the ownership proofs for Google Search Console and Bing Webmaster Tools are TXT values at the root of the domain. They are the list `siteVerifications` in `infra/cdk.json`; add a value there, never in the AWS console.
- **Daily check:** the Mail DNS check workflow looks up the mail records each morning and opens an issue if one is missing. Run it by hand from the Actions tab after any DNS change.

## Database changes

- **a11-dev: automatic.** Put a new file in `services/api/src/db/migrations/` (next number, `NNNN_name.sql`, additive, with its own `BEGIN` and `COMMIT`). The deploy from `main` runs the migration function (`MigrateFunction`, a CDK trigger) before it updates the app functions. It signs in as the owner `postgres` with an IAM token and applies each file that the table `schema_migrations` does not list, in name order, once. A failed file fails the deploy, and CloudFormation rolls the stack back. Read the function's log for the file names it applied.
- **Why a function:** the a11-dev cluster uses Aurora express configuration. It accepts IAM sign-in only, so the owner cannot sign in through the Data API (`PAM authentication failed for user "postgres"`), and the app user `papa_app` cannot change tables. This container cannot reach the cluster directly either.
- **The free plan from Papa.:** `scripts/house-plan.mjs` has the same limit, so it calls `HousePlanFunction`, which signs in as the owner the same way (`services/api/src/db/owner.ts`). a11-dev only.
- **Activity clean-up.** Migration 0043 creates the `papa_audit_prune` login and grants Aurora's `rds_iam` role. Only `ActivityRetentionFunction` gets permission to connect as that user. It uses a short-lived IAM token and needs no stored secret. EventBridge calls it daily. It removes up to 40 batches of 500 expired entries per run. Failed calls go to the alarm topic after retries. The live test checks the schedule and invokes the function using `ActivityRetentionFunctionName`.
- **Baseline:** files up to `0005_share_view_only.sql` were applied by hand before the function existed. Its first run records them without running them.
- **Production: by the workflow only.** The database step of [Release production](production-releases.md) runs `scripts/prod-db-init.mjs` after Han's approval, before the stack changes. It uses `DbAdminSecretArn` via RDS Data API to create the `NOBYPASSRLS` `papa_app` login (password from `ProdAppDbSecret`), apply `rls-init.sql` on a fresh database, apply every unrecorded file in `services/api/src/db/migrations/` in order, and verify runtime access as `papa_app`. Write each migration so that the old API still works with it, because a migration is never taken back.

## Bootstrap and deploy permissions

`PapaGithubDeployStack` defines two least-privilege CloudFormation execution policies (`DevCfnExecPolicy` and `ProdCfnExecPolicy`) and narrows `DevDeployRole` to assume only the four CDK CLI bootstrap roles (`deploy-role`, `file-publishing-role`, `image-publishing-role`, `lookup-role`), never `cfn-exec-role`. `ProdDeployRole` gets the last three only: it changes the stack with an approved change set. The production roles are described in [production-releases.md](production-releases.md). These definitions are not applied to AWS yet (29-12-2026).

Both execution policies allow only the AWS services the stacks deploy and explicitly deny account, billing, and IAM user/access-key escalation, modification of `PapaGithubDeployStack` or `AccountFullAccessRole`, and cross-stage access (`papadev` cannot touch `PapaProdStack` or `/papa/prod/*`; `papaprod` cannot touch `PapaDevStack` or `/papa/dev/*`).

Deploy the policy stack and re-bootstrap each qualifier with its exported policy ARN (replace `<account>` and `<policy-arn>` with the stack outputs; never commit account IDs):

```bash
cd infra
npx cdk deploy PapaGithubDeployStack
npx cdk bootstrap aws://<account>/ap-southeast-2 --qualifier papadev --toolkit-stack-name CDKToolkit-PapaDev --cloudformation-execution-policies <DevCfnExecPolicyArn>
npx cdk bootstrap aws://<account>/ap-southeast-2 --qualifier papaprod --toolkit-stack-name CDKToolkit-PapaProd --cloudformation-execution-policies <ProdCfnExecPolicyArn>
```

## Production

Production changes only through the workflows **Release production** and **Roll back production**, with Han's approval each time. Never run `cdk deploy PapaProdStack`, `prod-db-init.mjs --apply` or a production website publish by hand. The steps, the one-time set-up and the recovery are in [production-releases.md](production-releases.md).

Release the websites again after changing `domainStage` to `prod` so both static sites carry the `heypapa.pro` URLs.

### Owner-only house plans (`org_house_plan`)

Papa. supports free or custom-brand-cap workspaces (the owner's own workspaces, Agency Scale accounts, or customers paying by invoice) through `org_house_plan` (`plan` in `'solo' | 'team' | 'agency'`, optional `brand_limit` > 0). The runtime database role `papa_app` (`NOBYPASSRLS`) has `SELECT`-only access on `org_house_plan`, and no HTTP route, webhook or MCP tool can write it. Every workspace with a house plan stays isolated by `FORCE ROW LEVEL SECURITY`.

- **a11-dev:** use `node scripts/house-plan.mjs --org <uuid> --plan agency --brands <N> --name "<workspace name>" --apply`.
- **Production:** only with the owner's explicit approval, run one RDS Data API transaction against `PapaProdStack`'s `DbClusterArn` using `DbAdminSecretArn` that mirrors `services/api/src/house-plan.ts`: set `app.org_id`, lock the workspace row (`SELECT name, status FROM organisations WHERE id = $1 FOR UPDATE`), verify exact workspace name, `status = 'active'`, no active Stripe subscription in `org_billing`, and no unexpired Checkout in `org_billing_setup`, upsert `org_house_plan (org_id, plan, brand_limit)` with `ended_at = NULL`, clear `read_only_since` / retention fields on `org_billing`, and insert the matching `audit_events` row (`action = 'billing.house_plan_set'`, `target_type = 'organisation'`). To revoke a house plan, set `ended_at = now()` (keep the row so no free trial can follow) and log `billing.house_plan_removed`. Never commit personal emails or workspace IDs to the repository.

## Alarms, budget and backups

- `PapaProdStack` holds the 21 CloudWatch alarms: API server errors, function errors and throttles, dead-letter queues, and image jobs that failed, were stopped or passed their 5-minute limit (`PapaDevStack` omits the alarms to save fixed monthly fees while keeping `AlarmTopic`). Each alarm emails the address in the Parameter Store value `/papa/alarm-email`, which CloudFormation reads at deploy time.
- **What wakes the database.** Search the log groups of the API and the other functions for `db_wake`. The words are listed in `services/api/src/db/wake-log.ts`. Several requests can meet the same wake, so count the first line of each wake, not every line. A line means that the request found the database asleep or still waking. Activity clean-up, migrations and the house plan connect another way and write no such line.
- `PapaGithubDeployStack` holds the monthly cost budget. It emails at 80% and 100% of the amount, and when the forecast passes 100%. It also holds `/papa/alarm-email`. Deploy it by hand, before the stage stacks. The first deploy needs `--parameters AlarmEmailAddress=<address>`; a later deploy keeps the stored address. The address is never in the repository or in a GitHub log.
- The database keeps automatic backups with point-in-time restore: 1 day on a11-dev, 35 days on production. The 1-day limit on a11-dev came from the Free account plan. The paid plan allows more; a change needs the owner's yes.
- The AWS account is on a paid plan since 04-12-2026. AWS credits pay the bill first. When the credits are used up, AWS charges the card. The account no longer closes when the credits end.
- The AWS project has a spend limit (owner, 05-12-2026). Keep its "Pause idle resources" and "Pause top cost drivers" controls off: on 05-12-2026 "Pause idle resources" stopped the a11-dev database. A stopped database does not wake on a request. Sign-in and the workspace fail, and the live test fails with `InvalidResourceStateException ... in stopped state`. This is not a code bug. Start it again with `aws rds start-db-cluster --db-cluster-identifier papa-dev-db` (about 5 minutes).
- "Stop new resource launches" stays on. About 7 days before the limit, AWS blocks new resources, so a deploy that adds a resource can fail late in a month. Check the spend limit first, then ask the owner.
- A new alarm address must confirm the subscription email from AWS.
