# Release production, and go back

This is the only way to change production: the workflows **Release production** and **Roll back production**. Nobody runs `cdk deploy`, a migration or a website publish against production by hand (Han, 29-12-2026).

**State on 29-12-2026: prepared, not active.** Nothing in this guide was applied to AWS or to the settings of GitHub. Every run stops at its first step until Han finishes the [one-time set-up](#one-time-set-up).

| File | Work |
|---|---|
| `.github/workflows/production-release.yml`, `production-rollback.yml` | The jobs, the sign-ins and the approval gate |
| `scripts/production/release.mjs` | Each step of a run |
| `scripts/production/guards.mjs` | Who may start and approve, and which proof GitHub must give |
| `scripts/production/changes.mjs` | Judges AWS changes, migrations and launch settings |
| `scripts/production/store.mjs` | The private release records, written once |
| `scripts/production/verify.mjs` | The checks after a release |
| `scripts/production/evidence.mjs` | Records a full live test with images for a commit |
| `scripts/production/policy.json` | The approver, the limits and the first known versions |
| `infra/lib/github-deploy-stack.ts` | The three production roles and the release storage |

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
  S["An agent or a person starts the workflow:<br/>commit and scope"] --> C{"1. Check, no AWS access<br/>main, CI, dev deploy, live test<br/>with images, protection"}
  C -- no --> X["Stop. Nothing changed"]
  C -- yes --> P["2. Preview, look-only role<br/>AWS changes, access, cost, migrations,<br/>website files, launch settings"]
  P -- "a stop in the preview" --> X
  P --> G{"3. Han reads the preview<br/>and writes the sentence"}
  G -- "reject or wait" --> X
  G -- approve --> B{"4. Same preview? Same production?<br/>Healthy? Save and read back the state"}
  B -- no --> X
  B -- yes --> D["5. Database: approved migrations only"]
  D --> K["6. Stack: the approved change set only"]
  K --> W["7. Websites: copy both, check, publish,<br/>clear the cache, compare the public files"]
  W --> V{"8. Check and watch for 15 minutes"}
  V -- good --> R["9. Record the result and the way back"]
  V -- bad --> F["9. Record the failure and the way back.<br/>Han decides on a rollback"]
  D -- fault --> F
  K -- fault --> F
  W -- fault --> F
```

1. Run the full live test with images on `a11-dev` for this commit (it needs Han's yes for the cost). Then record it. Without `--apply` this only checks the report:

   ```bash
   node scripts/production/evidence.mjs --commit <full commit id> --report <live test report> --apply
   ```

   An older record counts only while no file of the app changed since that commit. The check names the files that make it too old.
2. In GitHub open Actions, **Release production**, and give the newest commit of `main` and a scope.

   | Scope | Changes |
   |---|---|
   | `websites` | The marketing site and the workspace app |
   | `stack` | The API, the functions and the AWS set-up. Refused when there are new migrations |
   | `stack-and-database` | New migrations first, then the stack |
   | `everything` | Migrations, the stack, then the websites |

3. Read the preview in the run summary. It shows what is live for each part and how that is known, the commits in the release, what is left out, each AWS change, replaced resources, access changes, fixed cost, migrations and website files.
4. Approve with the printed sentence, or reject. An approval ends after 24 hours, and also when `main` or production changes. **Reject or cancel a run that you do not want.** It holds the queue while it waits, for up to 30 days.

**The preview refuses** a removed or replaced database, user pool, storage, key, domain or public address, a migration that can lose data, a database with no backups, and a change of launch settings (public sign-up, paid plans, billing) without the choice "allow launch change". That choice needs Han's own yes.

**What the preview cannot show.** It does not sign in to the database, so it takes the list of old migrations from the last recorded release. The database step reads the real list and stops if a migration is missing there that the preview did not name. Costs by use are not estimated. The website preview is made before the stack changes.

## How a rollback works

```mermaid
flowchart TD
  S["Start the workflow:<br/>run to undo and scope"] --> C{"1. Check the request<br/>and the protection"}
  C -- no --> X["Stop. Nothing changed"]
  C -- yes --> P{"2. Preview, look-only role<br/>saved state whole? old code still stored?<br/>old API works with newer migrations?"}
  P -- no --> X
  P -- yes --> G{"3. Han reads it and<br/>writes the sentence"}
  G -- "reject or wait" --> X
  G -- approve --> B["4. Check the approval again.<br/>Save the present state"]
  B --> W["5. Websites: put the saved files back.<br/>Newer files stay"]
  W --> K["6. Stack: put the saved template back,<br/>with its old API code and image"]
  K --> N["The database stays as it is"]
  N --> V["7. Check and watch for 15 minutes"]
  V --> R["8. Record it. This rollback can itself be undone"]
```

In GitHub open Actions, **Roll back production**. Give the newest commit of `main` (the version of the tool), the run number of the release to undo, and a scope: `web`, `marketing`, `websites`, `stack` or `everything`. The summary of each release prints these values.

**First cancel a release that still waits for its approval**, because only one production run works at a time. Do not start a third run: GitHub then cancels the one that waits.

A rollback works also while alarms are open. A rollback of the websites works also while the stack is in trouble.

**What each part goes back to**

| Part | How | What does not go back |
|---|---|---|
| Websites | The saved copy: contents and headers, by the [reviewed release tool](static-releases.md) | Newer files stay public. The tool lists them |
| API and functions | The saved template names the exact old code by its checksum. The run first proves that this code is still stored | Nothing else |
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

The run watches for 15 minutes, one round each minute. **Roll back** when customers cannot open the site, sign in or work, and a correction would take longer than a rollback. **Correct with a new release** when the fault is small, or when the old API cannot work with the new database.

**Not covered.** There is no test account on production, so a full sign-in, a loaded workspace, a signed-in connector call and a real payment are not tested. A person checks sign-in after a release. After a good release also record it in [progress.md](progress.md).

## Protection

| Danger | Protection |
|---|---|
| A pull request, a fork or another branch asks for production access | AWS trusts only the two workflow files on `main`, in the named environment of this repository. A missing detail is refused |
| A changed input | Inputs are checked against fixed lists before the first sign-in and never become part of a command |
| An agent approves its own run | The approver must be an account in `policy.json` that no agent uses, not the person who started the run |
| The protection of GitHub is switched off | Each run reads it first, and again after the approval |
| Production changes between preview and approval | The run compares it again and stops |
| AWS would do something else than the preview | The new change set must be the same as the approved one |
| Two runs together | One shared queue, the release locks of the websites, and the check above |
| A record is changed or deleted | The storage takes each record once. The workflows and the dev role cannot delete there |
| A package or a build steals access | Install and build run without the AWS session, and package install scripts are off |

**Known limits**

- A person who can change `main` can change these files. So `main` needs its own protection (see below).
- The record of the live test is as trustworthy as the accounts that can write to the repository. The live test runs outside GitHub, so nothing there can prove it. The preview names the account and the report, and Han compares it with the test report.
- The container image is built again from the same source for production. It is not the same file as the one tested on `a11-dev`.
- The versions in `policy.json` before the first recorded release come from the documents, not from AWS. The first preview shows this. Compare it before the first approval.

## One-time set-up

Each line needs Han's separate yes. **Keep this order**: a protected environment must exist before a role trusts it. GitHub makes an unprotected one when a workflow names a missing environment.

1. **A second GitHub account that only Han can use**, with two-factor sign-in and read access to this repository. Agents work under Han's normal account, so an approval from that account does not prove that Han gave it. No plan change is needed: reviewers are free for public repositories.
2. **Protect `main`**: a pull request and passing CI for every change, no force push, no exceptions.
3. **Agent access**: the GitHub token of agents must have no administration right, so an agent cannot change environments, secrets or the protection.
4. **Environment `production`**: only the branch `main`, the second account as the only reviewer, "Prevent self-review" on, "Allow administrators to bypass" off. **Environment `production-preview`**: only the branch `main`.
5. **Policy**: a reviewed pull request puts the number of the second account in `approverIds` of `policy.json`.
6. **AWS**: update `PapaGithubDeployStack`. It narrows `ProdDeployRole`, and adds `ProdPreviewRole`, `ProdMigrateRole` and one private bucket. Show Han the change set first. Expected cost: below US$1 a month for the bucket (estimate).
7. **Environment secrets** from the outputs of that stack: `PAPA_PROD_PREVIEW_ROLE_ARN` and `PAPA_PROD_RELEASE_BUCKET` in `production-preview`; `PAPA_PROD_DEPLOY_ROLE_ARN`, `PAPA_PROD_MIGRATE_ROLE_ARN` and `PAPA_PROD_RELEASE_BUCKET` in `production`. They are names, not keys. Never add an AWS key.
8. **Switch**: the repository variable `PAPA_PROD_RELEASES` = `on`. Do this last. To stop all production runs, remove it.

Then start a run, read its preview and **reject** it. That proves the sign-in, the preview and the gate on the real services, and changes nothing live. It leaves a preview and an unused change set.

**Not proved before that:** the trust of AWS in the workflow file name, the rights of the roles, the publishing of code with the CDK, and all times. The tests and the rehearsal are simulated.
