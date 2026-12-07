# Progress and scope

Read this after `AGENTS.md`. It says what is done, what is in work, what is next and what is parked. Update it in the same pull request as your change. Dates are day-month-year.

Last update: 07-12-2026.

## The goal now

The owner will use Papa. himself first, then decide on a public launch. He wants every item below built (owner, 04-12-2026). Build them one pull request at a time, in the order given.

## Done and live on a11-dev

- Workspaces, brands, products, facts, visual references, the owner's own provider keys (encrypted).
- Briefs with "Image only" and "Image with headline", drafts, finals, checks on the picture, approval.
- The real product photo goes to the image model. The headline and the logo are placed by code.
- Research through Parallel. Images through fal.ai.
- Client review links: approve, ask for changes, or view only. A decision names the picture version seen.
- People: invites by link (one use, one confirmed email address, 7 days), roles Owner, Admin and Member, one Owner always. Live test 23 of 23 on 06-12-2026 (PR #63, PR #64). People are managed in the browser only; MCP has no tool for it yet.
- Invite emails: an invite is emailed from `han@heypapa.pro` through Amazon SES; the link is also shown once to copy. 20 invites a workspace in any 24 hours. Bounced and complaining addresses are suppressed, with alarms at a 5% bounce rate and a 0.25% complaint rate. Proven on 06-12-2026 (PR #65): the live test's invite was sent by the deployed app to the Amazon SES test mailbox (23 of 23 steps, run without the provider keys). Delivery to a real inbox is proven: one test mail in the invite layout went to `han@heypapa.pro`, and the owner confirmed on 06-12-2026 that it arrived in the inbox, not in spam.
- Uploads from an AI: `visual_reference_create` answers a 5-minute upload address, the AI sends the file with one PUT, then calls `visual_reference_verify`. The check runs on a private copy that the upload address cannot write to, reads the real bytes, and decides an image once. Full live test 42 of 42 on 06-12-2026 (PR #66), with `PAPA_E2E_FAL_KEY` and `PAPA_E2E_PARALLEL_KEY` set; without them only 23 steps run and no image is made.
- The words of a HEADLINE ad sit above a tall product: the pixel step tries the area from 15% to 42% of the height, then a shorter one that ends at 33%, and refuses the words only if both fail. Proven on 06-12-2026 (PR #69): the full live test passed 42 of 42 three times in a row, with no draft made twice.
- Campaigns: a campaign groups the briefs for one product in one market (Singapore, Australia, United Kingdom, United States or another). A brief can sit in an active campaign; an archived campaign keeps its briefs and takes no new one. Browser API, MCP tools (`campaign_list`, `campaign_create`, `campaign_update`) and the "New brief" form. The database keeps a campaign and its briefs in one workspace, brand and product. The market is recorded only: no claim rule reads it yet. Proven on 06-12-2026 (PR #70): the full live test passed 43 of 43 with the keys.
- Structured change requests: "Ask for changes" takes points. Each names one of eight kinds (composition, lighting, colour, product accuracy, typography, headline, brand fit, creative direction) and may carry a note. It works in the workspace, on the client review link and over MCP (`creative_set_approval` with `changes`, `change_requests_list`, `change_request_resolve`). Each point keeps who asked, the image version seen and its state (open, done, dismissed), and is in Activity and in the workspace download. Proven on 07-12-2026 (PR #71): the full live test passed 44 of 44 with the keys.
- Refinement round: a draft with an image gets one round. A person or their AI gives the revised scene, headline or subline for that one ad and names the open change requests it answers (they are marked done); Papa. makes the image again and rewrites nothing itself. The image before the round is kept and shown as Before and After. A second round is refused (`refinement_used`) until billing exists. No decision lands on an ad while its new image is being made. The final takes the approved draft's revised words. Browser API (`POST /creatives/:id/refine`, `GET /creatives/:id/media?version=previous`), MCP (`creative_refine`, house rules needed) and the workspace form. The image call uses the workspace's own fal key. Proven on 07-12-2026 (PR #72): the full live test passed 45 of 45 with the keys. Known gap: the client review page still shows the brief's headline as text under a refined ad.
- MCP refusals: a refused tool call answers a tool result with `isError`, the reason as text, and `structuredContent` `{ error, message }` where `error` is `forbidden`, `invalid_arguments`, `refused` or `unavailable` (a provider or storage outage; the call can be repeated). A JSON-RPC error is kept for the protocol: a bad request, an unknown method, an unknown tool. A bad argument names the argument where one argument is at fault, and never repeats the value sent. A fault that throws stays an HTTP 500, so the API alarm still sees it. Proven on 07-12-2026 (PR #73): the full live test passed 45 of 45 with the keys.
- Automatic MCP client registration, the mechanism (the proof inside each real app is a separate item, in work below): an AI app registers itself by the https link of its own client document (OAuth Client ID Metadata Documents in Cognito). Papa. accepts only the links in `MCP_CLIENT_LINKS` (`infra/lib/papa-stack.ts`): Claude Code, Claude, Visual Studio Code and Visual Studio Code Insiders. Open dynamic registration stays off. The token carries the link as its client, so an Owner connects the app in Settings as before. The sign-in page is Cognito managed login (the classic page refuses a link). A token is issued for the connector address, and Papa. refuses a token issued for another address. An app that sends no workspace lands in the one workspace of that person that connected it; with none or more than one it is refused. Proven on 07-12-2026 (PRs #74 and #75): the full live test passed 46 of 46 with the keys, with the Claude Code link. The first deploy of #74 failed and rolled back on the name of the resource server; #75 fixed it. The other three links are proven by script on a throwaway user pool (sign-in, token for the connector address, refresh), not on a11-dev and not inside the apps.
- MFA for Owner and Admin, with recovery codes: Since PR #86 (live on a11-dev, live test 49 of 49 on 07-12-2026) the app is asked at the sensitive moment (see In work for the acts). Before PR #86, an Owner or Admin with no authenticator app was refused in every workspace route and in MCP (`mfa_required`), and the web app showed the set-up screen at sign-up. A Member is not asked. The user pool keeps MFA optional; the API reads the person's own setting (`services/api/src/auth/mfa.ts`). Set-up ends with 10 one-time recovery codes, shown once; only their hashes are stored (`mfa_recovery_codes`). A person who lost the phone types the email and one code at `/recover` (no sign-in): the app is switched off, the other codes end, the password is still needed, and an Owner or Admin sets up a new app before a workspace opens. 5 tries an hour for one address; each use is in Activity. An Owner or Admin with the app on and no code left is refused (`recovery_codes_required`) until they make new ones in the web app. A warm API instance may keep a "yes" for up to a minute; with no code left it reads the setting again, so a recovery holds at once on every instance (PR #78). Proven on 07-12-2026 (PRs #77 and #78): the full live test passed 48 of 48 on a11-dev with the keys.
- Downloads: PNG, JPEG, and a ZIP of approved finals.
- MCP server: tools for the workspace, briefs, images, research and downloads.
- Sign-in, the custom domain, the marketing site and the workspace.
- Alarms by email, a monthly budget alert, database backups.
- A merge to `main` deploys a11-dev and publishes both sites. Production is manual and does not exist yet.
- Live end-to-end test: `npm run test:e2e:live`.

## In work

| Item | State |
|---|---|
| Sign-in layer for AI apps, and proof inside the real apps | Live on a11-dev (PR #81, live test 49 of 49 on 07-12-2026). Papa. is now the sign-in service an AI app sees (`services/api/src/auth/oauth.ts`): it checks the app against `MCP_APPS` (`infra/lib/papa-stack.ts`) and the app's own return address, sends the person to Cognito, and returns with the issuer (RFC 9207 `iss`), which Cognito does not send and ChatGPT and Devin need. The list holds Claude Code, Claude, Visual Studio Code, Visual Studio Code Insiders, ChatGPT and Devin. The live test proves the layer by script: sign-in with the issuer on the way back, refresh, Owner connect and revoke, and the ChatGPT and Devin links reach the sign-in page. Not proven inside any real app: that waits for han (a few clicks in each app), after the approval screen below and MFA at the sensitive moment are live. Next: for each app on the site (Claude desktop, web and Code; ChatGPT web and desktop; Grok; Devin desktop and web) record works, needs a change, or cannot; propose to remove the logo of an app that cannot work. Grok is unknown: its documents do not say how it names itself. The marketing site still names four apps; han chose to leave it until each is proven (07-12-2026). The connector names only Papa. as its sign-in service, so an app that follows the connector no longer goes straight to Cognito. The Cognito resources of that older path (`MCP_CLIENT_LINKS`) stay as a way back and are removed once one real app has connected through the layer. The sign-in page has the Cognito default style; a Papa. style is not built. |
| Approval screen for an AI app | Live on a11-dev (PR #85, live test 49 of 49 on 07-12-2026, with Not now and Allow played in a real browser). Not proven inside a real AI app. A person adds only the Papa. address in the AI app. `/oauth/authorize` sends the browser to the web app (`/connect`, `apps/web/src/components/ConnectApp.tsx`), where an Owner or Admin picks Read only or Full access and allows the app, or says Not now (the app gets `access_denied` with `iss`). `POST /v1/orgs/:orgId/agent-grants/approve` names the app from the sealed request, never from the body. A Member cannot allow an app. An app works in one workspace per person (its token names no workspace), so allowing it in a second workspace is refused (`app_in_other_workspace`) until it is disconnected in the first; a workspace switcher for AI apps is with the People work. Settings, Connected AI no longer has a client link box; it lists the connected apps by name (`aiAppName` in `packages/domain`). The live test plays the screen in a real browser. han asked for this on 07-12-2026: a customer must not paste a client link. |
| MFA at the sensitive moment | Live on a11-dev (PR #86, live test 49 of 49 on 07-12-2026; han chose this on 07-12-2026: MFA at sign-up costs sign-ups). Still open: the fix for a stolen password with no app yet. A new workspace opens with no set-up. An Owner or Admin with no authenticator app is refused only the sensitive acts (`requireSecondStep` in `services/api/src/app.ts`): store or remove a provider key, allow an AI app, invite a person, change a role, remove another person, delete the workspace; and every call an AI app makes for them. Disconnecting an AI app and leaving a workspace stay open. In Settings the key and invite forms give way to one row, "Add app", so nobody types a key first (`GET /v1/mfa/recovery-codes` answers `on`). The set-up screen has "Not now". Known limit, for a later pull request: a thief with the password of a person who has no app yet can add their own app. Options put to han: an email "an authenticator app was added" (no cost to the person), or a code from the inbox before an app can be added. |

## Next, in this order

1. Audit gaps: 60-second signed links, fuller Activity, deletion and recovery, several finals per brief, export with uploads.
2. Client reviewer as a signed-in role. Access to chosen brands only for a Member. Ownership transfer as its own flow.
3. Narrow the CDK bootstrap and the deploy role before a production stage exists.
4. Security and code-quality review of the whole codebase. It includes same-workspace foreign keys (`(org_id, id)`) on the older tenant tables; campaigns have them, and elsewhere the store checks and the row rules keep a link inside one workspace. It also includes a separate function for the lost-phone route, so the main API function does not hold `AdminSetUserMFAPreference`.

Open decisions and follow-ups:

- An Owner or Admin with no phone and no recovery code left stays locked out. The owner does not want to be the recovery desk (07-12-2026). Propose a rule to him (for example a reset by another Owner of the same workspace) before you build one.
- When the brand list fails to load, the workspace shows sample data with no error. Older than the MFA change.
- Production launch: the connector gets a short address on `heypapa.pro` (han, 07-12-2026). On a11-dev it is the API Gateway address.

Not yet proven: a restore from backup, and a real alarm from a real fault.

## Waits for the owner

- Stripe billing, plans and brand limits. Needs the owner's Stripe account.
- The spend cap and usage ledger. Follows billing.
- The production stage.

## Out of scope

Buying media. Publishing to ad accounts. Claims invented by Papa. A generic image generator. Any language model run by Papa.

## Facts an agent needs

- The deploy from `main` applies new files in `services/api/src/db/migrations/` to a11-dev (`docs/deploy.md`). Production is by hand.
- Never deploy a11-dev from a branch. Only the workflow deploys, from `main`.
- a11-dev keeps 1 day of database backups. Production is set to 35 days.
- The AWS account runs 1,000 Lambda requests at a time (AWS raised the limit, 06-12-2026).
- Sign-in rules live in two places. Cognito holds the password and the authenticator app; Papa. holds the role rule and the recovery codes. The web app's everyday token cannot change sign-in settings: only the set-up screen asks for the scope `aws.cognito.signin.user.admin`. An MCP client never gets it.
- An AI app that follows the connector signs in through Papa., not straight through Cognito (the older Cognito resources stay until one real app has connected through the layer). Each app on the list is a public client of its own in the user pool, so a token says which app it is; the API turns that client back into the app's link, which is what an Owner connects. Papa. stores nothing for a sign-in: the two values it hands out are sealed with the stage's KMS key and work once. Probe on a11-dev (07-12-2026): a normal pool client gets `aud` = the connector only when `resource` is sent, and a client with no managed-login style shows "Login pages unavailable".
- A rule that can lock a person out ships, in the same pull request, with a way back that needs no person at Papa (for MFA: recovery codes). The owner must never be the one who judges a recovery request. A case with no way back (no phone and no code left) stays locked and is listed under open decisions.
- An answer kept in memory is kept per warm Lambda instance. A change made through one instance is not seen by the others, so a rule that must hold at once reads a shared fact (a database row) and not only the memory of one instance. Unit tests with one app object do not show this; use two app objects on one store.
- Live test: the image and research steps run only with `PAPA_E2E_FAL_KEY` and `PAPA_E2E_PARALLEL_KEY` set (49 steps with both, 30 with none). A failed request in the browser is judged by its response, not by the console line; a refusal that a step expects is named in the script.
- The live test's Owner sets up an authenticator app in the run. A new live-test sign-in of the Owner must give a code (`fillHostedUi` does this).
- Code review is cubic (cubic.dev). It reviews each pull request by itself. Public repositories have 80,000 lines a month.
- cubic's free plan does not review a pull request that a bot opens. Devin opens pull requests under the owner's GitHub account (Devin setting "Pull request author: User", owner, 06-12-2026). If a pull request shows a bot as its author, open a new one under the owner's account.
- If cubic does not start by itself, comment `@cubic-dev-ai review this pull request` on the pull request.
- Mail: Amazon SES sends from `han@heypapa.pro` with production access. The owner's one mailbox is at Purelymail.
- Run CDK synth and deploy one after the other. Both write to `infra/cdk.out`.
- A second session does the marketing site copy and design. Read its merged pull requests before you change `apps/marketing`.
- The owner approves spend, production deploys and anything sent to another person. He does not write code.
