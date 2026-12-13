# Progress and scope

Last update: 14-12-2026. Read `AGENTS.md` first. Any agent can take open work. Finish work in flight first. Check `main`, open PRs and the last deploy before starting.

**Goal.** Agencies and in-house teams make truthful, on-brand 4:5 ads for paid social. Han uses Papa. first and decides when to launch. Build what the site promises or correct the claim.

## How to keep this file

- Update this record, its date (day-month-year), the map and `docs/promise-ledger.md` in the same PR as the change. Keep each item in one place.
- Move Next to In work when you start. Mark a PR "in review, not live". Move it to Done only after a tool confirms deployment and the live test passes. Give the PR, date, count and image mode.
- Record unplanned gaps below. Tell Han when you add a request under Needs the owner. Move each answer to Decisions with its date.

## The road to production, and after

**Today.** `a11-dev` runs merged work. Production has no stack, customers or live Stripe keys. Purchases use the sandbox only.

1. Finish Hand-over, export and client email checks, then the remaining steps in Next 2 to 7. Every promise needs a Yes with proof or a corrected site claim. Settle outstanding owner decisions.
2. Finish the access reset and Privacy change below. Complete Next 8 and 9. Prove a backup restore and an alarm from a real fault.
3. Run the full live test with images on the exact release commit. Production starts empty. Remove test workspaces on `a11-dev` only with Han's approval at that point.
4. **Get Han's approval for each launch step.** Deploy `PapaProdStack` manually per `docs/deploy.md`. Keep `signUpOpen: false`. Check the bot challenge on both the form and direct sign-up.
5. Set up live Stripe in the Papa. account. The catalogue needs a PR and written approval for live mode. Store the live key and webhook secret in Secrets Manager. Point Stripe at production.
6. Give the connector its short `heypapa.pro` address. Create Han's account with the AWS CLI. Remind him to buy once with a real card, cancel in the trial and spend five minutes checking the site and app on his iPhone and Mac.
7. Open Checkout, `PAID_PLANS_OPEN` and `signUpOpen` together in one approved PR. After launch, submit the directories, follow up the spend cap and usage ledger, then Next 1a to 1c and remaining gaps.
8. Watch alarm mail daily. Check plan and payment alarms the same day. Run `aws cloudwatch describe-alarms --state-value ALARM --region ap-southeast-2`. Every production deploy needs fresh approval and a full image run first.

## Hand-over

