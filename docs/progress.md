# Progress and scope

Read this after `AGENTS.md`. It says what is done, what is in work, what is next and what is parked. Update it in the same pull request as your change. Dates are day-month-year.

Last update: 04-12-2026.

## The goal now

The owner will use Papa. himself first, then decide if it is worth a public launch. Work that changes his own use comes first. Work that only a public launch needs waits.

## Done and live on a11-dev

- Workspaces, brands, products, facts, visual references, the owner's own provider keys (encrypted).
- Briefs with "Image only" and "Image with headline", drafts, finals, checks on the picture, approval.
- The real product photo goes to the image model. The headline and the logo are placed by code.
- Research through Parallel. Images through fal.ai.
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
| Members, invites by link, roles (Owner, Admin, Member) | Store and API written. Tests, the Members screen and the invite page are next. Needs migration `0006_org_invites.sql` on a11-dev before merge. |

## Next (changes the owner's own use)

1. MCP tools to upload the product photo and the logo.
2. Campaigns, structured change requests and a refinement round.

## Later (only a public launch needs these)

- Invite emails through Amazon SES. The owner approved it (04-12-2026). It needs the SES production access form sent to AWS. Until then an invite is a link the inviter copies.
- MCP: report a refused tool call as an `isError` tool result on every tool.
- Automatic MCP client registration, proven per client.
- Required MFA for Owner and Admin. 60-second signed links. Fuller Activity. Deletion and recovery. Several finals per brief. Export with uploads.
- Client reviewer as a signed-in role. Access to chosen brands only for a Member. Ownership transfer as its own flow.
- Narrow the CDK bootstrap and the deploy role before a production stage exists.
- Security and code-quality review of the whole codebase.
- A restore from backup, and a real alarm from a real fault, are not yet proven.

## Parked until the owner decides

- Stripe billing, plans and brand limits. Needs the owner's Stripe account.
- The spend cap and usage ledger. Follows billing.
- The production stage.
- Before production and billing go live: remind the owner to move the AWS account to a paid plan. The free plan ends on 21-05-2027 or when its credits end, and the account then closes.

## Out of scope

Buying media. Publishing to ad accounts. Claims invented by Papa. A generic image generator. Any language model run by Papa.

## Facts an agent needs

- The deploy does not change the database. Apply a new file in `services/api/src/db/migrations/` to the stage as the database owner before the code that needs it merges (`docs/deploy.md`).
- a11-dev keeps 1 day of database backups (free plan limit). Production is set to 35 days.
- Run CDK synth and deploy one after the other. Both write to `infra/cdk.out`.
- A second session does the marketing site copy and design. Read its merged pull requests before you change `apps/marketing`.
- The owner approves spend, production deploys and anything sent to another person. He does not write code.
