# Release the two websites, and go back

This is the only procedure for the marketing site and the workspace app. Never make a local copy of a release script. If the script does not fit, change it in a pull request first.

| File | Work |
|---|---|
| `scripts/deploy-static.sh` | Builds both sites for one stack, then calls the release tool |
| `scripts/static-release.mjs` | Copies, publishes, checks, goes back and retires |
| `scripts/retired-pages.json` | The reviewed list of files that must leave the public sites |
| `scripts/static-release.test.mjs` | Offline tests. They run in `npm run check` and need no AWS |

## Rules

- **Nothing is deleted by a publish or a rollback.** Old versioned files (`assets/`, `_astro/`) stay, so an open browser tab keeps working.
- **A preview is the default.** Without `--apply` nothing remote changes. A preview reads the live files into a temporary folder and removes it.
- **a11-dev** publishes from the Deploy a11-dev workflow, after a merge to `main`. Nobody publishes there by hand from a branch.
- **Production** needs the owner's yes for that commit, each time. A rollback and a removal need their own yes. `PAPA_ALLOW_PROD=yes` is necessary even for a preview. Set it for one command only.
- **No automatic rollback.** The tool stops and says how to go on. A person decides.

## Publish

Set `PAPA_RELEASE_DIR` to a private folder outside the repository. The tool saves each release there. For production use a lasting folder (in a project thread, one under `/mnt/project-files/`). The tool refuses a temporary folder for production.

```bash
export PAPA_RELEASE_DIR=/full/path/to/papa-releases
commit="$(git rev-parse HEAD)"   # must be the commit that the owner approved
PAPA_ALLOW_PROD=yes scripts/deploy-static.sh PapaProdStack --commit "$commit"           # preview
PAPA_ALLOW_PROD=yes scripts/deploy-static.sh PapaProdStack --commit "$commit" --apply   # after the owner's yes
```

The tool works in this order. A fault at any step stops it.

1. Check the build: main pages, sitemap pages, links to scripts, styles, fonts and images, file types, empty files, and the addresses of this stack. For production also check the approved commit and a clean checkout.
2. Take the lock on both sites. A second release stops here.
3. Copy all live files with their headers. Check size, checksum and ETag, and that nothing changed during the copy. Read the saved release back with the code that a rollback uses.
4. Compare contents and headers with the build. Size and date play no part.
5. Send new and changed assets for both sites, then check that they are in storage.
6. Send the pages of each site in this order: new pages, changed pages, the sitemap and text files, then the home page. So a link does not go out before its new page.
7. Clear both CloudFront caches (`/*`) and wait.
8. Read every file from the public address. Compare contents, type and cache header with the build, and check the security headers.

Each upload states which version it replaces. If something else changed the file, S3 refuses the upload and the release stops.

After a production release also check the main addresses and `aws cloudwatch describe-alarms --state-value ALARM --region ap-southeast-2`.

## Saved release

`$PAPA_RELEASE_DIR/<dev or prod>/<release id>/` holds:

| Part | Content |
|---|---|
| `manifest.json` | Format, release id, time, stack, stage, action, commit. For each site: storage name, number of files, the release that was live (`release`), all live files (`before`) and the build (`wanted`). For each file: path, size, SHA-256, ETag, headers |
| `manifest.sha256` | Checksum of the manifest. It finds damage. It is not a signature |
| `files/` | The old contents, named by SHA-256 |
| `journal.jsonl` | Each upload, removal, cache clear and fault, in order |

The manifest holds storage names. Keep the folder private and out of Git. The tool never puts it in a website bucket, because CloudFront can read every file there.

## Go back

Use this when a release broke a page, a script or sign-in, and a fix would take longer. A rollback changes website files only. It does not change the API, the database or settings. Check that the old site works with the API that is live now.

The id is in the last line of the release. It names the copy taken **before** that release.

