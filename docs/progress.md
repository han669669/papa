# Progress and scope

Read this after `AGENTS.md`. It says what is done, what is in work, what is next and what is parked. Update it in the same pull request as your change. Dates are day-month-year.

Last update: 04-12-2026.

## The goal now

The owner will use Papa. himself first, then decide on a public launch. He wants every item below built (owner, 04-12-2026). Build them one pull request at a time, in the order given.

## Done and live on a11-dev

- Workspaces, brands, products, facts, visual references, the owner's own provider keys (encrypted).
- Briefs with "Image only" and "Image with headline", drafts, finals, checks on the picture, approval.
- The real product photo goes to the image model. The headline and the logo are placed by code.
- Research through Parallel. Images through fal.ai.
- People: invite by link for one email, roles Owner, Admin and Member, one Owner always stays.
- Client review links: approve, ask for changes, or view only. A decision names the picture version seen.
- Downloads: PNG, JPEG, and a ZIP of approved finals.
- MCP server: tools for the workspace, briefs, images, research and downloads.
- Sign-in, the custom domain, the marketing site and the workspace.
- Alarms by email, a monthly budget alert, database backups.
- A merge to `main` deploys a11-dev and publishes both sites. Production is manual and does not exist yet.
- Live end-to-end test: `npm run test:e2e:live`.

## In work

| Item | State |
|---|---|
| Members, invites by link, roles (Owner, Admin, Member) | In review. Migration `0006_org_invites.sql` is applied on a11-dev, with its `removed_at` column on `org_memberships`. People are managed in the browser only; MCP has no tool for it yet. |
| Mail for `heypapa.pro` | The DNS records are deployed and in review, not yet on `main`. Do not deploy from `main` until that pull request merges: the deploy would remove the records. Amazon SES is verified and has production access (AWS, 04-12-2026). The owner's one mailbox is at Purelymail, and its DNS check passes. |

### Resume here (04-12-2026)

1. Members pull request: fixes for the second review round are pushed and deployed to a11-dev. Still to do: read the result of a new `npm run test:e2e:live` run (sign-out now ends the sign-in service's session; this is not proven live), record a verdict for each review finding, then merge when CI, review and the live test are clean.
2. Mail DNS pull request: review found nothing. Confirm CI on the newest commit, merge, then tell the branding session that `main` is safe to deploy.
3. Then build the invite email (item 1 below). One test mail from SES to the owner's mailbox was accepted by SES; the owner has not yet confirmed that it arrived.

## Next, in this order

1. Invite emails through Amazon SES, sent from `han@heypapa.pro`. AWS granted production access (04-12-2026). Build: send on invite create, `ses:SendEmail` for the API Lambda on this identity only, a limit on invites per workspace, and an alarm on bounces and complaints (both promised to AWS in the request). Until it is live, an invite is a link the inviter copies.
2. MCP tools to upload the product photo and the logo.
3. Campaigns, structured change requests and a refinement round.
4. MCP: report a refused tool call as an `isError` tool result on every tool.
5. Automatic MCP client registration, proven per client.
6. Audit gaps: required MFA for Owner and Admin, 60-second signed links, fuller Activity, deletion and recovery, several finals per brief, export with uploads.
7. Client reviewer as a signed-in role. Access to chosen brands only for a Member. Ownership transfer as its own flow.
8. Narrow the CDK bootstrap and the deploy role before a production stage exists.
9. Security and code-quality review of the whole codebase.

Not yet proven: a restore from backup, and a real alarm from a real fault.

## Waits for the owner

- Stripe billing, plans and brand limits. Needs the owner's Stripe account.
- The spend cap and usage ledger. Follows billing.
- The production stage.
- Before production and billing go live: remind the owner to move the AWS account to a paid plan. The free plan ends on 21-05-2027 or when its credits end, and the account then closes.

## Out of scope

Buying media. Publishing to ad accounts. Claims invented by Papa. A generic image generator. Any language model run by Papa.

## Facts an agent needs

- The deploy does not change the database. Apply a new file in `services/api/src/db/migrations/` to the stage as the database owner before the code that needs it merges (`docs/deploy.md`).
- a11-dev keeps 1 day of database backups (free plan limit). Production is set to 35 days.
- The AWS account runs 10 Lambda requests at a time. A page that sends more than 10 reads at once gets a 503 on the extra ones.
- Run CDK synth and deploy one after the other. Both write to `infra/cdk.out`.
- A second session does the marketing site copy and design. Read its merged pull requests before you change `apps/marketing`.
- The owner approves spend, production deploys and anything sent to another person. He does not write code.