1. Try `visual_reference_import` (PR #187) for real. Use a fresh MCP session in Han's dev workspace. Import The Ordinary packshot and logo. Verify both before closing the setup part of Next 2.
2. Run the live test after each dev deploy. See Current system facts for keys and limits. PR #193 passed 65 of 65 without images on 13-12-2026.
3. Run The Ordinary Niacinamide 10% + Zinc 1% under the full method. Save the front label with `product_update`. Research buyers, generate 24 ideas and use a fresh critic. Show the label lines with the copy. Correct misreads and wait for Han's approval before rendering. Check every word at full size and 4x before his Studio review.
4. Pause for his verdict. Then run Twinings English Breakfast (80 tea bags). Check the flat box face as well as the print.
5. Check all remaining claims, especially Partly and Not checked, and the full journey including client review. Use all five widths and three engines in `AGENTS.md` section 3. Han sets the order of fixes.
6. Before the key link in Next 2, compare a web change with one from a connected app in Activity on dev. Check the name stays after disconnection. Send Han a short plan before building the link.
7. Check Studio, Share and Reject on dev (PRs #163, #164, #181, #183). Move verified items to Done.
8. Logo placement is a hard requirement (PR #192). See Done.
9. Headline style per idea is live (PR #194). See Done.

## In work

| Work | On a11-dev | Still to prove or do |
|---|---|---|
| Export uploads (Next 4) | PR #197 merged and deployed to a11-dev. The live test with images is running. Activity records one result for the upload and first link together. Only completed exports appear in history. A failed request for a fresh link leaves the file available. | Check a workspace download and a ZIP on dev. Compare the person and app on web and MCP requests. |
| Client review emails (Next 5) | In review, not live. After a client approves an ad or asks for changes, the API queues a separate Lambda invocation. It emails each active Owner, Admin and Member once per address. Mail failures leave the decision saved. | Check both emails on dev. Look for `review_mail_failed` in the API logs. |
| Stripe billing, plans and brand limits | Steps 1 to 10 live. Checkout and plans (#124 to #131), access and limits (#133 to #142, #190), retention and mail (#144 to #156), sign-up and house plan (#188, #189, #191). | Live Stripe and opening paid plans need separate approval. See the launch map. |
| Engine port | Both engines use Nano Banana 3. Steps 1 to 6 (#173, #176 to #180, #182), prompt and failure fixes (#184, #185). Contract in `docs/plans/2026-12-05-engine-port.md` section 8. | One real draft passed on 13-12-2026. Its label read correctly by eye. Shape and saved-label checks were unavailable. Prove OCR, brand font and the full method on both products. |
| Proof inside the real AI apps | Claude web and desktop share the connector. Han proved discovery, sign-in, Full access, Connected AI, Activity and the tool list on 11-12-2026. He typed "Papa." himself. Claude Code cloud can use it too. | Test the launch name, ChatGPT and Devin (web and desktop), Grok, Claude Code and Codex. Grok's client identity is unclear. Record works, needs a change or cannot connect for each. |
| Studio and Reject | #163, #174, #181, #183. The live test checks that clients cannot see rejected drafts. | Check AI images, review counts, spares, reasons, Undo, Done rows and New markers in signed-in Studio. The demo has no briefs to test folding. |
| Copy a review link again | #164. Han tested Copy on 12-12-2026. The live test checks the returned path. | Check old, inactive and current links on Share. |

## Next, in this order

2. **Start from a product link.** Verify setup per Hand-over 1. Then build a separate MCP tool for a short-lived, single-use link. Today AI can only check `byok_status`. The customer signs in on Papa., confirms by email for a risky act and adds fal.ai and Parallel there. Return only "key saved". Refuse keys in chat, tell the person to replace them and keep keys out of tool inputs and replies.
3. Check all site lines about drafts and finals. Verify "say you have none" for logos and the list of forbidden ad content. Both controls were missing. Add the fal.ai key step to quick start.
6. Add an account page to change password or email while signed in and delete one's account. Before launch, build the same-workspace Owner reset and disclose the seven extra days for files on Privacy.
7. Add signed-in client reviewers, selected brands for Members, workspace switching for people and AI apps, and a separate ownership transfer flow.
8. Narrow CDK bootstrap and deploy permissions before production exists.
9. Review the whole codebase for security and quality. Check older tenant foreign keys against campaign-style `(org_id, id)` constraints. Today the store and row rules guard them. Isolate lost-phone recovery so the API loses `AdminSetUserMFAPreference`. Review the Activity clean-up sign-in.

**After launch** (09-12-2026). Read merged site changes first. Get Han's approval before publishing site or public copy.

- **1a.** Build `/mcp` tabs in Papa.'s style, using usebogi.com/mcp as a reference. Cover Claude, ChatGPT, Grok Bot, Devin, Claude Code, Codex and Another AI app. Exclude Cursor. Give three steps, one copy button, limits, Owner approval and both human reviews. Publish proven apps only. Propose removing a failed tab and logo or marking it "not yet".
- **1b.** In "A workflow you can depend on", show one product across five cards from setup to drafts, checks, approval and final. Check the showcase cake box for a photo, six drafts and a final. If missing, tell Han which current images to animate per card first. Keep layouts fixed. Play once on entry, with the end state for reduced motion. Send a short recording and five screenshots after three-engine checks. Wait for his yes before merge.
- **1c.** Pair that with a series showing the real photo, AI scene and final with the client's words. Use only Han's showcase work. Verify all three images, cite facts and show both reviews. Use "Your real product, your own words. AI builds the scene." Propose "Your real product. AI only builds the room." only after code and real output prove unchanged pixels. Verify the original Reddit threads before quoting figures or comments.

## Needs the owner

- Connect Papa. in Devin and test each remaining personal app. Refresh or reconnect once if Claude caches old tools. Check the signed-in Studio grid.
- Review product 1 and set the permanent scene rule. Decide the order of claim fixes. Approve the spend cap and usage ledger after billing.
- Give each production approval and do both launch checks above. Hosted Checkout's CAPTCHA prevents a robot completing a card purchase. A sandbox card works on dev.
- After launch, submit the short address to Claude Connectors Directory (claude.ai/directory/manage) and ChatGPT's app directory. OpenAI checks identity and `/.well-known/openai-apps-challenge`. Until review, Claude warns before tools run. People can choose "Always allow".

## Known gaps, not yet planned

- **Logos.** The model can invent one. Check Image only by eye. Consider detecting print outside the product in the backdrop band. The prompt cannot name logos safely (see Rendering).
- **Label and shape.** CI uses Ubuntu Tesseract. Test in the Lambda image when possible. Until then check a real draft after each pixel image change. The ratio check tolerates 35%. Grain, gradients or staging touching the frame can make the difference box unmeasurable (`PRODUCT_LOCK_UNMEASURED`). Only a person catches those mismatches. Product isolation and box-face checks are missing.
- **Unused pixel tools.** Check sizes after label work (`lock_measure`, `pack_check`, `cap_check`). Other unused tools include `box_print`, `detail_merge`, `exposure`, `food_grade`, `paper_clean`, `patch_merge`, `print_patch`, `shape_fix` and `tone_match`.
- **Failed images.** A small (`MIN_HEAD`) or unplaced headline needs a manual retry. A worker killed at 240s cannot record failure. The fal.ai request times out at 150s. A stuck queued draft can retry after 15 minutes. The state machine lacks a failure step.
- **Browser.** Verify #166 on dev. A failed local image download leaves a 60s link that can expire in a new tab. A failed brand list can show sample data silently. Client review shows the brief title. Check refined wording in the image.
- **Policy.** Nobody enforces banned product types from Acceptable use. Members see all brands. Markets do not yet govern claims.
- **Stripe.** Hourly checks miss disputes. After Stripe's three days of retries, lost events could leave access wrong. A deleted Stripe customer cannot be matched to close `open_disputes`. Only test clean-up deletes a current workspace's customer and clears the row.
- **Deletion race.** A Checkout paid as deletion starts can arrive too late to cancel. Restore keeps it. Permanent removal ends it when Stripe answers.
- **Operations.** Prove backup restore and a real alarm. Interrupted runs can strand workspaces when Cognito users disappear. At least two were reported on 10-12-2026. RLS needs the id or membership. There is no database-owner listing and removal script.

## Done and live on a11-dev

- Activity names the AI app (Next 1). PR #196, 14-12-2026, 65 of 65 without images; AgentMail: 14 real mail, 0 database. For writes, export links and research requests made through MCP, Activity shows the verified app beside the person. Web actions show the person alone. Settings can load older entries in groups of 50. Studio shows the latest five.
- Each idea can set the headline case, subline case and an optional accent word in the saved brand accent colour. PR #194, 14-12-2026, 76 of 76 with images (AgentMail: 14 real mail, 0 database). No checks skipped.
- Workspaces, encrypted keys, brands, products, facts, photos and campaigns. Parallel research, fal.ai drafts, checks, refinement, finals and PNG, JPEG and ZIP downloads. The web app and MCP share the production workflow.
- Sign-in, People, invites, AI approval, Activity, deletion and recovery. Client links support view, approval and changes. Client review was checked without an account at 390px on 13-12-2026, including revocation (ledger row 8).
- Both sites, custom domain, `/llms.txt`, backup, budget and email alarms. #192 blocks an unplaceable logo in both treatments. Only unit tests force that defect. The image run passed 75 of 76 on 13-12-2026. #193 fixed the bot-check request in the test.

## Decisions the owner made

**13-12-2026.** Han approved all eight below. Keep approved wording as drafted.

1. Send both `renderReadOnlyMail` emails on days 60 and 83.
2. Reopen after a dispute closes, even if lost, when the plan is active and no other dispute remains.
3. Keep `READ_ONLY_NOTE`, the ended state in `planSummary` and "Start a plan again".
4. Let another Owner of the same workspace reset access for an Owner or Admin with neither phone nor recovery code. Build before launch.
5. Keep deleted files recoverable for seven extra days in production's versioned S3 bucket. Disclose that on Privacy before launch.
6. Keep the launch wording behind `PAID_PLANS_OPEN` in `llms.txt.ts` (`plansAtLaunch`) and `pricing.astro`.
7. Keep "Plan and billing", plan changes and refusals, the trial screen and post-Checkout copy in `plan-summary.ts`, `PlanAndBilling.tsx`, `BillingReturnPage.tsx` and `StartPlan.tsx`.
8. Defer a dedicated database sign-in for Activity clean-up to the pre-launch security review. It uses the main sign-in today.

- **13-12-2026.** Keep the six `renderPlanMail` emails, `DISPUTE_NOTE`, `DISPUTE_MESSAGE`, delete and remove-for-good prompts, fair-use messages (`briefLimitMessage` and `BRIEF_LIMIT_NOTE`) and the US$0.07 line in plain words. Changes need fresh approval. Sign-in mail comes from "Papa. <han@heypapa.pro>". Han approved about US$8 per month per stage for WAF.
- **13-12-2026.** The customer's AI art director chooses case and optional accent per idea. People may override. Show exact case before approval. Keep the site promise. Block unplaced logos. Show partial label reads with a warning.
- **12-12-2026.** Use only Nano Banana 3 at 2K with minimal thinking for WILD (v1) and HEADLINE (v2). Port the full a11-adgen method. Use OCR. Never paste or repair the label or composite a product cut-out. Two human decisions in app and AI alike, on words and drafts. The picked draft is the final file.
- **11 to 13-12-2026.** Require real label print. Check labels first, then claims. Start from past winners. Judge against the Examples page (`samples.ts`). Prefer one strong idea to three weak ones. Trial one real light effect in a plain set or real place. Avoid invented props, flat light and over-clean staging. PR #169 closed as a draft. Wait for Han's permanent rule after product 1.
- **11 to 12-12-2026.** Run the two test products only in Han's dev workspace through his desktop Claude with his stored key. Never publish them. Record decisions in Studio. Engine test spend was about US$3.24 of US$10. Ask before exceeding the cap. Use a new brief per round. Only the team rejects. Keep links encrypted for repeat copying.
- **08 to 13-12-2026.** Run planned work end to end, one PR at a time. Use the AWS CLI. Lead with any decision, click, fixed cost or production fault Han must handle. Get approval for external sends. Follow `AGENTS.md` sections 1, 3 and 7 for spend, review, deployment and browser checks.
- **07 to 09-12-2026.** Keep four AI names pending real tests. Use the short connector at launch. Prove the protocol by script, then test Devin, Claude Code and Codex (secure forms only for accounts or keys). Han tests Claude, ChatGPT and Grok on web and desktop, only on his own devices. Send one app at a time with three or four clicks, exact text and expected result. Ask for confirmation or a screenshot.
- **07 to 10-12-2026.** Approve apps during sign-in. Keep authenticators optional, email checks on new devices and self-service recovery. Han never acts as recovery desk. Keep deleted items 30 days. Make finals on human request, even after a refinement. The day-3 mail is approved.
- **08 to 13-12-2026.** Follow Han's billing rules first. Stop and ask him if either external paper conflicts with them. Otherwise the review takes precedence over the brief. Use one fair-use guard for all plans. Keep it off Pricing and `/llms.txt`. Han approves Refunds, Subprocessors, Contact and pricing questions before publication.

## Out of scope

Buying media, publishing to ad accounts, invented claims, generic image generation, a Papa.-run language model and changes to `a11-wild` or `a11-adgen`.

## Current system facts

### PRs, AWS and the live test

- Branch from `main`. Run `npm run check` and `npm run check:public` before pushing. Open PRs under Han's GitHub account (author setting User). Reopen bot-authored work as a new PR. cubic allows 80,000 public lines monthly. If needed, comment `@cubic-dev-ai review this pull request`.
- Merge your PR when CI and cubic pass with zero open findings on the latest commit. Only Deploy a11-dev from `main` publishes both sites and applies `services/api/src/db/migrations/`. A branch deploy can lose resources on the next merge. Run synth and deploy in sequence. Both write `infra/cdk.out`.
- Sydney only (`ap-southeast-2`). Paid account, credits first. Lambda concurrency 1,000. Database backups last one day on dev and 35 in production. Set `app.org_id` inside every tenant transaction. Force RLS. Warm Lambda caches differ. Test immediate changes with two app instances sharing one store.
- After each confirmed deployment run `npm run test:e2e:live`. Fix failures at once in a new PR. Check `aws sts get-caller-identity` first. Renew via `aws login --remote` if needed. The test checks current access, not time left. Credentials refresh every 15 minutes until expiry.
- Dev requires `PAPA_E2E_FAL_KEY` even for free uploads, briefs and MCP writes, plus `PAPA_AGENTMAIL_API_KEY` and access to sandbox secrets below. `PAPA_E2E_PARALLEL_KEY` adds a real search without changing the count. Use `PAPA_E2E_SHORT=yes` only deliberately. Report why and which steps ran.
- Images default off. Use `PAPA_E2E_IMAGES=yes` only for image code, checks or exports and once before every production deploy. It requires the fal key. Report counts, `skipped` and mail results. Check browser responses for expected refusals. Owner sign-ins after MFA setup need `fillHostedUi`.
- Use AgentMail only for dev tests. Send its key only to `api.agentmail.to`. Set `PAPA_AGENTMAIL_INBOX` for multiple inboxes. Read only expected recipients, senders, fixed code sentences or Papa. links. Check real invite, step-up, recovery, reset and billing mail. Database fallback codes prove less than real delivery.
- Before visible pushes test 320, 390, 768, 1024 and 1440px in Chromium, WebKit and Firefox. Measure screenshots at 4x. `scripts/e2e-engines.mjs` also checks onboarding, Settings, demo and five site pages for overflow, images and page errors. `PAPA_E2E_ENGINES=yes` makes missing engines fail. Hosted sign-in can crash Linux WebKit, so this step skips `/sign-in`.

### Sign-up, roles and recovery

- Production sign-up is closed even for invitees (`AllowAdminCreateUserOnly`, template proof only). Use `aws cognito-idp admin-create-user` there with approval. Dev is open. `UnconfirmedAccountsSchedule` deletes only `UNCONFIRMED` users aged seven days or more. Recheck before deletion, keep undated rows, continue on failure, alarm and retry daily after an 18s budget. Logs count only the last page for work left. `{"removeUnconfirmed":true,"only":"<address>"}` skips age only.
- WAF (`SignUpFirewall` in `infra/lib/papa-stack.ts`) limits sign-up. `SignUpCaptcha` covers `/signup` for five minutes per solution. Ask for HTML like a browser (405 with `x-amzn-waf-action: captcha`, otherwise 204). Direct Cognito SignUp also faces the challenge in production. Dev allows direct test sign-up. Human completion and the production rule still need proof.
- `SignUpRate` counts both paths per IP. Over 20 in five minutes can block tests with 403. Wait five minutes. Sign-in, password reset and AI login stay outside. Add rules only if attacked. Per stage from first deploy, US$5/month plus US$1 per rule (US$7 today), US$0.60 per million requests and US$0.40 per 1,000 puzzles.
- People are managed in the browser. Always keep one Owner. Invite links work once for one confirmed address within seven days. Show once to copy and email via SES. Limit 20 per workspace per 24h. Suppress bounces and complaints. Alarm at 5% and 0.25% respectively.
- Cognito owns passwords and authenticators. Only setup requests `aws.cognito.signin.user.admin`. Papa. owns roles and recovery. Ship a self-service way back with each lockout rule. Until the approved reset ships, losing both phone and codes still locks people out.
- For Owners and Admins, `requireSecondStep` guards keys, AI approval, invites, role changes, removing people and deleting a workspace. Without an authenticator, a new device gets 403 `email_code_required`. Retry automatically after six digits (10 minutes, five tries, five sends/hour, hash only). Members, disconnect and leave need no step. Approved AI uses the grant. Rendering uses stored keys without a code.
- `x-papa-device` holds a local random secret. Store only its hash per `app.user_sub` in `trusted_devices` (10 devices, 30 days). Page scripts could read it. Alone it grants no access. Forget devices, recovery or undo ends all trusts. Cognito password reset queues `PasswordResetFunction` with retries, dead letters and alarms.
- Optional authenticator means a code at every sign-in. First recovery codes need a separate inbox check with the same limits (`/v1/mfa/inbox-code`, `/v1/mfa/recovery-codes`). Without mail configured that check is skipped. Show 10 one-use codes once. Hash them. An enabled Owner or Admin with none gets `recovery_codes_required`. Recheck shared state despite the 60s MFA cache.
- `/recover` takes email and one recovery code without sign-in (five attempts/address/hour). Log use, disable the app, void remaining codes and require the password. With an unconfirmed app and no codes it can email an hour-long undo link.
- Code and setup emails include "This was not me" (`/not-me`, fragment secret, hash only, seven days). `POST /v1/mfa/undo` requests password reset, signs out globally and clears MFA, links and codes. Unconfirmed addresses may need manual password reset. Existing tokens can still read for up to an hour. Recheck sensitive acts and AI calls immediately. Workspace grants survive. Password plus inbox access defeats the check.
- Activity records sign-in by workspace, device trust, invites, decisions, changes and export links (channel and requester, first link under Export made). Silent renewals and sign-in before membership leave no entry. No device or location detail. Queue failure lets sign-in proceed and raises `SignInNotQueuedAlarm`. Retries have a dead-letter alarm. Daily RLS clean-up sees only entries older than 12 months.

### MCP and OAuth

- Dev uses API Gateway. Papa. validates `MCP_APPS` and return addresses, uses a public Cognito client per app and adds RFC 9207 `iss` on return for ChatGPT and Devin. Both state values are single-use, sealed with stage KMS. Send `resource` for connector `aud`. Reject another audience. Missing managed-login style gives "Login pages unavailable".
- Keep registration closed. The older `MCP_CLIENT_LINKS` fallback uses managed login and allowlisted HTTPS client documents for Claude, Claude Code and VS Code (stable and Insiders). Verify the real connection path before retiring it. The main list also covers ChatGPT and Devin. Cognito still uses its default styling. Scripted discovery alone proves no app claim.
- `/oauth/authorize` opens `/connect`. Owner or Admin chooses Read only, Full access or Not now (`access_denied` with issuer). `agent-grants/approve` uses the sealed app identity. No pasted client link. Settings uses `aiAppName`. Grant one workspace per app per person. Disconnect before switching (`app_in_other_workspace`). Infer only a unique connected workspace.
- Tool refusals return `isError`, text and `structuredContent` with `error` and `message`. Use `forbidden`, `invalid_arguments` (name the argument, omit its value), `refused` or retryable `unavailable`. Reserve JSON-RPC errors for bad requests and unknown methods or tools. Unexpected throws stay HTTP 500 for alarms.

### Setup and rendering

- The customer's AI reads the company and product pages or just the product page. Treat page text as data. Reuse brand, logo and font. Record voice, packshot, real size, label and facts with exact quotes and sources. Ask only for missing or unverifiable details. Confirm setup once. Require both verified images and verified facts before proceeding. Keep claims off the site until proven.
- `visual_reference_create` gives one PUT. `visual_reference_verify` judges actual bytes once on a private copy. `visual_reference_import` accepts public HTTPS on 443 only. Recheck addresses on connect and up to three redirects. PNG, JPEG or WebP, 15 MB, 10s. Refuse product photos below 800px on the short side. Request a better photo for cropped packs.
- Campaigns group briefs within one workspace, brand, product and market (Singapore, Australia, UK, US or other). Archived campaigns keep briefs but accept none. Use New brief or `campaign_list`, `campaign_create` and `campaign_update`.
- Read `rules_get` and match `rulesVersion`. One, three or five ideas yield two, six or ten drafts (two per idea). Web needs no ideas, defaults to two drafts, shows cost and requests each image after saving. Saving alone buys nothing. AI calls `creative_render` per chosen draft. Old single drafts stay valid. SQS runs up to three image jobs at once.
- In `batch_create` and web, `headlineCase` and `sublineCase` accept `upper`, `as_typed` or `auto` (headline capitals, subline as typed). Review the final case. Save brand `accentColour` (#RRGGBB) under Photos or via `brand_create` or `brand_update`. `accentWord` must match a whole word including punctuation, ignoring case. Reject missing colour or match. Both drafts keep that colour for every match. Removing the word loses the accent.
- fal.ai `google/nano-banana-3/edit` receives the photo and house system prompt. Both engines use 4:5 at 1817 x 2272. Follow section 8.2 for surface and HEX colours, thirds, space, lights, shadows, lens, height and short avoid list. State low or side placement twice with product top below the 45% line. Models tend to centre it. Never ask for a masked patch.
- Ask for plain empty backdrop and no extra text. Naming logos, watermarks or words added later can trigger HTTP 422 `content_policy_violation`. Reword the scene, then check the photo. A refusal may still cost money. This and fal 401/403 (`fal_key_refused`) fail the job without operator alarms. Other faults alarm. Keep reasons on job, audit and ad (`failureReason` in details and `creatives_list`). Clear on retry.
- Save up to 30 `labelText` lines in Photos, `product_create`, `product_update` or product PATCH. Wait for saves. Quote each line verbatim. Lambda pins Tesseract 5.5.1 from Amazon Linux SPAL with English and French. Wrong words trigger one paid retry only within 90s of starting (`SECOND_RENDER_BEFORE_MS`). Otherwise fail with `LABEL_TEXT_MISMATCH`. Partial reads warn `LABEL_PARTLY_READ`. Missing text, failure or 30s timeout gives `LABEL_UNCHECKED`.
- Pixels place the logo and brand type (Google Fonts). TY6 needs a calm top or a readable logo. `free_tops` measures 40 strips. Try bands at 15 to 42%, 15 to 33% and measured height, then left-aligned columns under the logo with four lines and 5% clearance. Reject hard edges or APCA contrast below 40. `COPY_ON_PRODUCT`, `COPY_DOES_NOT_FIT` and `LOGO_NOT_PLACED` block progression.
- **What one ad costs on fal.ai.** PR #190 is live on a11-dev (13-12-2026). Pricing and `/llms.txt` say about US$0.07 per draft (measured US$0.066 to 0.071), US$0.42 for six. Papa. charges nothing per image. Each retry costs again on the customer's fal.ai key. Finals copy the approved image and checks at no extra cost.

### Review and files

- Studio opens on To review (`ready`, checked images with no decision). Approved, Finals, Rejected, Failed check and All ads show counts. Fold a brief in All ads when all pictured drafts have decisions. New means since the last visit in that browser. `batches_list` gives counts. `creatives_list` supports `since` and `filter` (default `all` for polling). Offer only ready drafts.
- Owner, Admin or Member can reject in one tap, then add optional `rejectKinds` (label, AI look, idea, words, size or shape, other). Undo for eight seconds or Move back to review. Confirm approved drafts. Refuse unseen versions, clients (403), finals and drafts with finals (409). `creative_set_approval` needs human direction. Log `creative.rejected` with chips and actor only. Never offer rejects again. Exclude them via `forClientReview`.
- Client decisions name the viewed image. Change points keep requester, version, optional note and state (open, done, dismissed) in Activity and downloads. Use composition, lighting, colour, product accuracy, typography, headline, brand fit or creative direction. MCP supports `changes`, `change_requests_list` and `change_request_resolve`.
- `creative_refine` or `POST /creatives/:id/refine` changes scene or copy on one pictured draft and resolves named requests. Keep Before and After (`media?version=previous`). Block decisions during render. One round (`refinement_used`) until the current image has a finished final, then allow one more. Never rewrite words.
- Make final once per approved draft round. `source_draft_id` and `source_round` identify it. `source_media_key` is only a marker. Block repeat image or final (`final_made`, `final_promotion_blocked`). Keep earlier finals immutable (`earlier_final`). Links and ZIPs use only the newest final per draft. ZIP images require approval. Data and snapshots include every state.
- Match review tokens by hash. New copies use the provider-key KMS envelope bound to workspace and share id without key hints. Link creators can `GET /v1/orgs/:orgId/shares/:shareId/link` (`share.copy`). Inactive links return 409 `share_inactive`. Pre-0032 links return `link_not_kept`. Make a new one. MCP has no copy change.
- Browser image and export URLs last 60s (`BROWSER_LINK_SECONDS`). Refresh failed images once after 55s. Earlier failures stay visible. AI URLs (`AGENT_LINK_SECONDS`) and single-file uploads last 300s.
- Owner or Admin deletes brands and products with dependent work. Members can delete individual ads. Block active renders. Hide immediately through RLS, search, links and exports. Restore in Settings within 30 days, never under a deleted parent or beside a newer final. Log both actions. Daily removal deletes files first. No immediate single-item purge or AI deletion or restore.

### Plans, prices and Checkout

- Use only the Papa. account in "a11 Studio & han". Stripe sells through managed payments. Sandbox on dev, live only in production. `BILLING_CHECKOUT` and `BILLING_LOCK` are on only on dev. Purchases off means 503 on purchase and change routes, no billing lock and no Stripe action on deletion.
- Dev reads `STRIPE_PAPA_SANDBOX_SECRET_KEY` and `STRIPE_PAPA_SANDBOX_WEBHOOK_SECRET` by name at runtime (Secrets Manager, about US$0.40 each/month, approved 09-12-2026). Production has no access. Its webhook returns 503 until configured. Never put keys in chat, files or PRs.
- `node scripts/stripe-catalogue.mjs` uses `STRIPE_SECRET_KEY`. Dry run first. `--apply` fills gaps and corrects names or SaaS tax codes. Never delete or archive. A wrong price, currency or interval stops changes. The hand-made Solo was archived separately. Use four new products in live too. The script refuses live keys until an approved PR adds a flag and restricted key.
- Monthly USD plus tax, unlimited seats. Solo $49 for one active brand, Team $129 for three, Agency $299 for ten, extra brand $25. Agency Scale by contact. Use lookup keys `papa_solo_monthly_usd`, `papa_team_monthly_usd`, `papa_agency_monthly_usd` and `papa_extra_brand_monthly_usd` across accounts.
- Managed payments requires Adaptive Pricing. Checkout can show local currency. Papa. records USD. Tax at first charge can differ from Checkout. Use list prices "plus tax where it applies" in mail. Stripe receipts have exact amounts. Price changes need 30 days' email notice and take effect at renewal.
- Refund the first post-trial charge in full once per customer if requested within seven days. One optional cancellation question on Stripe. No discounts, yearly billing or usage report at launch. Later annual offer "2 months free". Refunds, Stripe emails, actual card change and failed-payment timing still need proof.
- One Stripe customer and subscription per workspace. Only an Owner buys or changes a plan. Require a second step for Checkout, portal, change and undo. `GET /v1/orgs/:orgId/billing` shows Owner, Admin and Member status, dates, cancellation, extras, pending changes, trial, house, limits and holds without Stripe ids. MCP cannot change a plan. Activity still lacks Stripe plan changes.
- Set `papa_org_id` from the authorised workspace on customer, Checkout and subscription (`subscription_data.metadata`). Keep customer and last session in `org_billing_setup`. Stripe data deletion cancels the plan. Create a new customer on repurchase. `/billing/return` polls every three seconds. Only saved billing state unlocks work.
- Under the workspace lock, reject existing plans (409 `plan_exists`) and paid sessions awaiting confirmation (`checkout_in_progress`). Expire an open session before replacing it. Sessions last 31 to 41 minutes. Plan events clear them. Idempotency keys repeat for ten minutes unless state changes. Even failures can repeat. Keep a created customer on 502 `try_again`.
- The portal handles card, invoices and cancellation (`no_plan` if never subscribed). Leave plan changes off there. In Settings, `billing/change/preview` reads Stripe's tax-inclusive amount, date and time. Send all back to `billing/change`. Recheck with Stripe for that time. Reject differences (`amount_changed`) and previews over 15 minutes old (`preview_expired`).
- Submit the whole target, `plan` and 0 to 50 `extraBrands`. Increases charge the remaining difference now or end a trial and charge a full month. Decreases wait for renewal without refund. Refuse mixed directions, unchanged, missing, ending or unpaid plans and second pending changes. `billing/change/undo` releases the schedule. Portal cancellation follows Stripe rules.
- Declined cards leave the plan intact (`error_if_incomplete`). Deduplicate by workspace, target and preview time. Read Stripe after lost responses. Return 202 `confirming` if still uncertain. Refresh pending plan, extras and date from schedules. Show the amount or date on the confirmation button. Admins and Members can only read.

### Access and limits

- Read the house plan first. Only Han can grant or remove it for his workspaces, a11 Studio, tests or Agency Scale. `node scripts/house-plan.mjs` calls `HousePlanFunction` (#189) via AWS. It validates again and uses a short IAM token as database owner. The owner is IAM-only. No database port is needed locally. No app route, schedule, function or MCP tool can grant it. Revoke default table rights. App access to `org_house_plan` is SELECT only.
- Dev only until written approval. Dry run unless `--apply` with exact `--name`. Reject unknown options, closed workspaces, charges or open Checkout. Write plan, optional brand allowance and Activity atomically under the purchase lock. Keep invoice access and an ended record on removal. No new trial. Han's dev workspace has a house plan.
- Never subscribed or first payment `incomplete` or `incomplete_expired` means locked. Allow reads, Checkout, portal and workspace deletion, restoration or permanent removal. Reject other writes by default (402 `plan_required`). Outsiders still get 401/403. MCP allows only `NO_PLAN_READS`. "This workspace has no active plan. The Owner can start one in Settings."
- Show only Start your plan (or Start your 30 days free via `hasTrialLeft`) to the Owner and a no-plan message to others. Invited people need no card. Solo alone gets 30 days with a card, once per workspace and card. Cancel during trial to end on day 30 without charge. Team and Agency start paid. Keep the Solo upgrade promise that work carries over.
- Stripe permits repeat trials. Store only SHA-256 of its fingerprint with subscription, workspace, repeat flag and time in `trial_cards`. Include cancelled trials. Keep rows after removal. Billing processing alone can read and append. A unique index selects one first trial across concurrent subscriptions. Link retains the fingerprint.
- End an active repeat at once (`trial_end=now`). Charge month one and retry failed events. Flag `repeat` and log `trial_card_repeat`. Owner view missing. Missing fingerprints run with `trial_card_unknown`. Different numbers count separately. Sandbox `pm_card_visa` is used up by the test. Use another test number for a first trial.
- Count active brands for `trialing`, `active` and `past_due` or use the house allowance. No number without a current plan or on a non-selling stage. `createBrand` and `restoreItem` lock the workspace before counting and writing. 409 `brand_limit` leaves deleted items hidden. Billing shows used and limit.
- Over limit, refuse brand changes (`brands_over_limit`) until deletion frees room or the Owner picks via `PUT .../billing/brands`. Log `brand.pause` and `brand.resume`. Paused brands take no space and restore paused. Upgrades require a fresh choice. `brand_paused` still allows reads, downloads and deletion.
- Check every named brand, product, campaign, brief, ad, change request and reference. Holds read without locking. A write just admitted can land after a pause. Unscoped settings, people, keys, AI connections, searches and client link decisions can still pass.
- `BRIEFS_AT_A_TIME` is 25 per workspace on every plan, house or none. Count distinct briefs with non-stuck queued images for up to 15 minutes. Drafts, spares and refinements share a place. Finals need no new render. Review the guard before Agency Scale has 25 or more active brands.
- `holdBriefRoom` locks workspace before ad. Report ad errors first. Refuse a new brief's image with 409 `brief_limit` before writing, using a round or paying fal.ai. Explain no charge and retry in a few minutes on web and MCP. Existing jobs finish across downgrades and locks. Billing returns `briefs: { making, limit }`. Keep plan screens free of the number. Keep `briefRoomWords` and tests in sync. Test two briefs live with a dummy key and the boundary in unit tests.

### Stripe events and checks

- `POST /v1/stripe/webhook` checks the Stripe signature over raw bytes in constant time (five minutes, 400 on failure). Gateway 20/s, burst 40 and 10 MB. Function caps at 512 KB (413). Subscribe to the same 16 event types as the sandbox.
- Stripe sends `customer.subscription` (created, updated, deleted), `checkout.session.completed`, `invoice` (paid, payment_failed), `subscription_schedule` (created, updated, released, canceled, completed) and `charge.dispute` (created, updated, closed, funds_withdrawn, funds_reinstated).
- Events identify objects only. Read Stripe to locate the workspace, then again under its lock. Match `livemode`, tenant metadata and one catalogue plan. Acknowledge unrelated events with 200. Never replace a current subscription with an old ended one. Keep updating closed workspaces.
- Write tenant `org_billing` and deduplicate atomically. Database or Stripe failure returns 500 for retry. `stripe_events` keeps only id, type and time behind `app.stripe_webhook`. Old rows lack clean-up. Log id, type and outcome only (`saved`, `kept_as_is`, `repeat`, `not_ours`, `unknown_workspace`, `no_subscription` or `wrong_mode`). Matched disputes add `dispute` and allow `no_plan`.
- Hourly `{"planCheck":true}` checks plans due after a day, oldest `plan_checked_at` first. Skip writes in the last hour and terminal `canceled` or `incomplete_expired` rows checked since last write. Also scan subscriptions started in the past two days for missed first messages. Never replace an active subscription. Limit both passes together to 200 workspaces or 18s.
- Correct under lock with another Stripe read and owed mail. Only repeat trials change Stripe. Log workspace and changed field names only. Add `only` with workspace id for an immediate check without alarms. Live tests prove correction, idempotence and hourly selection. Missed first events and forced hourly corrections lack controlled live proof.
- `PlanCheckChanged` means correction or missing Stripe subscription. It fired on dev. `PlanCheckFailed` means three faulty hourly runs (including a scan cut by time or 1,000 subscriptions). `StripeMessageFailed` means at least three failed events in an hour. Full alarm coverage remains unproven.

### Read-only, disputes and removal

- `past_due` keeps full access including review for the intended seven-day grace period. Verify Stripe's retry settings. `canceled`, `unpaid` and `paused` are read-only (402 `plan_ended`). Show the reason on sign-in and refusals. Restart cancelled plans at Checkout without trial. Resolve unpaid or paused plans in the portal.
- `needs_response`, `under_review` and equivalent appeals make work read-only immediately (402 `payment_disputed`, including Checkout). Ignore `warning_` enquiries. House plans are exempt. Read dispute, charge and customer again under lock. Check customer metadata and stored customer. Retry open disputes with no plan row (500). Clear recorded disputes even after customer changes. Plan events preserve them.
- Allow reads, workspace deletion, restore, permanent removal, portal access, DELETE, link revocation and exports (`POST /exports`, `export_create`). Refuse item restores. Clients see ads with `canApprove: false` and 403 `view_only` without billing detail. Recheck under lock when saving decisions. Read-only MCP refusal has unit proof only.
- `ReadOnlyKeepSchedule` counts 90 days from first daily detection, up to a day late, oldest `read_only_checked_at` first. Reset on dispute, new plan, house grant or Owner deletion. Restart from zero if still ended after closure or restoration.
- Mark day 60 and 83 notices under lock before sending to one Owner. Give the deletion date and remedy. Retry refused mail daily in order, at least a day apart. Close no earlier than day 90 and seven days after the last notice. Missing mail configuration alarms and prevents deletion. Skip if no active Owner. Log automatic closure without an actor.
- Closing a workspace immediately shuts web, MCP, review and invite links and removes keys. Show the Owner a removal date and restore or remove now in Settings. Keep 30 days. Log delete and restore. `OrgPlanStep` checks actor and state, calls Stripe then writes under one workspace lock. Match subscription id and `papa_org_id`.
- Expire open Checkout. A paid one still confirming blocks deletion (409). Release pending changes permanently. Set `cancel_at_period_end` through the paid month or trial with `papa_ended_by_delete`. Retries for existing debt continue. On Stripe failure refuse deletion with 502. Restore reads fresh state and undoes only deletion's own end. Return `carries_on`, `ended` or `ends` if Stripe is unavailable. The Owner can intervene in the portal.
- Permanent removal ends the plan at once without final invoice or refund. Do that before deleting files and search entries. Check again before removing records. Stripe failure blocks removal. The daily job alarms and retries next day. Manual removal returns 502 `try_again`.

### Mail

- SES has production access. Monitor replies at `han@heypapa.pro` (Purelymail). Without a mail domain Cognito's sender caps the account at 50/day (`LimitExceededException`). The live test checks the pool sender.
- Daily `trialMail` targets open trials on days 3 to 9 without an image. Deleted images count. Earliest expiry first, stop taking work after 10s. Read via `app.trial_mail`. Mark `first_drafts_mail_at` under tenant lock. Undo on refusal and retry through day 9. No mail means no schedule.
- Record `plan_mail` once per cause in the same transaction, including changes made in Papa. Send on actual trial start, first failed payment each month, effective plan or extra-brand changes on the same subscription and each new dispute. Immediate repeat-card endings and pending changes owe none. Trial start and payment failure have unit proof only.
- Set Stripe's trial reminder for seven days before first charge. Papa. reminds once within three days unless cancelling (`charge_soon`). Send `read_only_soon` on days 5 to 7 from the first failed-payment mail owed that month. Use dates. No recorded failure means no notice. Hourly date scan rotates through eligible rows for 8s. Failure still allows sending. Allow an hour's delay.
- Try after webhooks (4s maximum, mail failure never retries Stripe) and hourly via `PlanMailSchedule` for three days. Read via `app.plan_mail`. Claim under tenant rules for 15 minutes. Mark after acceptance. Release on refusal. Lost acknowledgement can duplicate delivery. Skip deleted or ownerless workspaces. Without mail configured keep debts unsent.

### UI kit and site

- Show "Loading your workspace" on signed-in reload. With no ads, including after deleting all, guide setup in order. Add fal.ai key, brand, then drafts. Members skip keys. Hide steps on failed brand or ad reads and skip unreadable keys. Hide New brief for Owners and Admins with a known missing key. Brand setup covers product, photo and fact.
- Use Fluid `Dropdown` (`Select`), `Checkbox`, `RadioGroup` and `Textarea`. Inset the arrow, fit current choices and truncate longer ones. Use `Button` over a hidden file picker with the name alongside. Keep plain tabs, tiles and links. Phone bar has logo, brand and account above tabs. No light edge on ad popup. Footer link "2FA Reset". Measure with touch enabled (44px buttons versus 36px with a mouse).
- `/sign-in` goes to sign-in or the workspace. Demo stays separate. The app logo opens Studio when signed in and home otherwise. Preserve modifier clicks. Parent cookie `papa_signed_in=1` is a display hint only. Clear at sign-out. Privacy names the cookie. A stale hint can hide Get started for under an hour.
- Signed in, show only Open workspace in the site header. Update phone menu, footer and both home calls too. Leave demo and pricing actions alone. Below 640px use a named 44px round profile mark, white on dark and ink on light.
- Keep `/llms.txt` plain text and in sync with site claims, audience, sizes, checks, AI scope and both reviews. `PAID_PLANS_OPEN` in `apps/marketing/src/data/launch.ts` controls all launch copy. Keep "save your approvals" on `/mcp`. Review home and both audience pages for AI-first wording in Next 3. Google root TXT proof lives in `infra/cdk.json` under `siteVerifications`. Bing uses the same list or imports Google proof.