```bash
PAPA_ALLOW_PROD=yes node scripts/static-release.mjs rollback PapaProdStack --release <id> --site marketing           # preview
PAPA_ALLOW_PROD=yes node scripts/static-release.mjs rollback PapaProdStack --release <id> --site marketing --apply   # after the owner's yes
```

- `--site` is `web`, `marketing` or `all`. No build or older checkout is necessary.
- The tool refuses a damaged or incomplete copy, a copy from the other stage, and a copy of a half-finished release.
- It saves the present state first, so a rollback can itself be undone.
- It restores contents and headers, assets first, then clears the cache and checks the public site against the manifest.
- Pages that are newer than the copy stay public. The tool lists them.
- If the copy holds files that were retired later, the tool stops. Choose `--retired skip` (for example after a takedown) or `--retired restore`. With `skip`, an old page can miss a picture. The preview names each one.

**a11-dev.** The workflow's copy lives only as long as the job. To go back, revert the change on `main`.

## A release that stopped halfway

1. Read the message and `journal.jsonl`. If the fault came before the pages, the old site is still complete.
2. Run the same command again. It sends only what is missing and always clears the cache.
3. If that does not work, go back with the id in the message. Do not use the copy of the second run: it holds the mixed state, and the tool refuses it.

If the process disappeared, its lock ends after one hour. The holder stops changing files after 45 minutes and stops any AWS call that takes more than 5, so two releases never write together. The lock is `.papa-release/lock.json` in each website bucket. It is public and holds only a release id, a commit id and times.

## Remove or rename a page

An old page would stay public, so a publish stops when a live file without a version in its name is not in the build. This includes images, for example after a takedown request.

1. List the path in `scripts/retired-pages.json` in the pull request that removes it. For a takedown also list any versioned copy (`assets/...`). Change every page that uses the file in the same pull request, also on a11-dev. `og.png` counts as used while a page names its production address.
2. After the merge and the publish, preview and then remove. Production needs the owner's yes for this step.

```bash
node scripts/static-release.mjs retire PapaDevStack
node scripts/static-release.mjs retire PapaDevStack --apply
```

`retire` stops if a live page or script still needs a listed file, or can build its address from a name. It saves a copy first, removes only listed files, clears the cache and checks that the files are gone. A main page cannot be listed. Take a path off the list before you use it again.

## Storage and cost

Measured on 27-12-2026: both sites are 171 files and about 6.7 MB. A release that changes both adds about 1.1 MB of versioned files. Sydney prices are US$0.025 per GB a month, US$0.0055 per 1,000 uploads and US$0.00044 per 1,000 reads ([price table](https://cloudcostdb.com/aws/storage/object/standard)). CloudFront gives [1,000 free cache-clear paths a month](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PayingForInvalidation.html); a release uses two.

- 500 releases add about 0.6 GB, or about US$0.01 a month. The requests of one release cost less than US$0.01.
- A saved release holds all live files, so it grows as old files stay. The copy step also gets slower: about 0.2 seconds for each file.

**Proposed, not built. It needs the owner's yes.**

- **Keep:** the live release, the last 10 saved releases, every saved release from the last 90 days, and every versioned file that one of them holds or that was live in the last 30 days (for open tabs).
- **Find unused files:** start from the pages of each kept release, follow their links to scripts, styles and assets, and list the versioned files that no kept release needs.
- **Clean up:** a separate command with a preview, a saved copy first, the exact list in the approval, and the same lock. Never an S3 expiry rule by age: an old file can still be in use.

**Proposed AWS changes, not made:**

1. One private, versioned bucket for each stage, with public access blocked and no CloudFront. The a11-dev role may write and read there, not delete. Then a11-dev copies last longer than the job, and production copies do not depend on one folder. Expected cost: below US$0.20 a month for each stage.
2. `cloudfront:GetInvalidation` for the a11-dev role, with the same stack tag condition as today. Without it the tool cannot see the cache clear finish on a11-dev, so it reads the public site again until it is correct, for up to 10 minutes.
