# Release production, and go back

This is the only way to change production: the workflows **Release production** and **Roll back production**. Nobody runs `cdk deploy`, a migration or a website publish against production by hand (Han, 29-12-2026).

**State on 29-12-2026: prepared, not active.** Nothing in this guide was applied to AWS or to the settings of GitHub. Every run stops at its first step until Han finishes the [one-time set-up](#one-time-set-up).

| File | Work |
|---|---|
| `.github/workflows/production-release.yml`, `production-rollback.yml` | Where a person starts a run. They hold no job |
| `production-release-run.yml`, `production-rollback-run.yml` | The jobs, the sign-ins and the approval gate. AWS trusts these exact files |
| `live-test.yml`, `live-test-run.yml` | The live test with images on `a11-dev`, with a signed result |
| `scripts/production/release.mjs` | Each step of a run |
| `scripts/production/guards.mjs` | Who may start and approve, and which proof GitHub must give |
| `scripts/production/changes.mjs` | Judges AWS changes, migrations and launch settings |
| `scripts/production/store.mjs` | The private release records, written once |
| `scripts/production/verify.mjs` | The checks after a release |
| `scripts/production/live-test.mjs` | Runs the live test and writes its evidence |
| `scripts/production/evidence.mjs`, `live-test-steps.json` | Checks that evidence. The list names every step and mail that must be there |
| `scripts/production/state.mjs` | What must stay the same between the preview and each change |
| `scripts/production/policy.json` | The approver, the limits and the first known versions |
| `infra/lib/github-deploy-stack.ts` | The production roles, the role of the live test and the release storage |

## Rules

- **Han approves each run**, for one commit, one scope and one preview. A merge, a push, a tag, CI or a dev deploy never starts a production run.
- **The approval is a sentence.** The preview prints it. The approver copies it into the comment. Any other text is refused.
- **Doubt stops the run.** A missing setting, right, proof or answer is a stop, not a warning.
- **Nothing is deleted.** The production roles have no right to delete a website file, a record or a database.
- **A database never goes back.** No workflow reverses a migration or restores a backup over live data.
- **No rollback by itself.** A failed check names the way back. Han decides.

## How a release works

```mermaid
flowchart TD
  S["An agent or a person starts the workflow:<br/>commit and scope"] --> C{"1. Check, no AWS access<br/>main, CI, dev deploy, signed live test<br/>with images, protection"}
  C -- no --> X["Stop. Nothing changed"]
  C -- yes --> P["2. Preview, look-only role<br/>AWS changes, access, cost, migrations,<br/>website files, launch settings"]
  P -- "a stop in the preview" --> X
  P --> G{"3. Han reads the preview<br/>and writes the sentence"}
  G -- "reject or wait" --> X
  G -- approve --> B{"4. Approval, proofs and protection again.<br/>Same production? No other run at work?<br/>Save and read back the state"}
  B -- no --> X
  B -- yes --> D["5. Ask again. Database:<br/>approved migrations only"]
  D --> K["6. Ask again. Stack:<br/>the approved change set only"]
  K --> W["7. Ask again. Websites: copy both, compare<br/>with the preview, publish, clear the cache"]
  W --> V{"8. Check and watch for 15 minutes"}
  V -- good --> R["9. Record the result and the way back"]
  V -- bad --> F["9. Record the failure and the way back.<br/>Han decides on a rollback"]
  D -- fault --> F
  K -- fault --> F
  W -- fault --> F
```

1. Start **Live test on a11-dev** for the newest commit of `main`. It buys images (about US$0.21, estimate), so Han approves each run. See [The proof of the live test](#the-proof-of-the-live-test).
2. In GitHub open Actions, **Release production**, and give the newest commit of `main` and a scope.

   | Scope | Changes |
   |---|---|
   | `websites` | The marketing site and the workspace app |
   | `stack` | The API, the functions and the AWS set-up. Refused when there are new migrations |
   | `stack-and-database` | New migrations first, then the stack |
   | `everything` | Migrations, the stack, then the websites |

3. Read the preview in the run summary. It shows what is live for each part and how that is known, the commits in the release, what is left out, each AWS change, replaced resources, access changes, fixed cost, migrations and website files.
4. Approve with the printed sentence, or reject. An approval ends after 24 hours, and also when `main` or production changes. Reject or cancel a run that you do not want. A run that waits changes nothing and blocks nobody.

**The preview refuses** a removed or replaced database, user pool, storage, key, domain or public address, a migration that can lose data, a database with no backups, and a change of launch settings (public sign-up, paid plans, billing) without the choice "allow launch change". That choice needs Han's own yes.

**What the preview cannot show.** It does not sign in to the database, so it takes the list of old migrations from the last recorded release. The database step reads the real list and stops if a migration is missing there that the preview did not name. Costs by use are not estimated. The website preview is made before the stack changes.

**What is checked again.** After the approval, and again just before the database, the stack and the websites, the run asks GitHub and AWS for everything below. One difference stops it, and then a new preview and a new approval are necessary.

| Checked | What counts as a change |
|---|---|
| GitHub | The approval, the protection, CI, the deployment on `a11-dev`, the live test: failed, missing, replaced or run again |
| `main` and the age of the preview | A newer commit, or 24 hours. Only before the first change, so that a release is not left half done |
| Websites | Any file, content, header or metadata of the live files, any other upload plan, the release locks |
| Database | Backup days, protection against deletion, encryption, state, engine, size, network, writer, waiting changes. Also: a restore point of the last 24 hours |
| Stack and functions | The template, the parameters, the time of the last update, the code and settings of each function |
| Alarms | A new, missing or changed alarm |

A release follows its own approved changes: after its stack step it expects the new stack, and nothing else. A rollback checks only the parts that it changes, and no proof of a healthy commit.

## The proof of the live test

A release needs one full live test with images of the same commit. Only the workflow **Live test on a11-dev** can make this proof. A file or a status that somebody writes by hand does not count.

The workflow runs the test from `main` after Han's approval, reads the deployed app before and after it, and signs the result with [GitHub artifact attestations](https://docs.github.com/en/actions/concepts/security/artifact-attestations). The signature names the workflow file, the commit and the run. The result holds the commit, the deployment, the digest of the test files, the image of `PixelFunction`, the digest of the report, the times and the exit code.

The release refuses the proof when:

- one of the 76 steps or 15 real mails is missing, there twice, not in the list or not passed;
- images were off, a step was left out for another reason than the two known ones, or the exit code is not 0;
- the newest approved run failed, was cancelled, still works or was a second attempt;
- the signature, the file, the run or the approval does not agree;
- `a11-dev` was deployed again after it, or it is older than 30 days;
- the image of `PixelFunction` for production is another one than the tested one.

**A proof of an older commit** counts only when all later changes are documents (`docs/**/*.md` or a `.md` file at the top) and the test files are the same.

**Two known parts are not covered** by any run on `a11-dev`: the refusal of a shared bounced address and the sign-up firewall. The preview names them.

**Check it yourself.** Download `live-test-evidence` from the run and use the GitHub CLI on your own computer:

```bash
gh attestation verify evidence.json --repo han669669/papa \
  --signer-workflow han669669/papa/.github/workflows/live-test-run.yml \
  --source-ref refs/heads/main --source-digest <full commit id> --deny-self-hosted-runners
sha256sum report.json   # must be reportSha256 in evidence.json
```

**The accepted run of 29-12-2026 (76 of 76 at `f327a0f`) does not meet this rule.** Its report is good evidence for a person, but it names no commit, no test files, no image of `PixelFunction` and no exit code, and nobody signed it. That cannot be added later. So the first release needs one new paid run, after the set-up and with Han's yes.

## How a rollback works

```mermaid
flowchart TD
  S["Start the workflow:<br/>run to undo and scope"] --> C{"1. Check the request<br/>and the protection"}
  C -- no --> X["Stop. Nothing changed"]
  C -- yes --> P{"2. Preview, look-only role<br/>saved state whole? old code still stored?<br/>old API works with newer migrations?"}
  P -- no --> X
  P -- yes --> G{"3. Han reads it and<br/>writes the sentence"}
  G -- "reject or wait" --> X
  G -- approve --> B["4. Check the approval and production again.<br/>No other run at work? Save the present state"]
  B --> W["5. Websites: put the saved files back.<br/>Newer files stay"]
  W --> K["6. Stack: put the saved template back,<br/>with its old API code and image"]
  K --> N["The database stays as it is"]
  N --> V["7. Check and watch for 15 minutes"]
  V --> R["8. Record it. This rollback can itself be undone"]
```

In GitHub open Actions, **Roll back production**. Give the newest commit of `main` (the version of the tool), the run number of the release to undo, and a scope: `web`, `marketing`, `websites`, `stack` or `everything`. The summary of each release prints these values.

### Start an urgent rollback

1. Look at the list of production runs. A release that **waits for its approval** does not matter: it changes nothing, holds nothing and cannot stop the rollback. Reject or cancel it, so that nobody approves it by mistake. After the rollback its preview is out of date, so an old approval does nothing.
2. A release that **already changes production** must end first. Do not cancel it. Each step stops by itself on a fault, and the last step frees the way. The rollback refuses to start while that run works.
3. Start **Roll back production**, read the preview and approve it.
4. If GitHub lost the other run, wait until GitHub shows it as completed. Then the rollback goes on, and says so.

There is no queue. A run takes a sign in the private release storage after its approval, just before its first change, and gives it back at the end. Only one run can hold it. GitHub's own queue keeps one waiting run and [drops the older one](https://docs.github.com/en/actions/concepts/workflows-and-actions/concurrency), so it could lose an urgent rollback.

| Who | Can do |
|---|---|
| Han | Start, approve, reject, cancel |
| Agents, with write access | Start, cancel a run that waits. Never approve |
| Everybody else | Nothing |

A cancelled or rejected run is over: its approval cannot be used again. GitHub lets a person with write access cancel a run that works. That leaves production between two states, so do it only when Han says so. The next run then finds the sign of a completed run and goes on.

A rollback works also while alarms are open. A rollback of the websites works also while the stack is in trouble.

**What each part goes back to**

| Part | How | What does not go back |
|---|---|---|
| Websites | The saved copy: contents and headers, by the [reviewed release tool](static-releases.md) | Newer files stay public. The tool lists them |
| API and functions | The saved template names the exact old code by its checksum. The run first reads the stored code and compares it with the code that ran | Nothing else |
| Image checks (`PixelFunction`) | The same, for its container image | Nothing else |
| AWS set-up | A new change set from the saved template. The preview refuses to remove or replace protected resources | Data that a removed resource held |
| Database | Never | All migrations and all data stay |

**Old API with a newer database.** The preview sorts each migration. "Additive" only adds something that the old API does not see. All others say "old code is NOT PROVED to work": test the old API with the new database first, then choose "I checked that the old API works". If it does not work, do not go back. Make a new release with a fix.

**Cannot be undone:** a migration, mail that was sent, a payment, a deleted record and a change that a customer made after the release.

## When a run fails

Read "Write down the result and the way back" in the run. It names the parts that changed. Do not use "Re-run jobs": a second attempt is refused. Start a new run.

| What happened | State of production | What to do |
|---|---|---|
| Check, preview or approval stopped | Unchanged | Correct the cause. Start again |
| The state before could not be saved or read back | Unchanged | Correct the storage. Start again |
| A migration failed | Migrations before it stay. The API and the websites are old | Correct it in a pull request, then release. The old API still runs |
| The stack update failed and AWS took it back | The stack is old. Migrations stay | Read the reason in the run. Release a correction |
| The website publish stopped | Mixed | Release the same scope again, or roll back the websites. See [a release that stopped halfway](static-releases.md#a-release-that-stopped-halfway) |
| A check after the release failed | New version is live | Decide with the limits below |
| The run disappeared or was cancelled | Some parts can be new. There is no result | Wait an hour for the website lock. Then release at least the same scope, or roll back that run. A narrower release is refused |
| The website copy is lost or damaged | Unchanged by the rollback | Give an older copy id in the rollback, or release a good commit |
| Old API code or image is gone | Unchanged by the rollback | Release the good commit again. That builds the code again |
| "Production changed after the preview" | Unchanged, or stopped between two parts | Find out who changed it. Start a new run |
| "Run ... is changing production now" | The other run works | Wait until it ends. See [an urgent rollback](#start-an-urgent-rollback) |
| "CloudWatch did not answer completely" | New version is live, but not proved healthy | Look at the counts yourself, then decide. This is a failure, not a pass |
| A website lock is damaged | Unchanged | See "A damaged lock" in [static-releases.md](static-releases.md). Do not remove it by hand |

### A stack that stopped

`UPDATE_ROLLBACK_FAILED` means that AWS could neither finish nor go back. New stack releases and stack rollbacks stop there. Read the stack events and find the cause. The repair (`continue-update-rollback`) changes production, so it is not part of these workflows: propose it to Han with the cause, and add it as a reviewed workflow step first. A website rollback still works.

## Checks after a release

They only read. They make no account, charge, image or change of customer data.

| Check | Fails when |
|---|---|
| Home, Pricing, `/mcp`, `/llms.txt`, an unknown page, the app and its sign-in page | The status, the content or a security header is wrong, twice in a row |
| API health, API without sign-in, the connector and its sign-in details, Stripe messages without a signature | The answer is not the expected one, twice in a row |
| Cognito sign-in page | It shows a fault |
| The app in a real browser, signed out | It does not show the sign-in screen, or a script fails |
| Every function | It is not ready, or a billing setting is not as approved |
| Alarms | A new alarm, or an alarm that is missing or off |
| Count of faults since the release | 5 server faults of the API, or 3 faults of functions |
| The answer of CloudWatch | It is not complete three rounds in a row, or not complete at the end |

The run watches for 15 minutes, one round each minute. Then it waits three minutes for late numbers and counts once more, with up to five tries. An answer counts only when each expected number is there once, with its own name and the status "Complete". No calls of a function is a real zero. No answer is not.

**Roll back** when customers cannot open the site, sign in or work, and a correction would take longer than a rollback. **Correct with a new release** when the fault is small, or when the old API cannot work with the new database.

**Not covered.** There is no test account on production, so a full sign-in, a loaded workspace, a signed-in connector call and a real payment are not tested. A person checks sign-in after a release. After a good release also record it in [progress.md](progress.md).

## Protection

| Danger | Protection |
|---|---|
| A pull request, a fork or another branch asks for production access | AWS trusts only the two files with the jobs on `main`, in the named environment of this repository. A missing detail is refused |
| A changed input | Inputs are checked against fixed lists before the first sign-in and never become part of a command |
| An agent approves its own run | The approver must be an account in `policy.json` that no agent uses, not the person who started the run |
| The protection of GitHub is switched off | Each run reads it first, and again after the approval |
| Production changes after the preview | The run compares it before each change and stops |
| AWS would do something else than the preview | The new change set must be the same as the approved one |
| Two runs together | A sign that one run can hold, the release locks of the websites, and the check above |
| A record is changed or deleted | The storage takes each record once. The workflows and the dev role cannot delete there |
| A package or a build steals access | Install and build run without the AWS session, and package install scripts are off |

**Known limits**

- A person who can change `main` can change these files. So `main` needs its own protection (see below).
- An address or setting that somebody changes by hand in Cognito or CloudFront is not seen when the template stays the same. The roles have no right to read it.
- A change in the last second before a write cannot be ruled out. S3 and CloudFormation offer no lock for it.
- A database that is busy with a backup at that moment can stop a release between two parts. Start the release again.
- The container image is built again from the same source for production. The run compares the digest of the source, not of the built image.
- The versions in `policy.json` before the first recorded release come from the documents, not from AWS. The first preview shows this. Compare it before the first approval.

## Who approves, and who works

Han approves with Han's own GitHub account. Agents get a separate account that cannot approve.

| | Recommended: a machine account for agents | Alternative: a GitHub App for agents |
|---|---|---|
| Han's account | Only Han uses it. It owns the repository and approves | The same |
| Agents | One free account that is used only as a machine, added as a collaborator | An app with contents, pull requests and Actions rights, no administration right |
| Can approve production | No. It is not a reviewer | No. GitHub lets an app review only through its own protection rules |
| Can change environments, their secrets, reviewers or branch rules | No. On a personal repository only the owner can | No, without the administration right |
| Cost | US$0 | US$0 for GitHub, and work to give agents a fresh token each hour |

[GitHub's terms](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service) allow one free personal account for each person, plus one free machine account. So the earlier idea, a second personal account for Han, is dropped.

**What a machine account can still do.** A collaborator can change the variables and secrets of the repository, but not those of an environment. Turning the switch on this way opens nothing: the approval, the environments and AWS still refuse. A collaborator can also merge, unless `main` asks for a review by Han.

**Move to it, in this order:** Han makes the machine account and adds it as a collaborator. Agents sign in with it. Han removes the access of agents to Han's own account (tokens, connected apps, saved sign-ins) and checks the list of sessions and tokens at GitHub. Only then does Han's account count as a proof that Han approved.

## One-time set-up

Each line needs Han's separate yes. Lines 1 to 4 only Han can do. **Keep this order**: a protected environment must exist before a role trusts it. GitHub makes an unprotected one when a workflow names a missing environment.

1. **Accounts**: the machine account for agents, and no agent access to Han's account, as above. Two-factor sign-in on both.
2. **Protect `main`**: a pull request with one review by Han and passing CI for every change, no force push, no exceptions.
3. **Environments** `production` and `live-test`: only the branch `main`, Han as the only reviewer, "Prevent self-review" on, "Allow administrators to bypass" off. **Environment `production-preview`**: only the branch `main`. Han cannot approve a run that Han started, so an agent starts it.
4. **Test keys** in the environment `live-test`: `PAPA_E2E_FAL_KEY` and `PAPA_AGENTMAIL_API_KEY`. Han types them at GitHub, never in a chat.
5. **Policy**: a reviewed pull request puts the number of Han's account in `approverIds` of `policy.json` and the number of the machine account in `agentAccountIds`. The same pull request changes the rule in `AGENTS.md` that agents open pull requests under Han's account.
6. **AWS**: update `PapaGithubDeployStack`. It narrows `ProdDeployRole`, and adds `ProdPreviewRole`, `ProdMigrateRole`, `DevLiveTestRole` and one private bucket. Show Han the change set first. Expected cost: below US$1 a month for the bucket (estimate).
7. **Environment secrets** from the outputs of that stack: `PAPA_PROD_PREVIEW_ROLE_ARN` and `PAPA_PROD_RELEASE_BUCKET` in `production-preview`; `PAPA_PROD_DEPLOY_ROLE_ARN`, `PAPA_PROD_MIGRATE_ROLE_ARN` and `PAPA_PROD_RELEASE_BUCKET` in `production`; `PAPA_DEV_LIVE_TEST_ROLE_ARN` in `live-test`. They are names, not keys. Never add an AWS key.
8. **Switches**: the repository variables `PAPA_LIVE_TEST` = `on` and, last, `PAPA_PROD_RELEASES` = `on`. To stop all runs, remove them.

Then one live test with images (paid, with Han's yes). Then start a release, read its preview and **reject** it. That proves the sign-in, the preview and the gate on the real services, and changes nothing live. It leaves a preview and an unused change set.

**Not proved before that:** that AWS accepts the identity of the called workflow files, the rights of the roles, the signature check against a real signature, the publishing of code with the CDK, and all times. The tests and the rehearsal are simulated. GitHub documents the claim [`job_workflow_ref`](https://docs.github.com/en/actions/reference/security/oidc) for called workflows, and AWS documents the [condition keys](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_iam-condition-keys.html).
