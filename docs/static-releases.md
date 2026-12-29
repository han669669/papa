# Release the two websites, and go back

This is how the release tool for the marketing site and the workspace app works. **Production uses it only through the workflows in [production-releases.md](production-releases.md)**, never by hand. Never make a local copy of a release script. If the script does not fit, change it in a pull request first.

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
- **Production** publishes and goes back only from its two workflows, with the owner's approval each time. They set `PAPA_ALLOW_PROD=yes` themselves. Never set it by hand. A removal needs its own yes.
- **No automatic rollback.** The tool stops and says how to go on. A person decides.

## Publish

Set `PAPA_RELEASE_DIR` to a private folder outside the repository. The tool saves each release there. The production workflow also stores each copy in the private release storage. The commands below are the ones that a workflow runs, here for `a11-dev`. Without `--apply` they change nothing.

```bash
export PAPA_RELEASE_DIR=/full/path/to/papa-releases
commit="$(git rev-parse HEAD)"
npm ci   # the build tools of this commit, not older local ones: the tool cannot see those
scripts/deploy-static.sh PapaDevStack --commit "$commit"           # preview
scripts/deploy-static.sh PapaDevStack --commit "$commit" --apply   # only in the Deploy a11-dev workflow
```

The tool works in this order. A fault at any step stops it.

1. Check the build: main pages, sitemap pages, links to scripts, styles, fonts and images, file types, empty files, and the addresses of this stack. For production also check the approved commit and a clean checkout.
2. Take the lock on both sites. A second release stops here.
3. Copy all live files with their headers. Check size, checksum and ETag. After the last copy of **both** sites, ask S3 for the date and headers of every file on both sites again. Then list both sites again. If a file, its date or a header changed on either site, stop: the copy gets no manifest, so no rollback can use it. Nothing was published. Run the command again. Read the saved release back with the code that a rollback uses.
4. Compare contents and headers with the build. Size and date play no part.
5. Send new and changed assets for both sites, then check that they are in storage.
6. Send the pages of each site in this order: new pages, changed pages, the sitemap and text files, then the home page. So a link does not go out before its new page.
7. Clear both CloudFront caches (`/*`) and wait.
8. Read every file from the public address. Compare contents, type and cache header with the build, and check the security headers.

Each upload states which version it replaces. If something else changed the content, S3 refuses the upload and the release stops.

**A change of only the headers.** The ETag does not show it, because the ETag belongs to the content. S3 gives the file a new date. So the tool compares the date and all headers that a rollback restores: content type, cache, encoding, disposition, language, redirect and own metadata. It does this when the copies of both sites are complete, and again just before it replaces or deletes a file. Before the first page goes out it also checks that the date of each file that it did not send is still the same. It does not ask for the headers of those files again. So one gap stays: if an unsent file was uploaded in the same second as a change of only its headers after this check, its date is the same and the change is not seen. That needs a copy and its checks within that one second.

**What S3 cannot promise.** S3 has no lock and no copy of a whole website at one moment. An upload or a deletion can depend on the ETag, not on the headers ([S3 guide](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)). If another tool changes only the headers in the short time between the last look and the write, the release replaces or deletes that file and the saved copy has the older headers. A change of the content in that time is still refused. A change after the copy, to a file that is replaced later, stops the release when its turn comes: new assets can already be in storage then, and the pages wait or stop halfway. The saved copy is right for its own time, and the next run makes a new one. The release lock stops only this tool, so do not change these buckets by hand during a release.

After a production release the workflow also checks the main addresses, the alarms and the functions.

## Saved release

`$PAPA_RELEASE_DIR/<dev or prod>/<release id>/` holds:

| Part | Content |
|---|---|
| `manifest.json` | Format, release id, time, stack, stage, action, commit. For each site: storage name, number of files, the release that was live (`release`), all live files (`before`) and the build (`wanted`). For each file: path, size, SHA-256, ETag, date, headers. Older copies have no date, and still work |
| `manifest.sha256` | Checksum of the manifest. It finds damage. It is not a signature |
| `files/` | The old contents, named by SHA-256 |
| `journal.jsonl` | Each upload, removal, cache clear and fault, in order |

The manifest holds storage names. Keep the folder private and out of Git. The tool never puts it in a website bucket, because CloudFront can read every file there.

## Go back

Use this when a release broke a page, a script or sign-in, and a fix would take longer. A rollback changes website files only. It does not change the API, the database or settings. Check that the old site works with the API that is live now.

The release prints the whole command, without `--apply`. In production the workflow prints the values for **Roll back production** instead. Use that. The tool names a copy only after it passed the same checks as a rollback:

- After a normal release it is the copy taken **before** that release.
- After a release that stopped and a good second run it is the older copy, from before the first run. The copy of the second run holds the mixed state, and the tool refuses it.
- After a release of both websites that finished on one of them only, it goes back on **both**, also when the second run changed nothing. It also prints one command for each website alone.
- Below each command it says which commit each website then has, and when that version was live.
- If each website needs another copy, it prints one command for each. To restore both, run both.
- If only one website can go back, it says so.
- If no copy can be used, it says why and what to do. It then prints no command.

```bash
node scripts/static-release.mjs rollback PapaDevStack --release <id> --site marketing           # preview
node scripts/static-release.mjs rollback PapaDevStack --release <id> --site marketing --apply
```

- `--site` is `web`, `marketing` or `all`. No build or older checkout is necessary.
- The tool refuses a damaged or incomplete copy, a copy from the other stage, and a copy of a half-finished release.
- It saves the present state first, so a rollback can itself be undone.
- It restores contents and headers, assets first, then clears the cache and checks the public site against the manifest.
- Pages that are newer than the copy stay public. The tool lists them.
- If the copy holds files that were retired later, or whose removal is not finished, the tool stops. Choose `--retired skip` (for example after a takedown) or `--retired restore`. With `skip`, an old page can miss a picture. The preview names each one.

**a11-dev.** The workflow's copy lives only as long as the job, so the workflow prints no rollback command. To go back, revert the change on `main`.

## A release that stopped halfway

1. Read the message and `journal.jsonl`. If the fault came before the pages, the old site is still complete.
2. Run the same command again. It sends only what is missing and always clears the cache.
3. If that does not work, go back with the command in the message. It stays correct after more stops and in a new process, because the lock file keeps the id of the last complete copy (`goBack`). A website that finished while the other did not keeps the same id as `before`, until a release finishes on both. A rollback of one website alone does not clear it for the other.
4. If the message says that the copy cannot be used, look for it in the `PAPA_RELEASE_DIR` of the first run. If it is lost, release a good commit again with the workflow (production) or revert on `main` (a11-dev).

For a removal, see "A removal that stopped" below.

If the process disappeared, its lock ends after one hour. The holder stops changing files after 45 minutes and stops any AWS call that takes more than 5, so two releases never write together. The lock is `.papa-release/lock.json` in each website bucket. It is public and holds only the command, release ids, a commit id, results, the names of files in an open removal and times.

## Remove or rename a page

An old page would stay public, so a publish stops when a live file without a version in its name is not in the build. This includes images, for example after a takedown request.

1. List the path in `scripts/retired-pages.json` in the pull request that removes it. For a takedown also list any versioned copy (`assets/...`). Change every page that uses the file in the same pull request, also on a11-dev. `og.png` counts as used while a page names its production address.
2. After the merge and the publish, preview and then remove. **Production has no removal step yet:** its roles cannot delete a file. A removal there needs the owner's yes and a separate reviewed workflow first.

```bash
npm ci
node scripts/static-release.mjs retire PapaDevStack
node scripts/static-release.mjs retire PapaDevStack --apply
```

`retire` works in this order. A main page cannot be listed. Take a path off the list before you use it again.

1. Save a copy of the live files.
2. Read the live files, not the build. Undo their compression first (`gzip`, `br`, `deflate`). Stop if a file in use still names a listed file. Stop also if a file in use cannot be read, and name it. The saved copy keeps the stored bytes.
3. Delete the listed files that are in storage. Nothing else is deleted.
4. Clear the cache, also when there was nothing to delete.
5. Ask **every public address** of **every** listed file, also of one that an earlier run already deleted.

**What proves that a file is gone.** Only the site's own answer for an unknown address. The tool compares it with the copy from step 1.

| Site | Status | Content |
|---|---|---|
| Marketing | 404 | The live `404.html`, with its content type |
| Workspace app | 200 | The live `index.html`, with its content type |

**Which addresses.** One page can answer at more than one address. CloudFront adds `index.html` to a path that ends with `/`, and `/index.html` to a path with no dot in it. A dot anywhere stops the second rule. The tests compare the tool with the real function in `infra/lib/papa-stack.ts`.

| Marketing file | Its addresses |
|---|---|
| `about/index.html` | `/about`, `/about/`, `/about/index.html` |
| `v1.2/index.html` | `/v1.2/`, `/v1.2/index.html`. Not `/v1.2`: that is another file |
| `v1.2/notes/index.html` | `/v1.2/notes/`, `/v1.2/notes/index.html` |
| `old.html`, `samples/old.webp` | Its own path |

The workspace app has no such rule: only its home page answers at `/` too. The removal stays open if one address gives a fault, and the message names that address. A publish and a rollback check the same addresses, and the link check uses the same rule.

Any other answer is a fault: the old file, other content, a server error, a redirect, no answer. The tool asks again for up to 10 minutes, then fails. It never reports success without this proof. It reads the CloudFront location nearest to it. On a11-dev the role cannot see the cache clear finish, so other locations can need a little longer. It asks for the plain spelling of an address. It does not ask for each percent-coded spelling, such as `/v1%2E2/`, or for each kind of compression. The cache clear covers them all.

**A removal that stopped.** It stays open until the public address of each file is proved gone. Run the same command again. It deletes what is left, clears the cache again and checks every listed or open file.

- The lock file names the open files of **both** websites before the first deletion, so a stopped process cannot lose them:

  ```json
  { "result": "incomplete", "unfinished": "retire", "was": "published", "retiring": ["samples/old.webp"], "removal": "<id>", "goBack": "<id>" }
  ```

  `result` is the state of the whole site. `was` is the result of the last publish or rollback alone. `retiring` holds the files with no proof yet. `removal` is the last `retire` run that worked on them.
- Only `retire --apply` adds a file to `retiring`. The tool never fills it from `scripts/retired-pages.json` at a publish, a rollback, a preview or after a lock ran out. So a file that was on the list for a moment is not removed later by an old removal.
- A publish and a rollback still work. They print a WARNING with the open files, and they never close the removal, delete a file or bring one back. So a rollback in an emergency does not have to wait.
- Only `retire` closes it. It also removes and checks open files that somebody took off the list, if the record is complete.
- A build that contains an open file is refused. If the file must come back for good, finish the removal first, then publish it again.
- `--retired restore` brings the file back when the owner chooses it. The removal stays open.

**Which record may name files to delete.** Only a whole one. This is the full list of its fields. The tool checks all of them each time that it reads the lock.

| Field | Must be |
|---|---|
| `unfinished` | `"retire"` |
| `result` | `"incomplete"` |
| `was` | `"published"`, `"incomplete"`, or `null` for a site with no release yet. It cannot be missing |
| `retiring` | A list with at least one file. Each is a file name that can be removed, and none is there twice |
| `release` | A release id. Missing only for a site with no known release. Then `was` is not `"published"` |
| `commit` | A full commit id, or `null` after a rollback to a copy with no commit. Missing only together with `release` |
| `removal` | A release id. It can be missing: older versions did not write it |
| `goBack`, `before` | A release id, or missing |

No other field is allowed. If the process disappeared, the lock around the record must also agree with it: a known `action`, a release id, and `removal` equal to the run that held the lock. After a stopped publish or rollback, `was` must be `"incomplete"`.

**A removal with a missing or damaged record.** If one of these points is not right, the tool does not trust any part of the record. It does not guess. It marks the record with two fields: `noList` has the release id of the old removal, and `damage` says in words what was wrong. **If one of the two fields is there, the record is damaged, whatever is in it.** An empty, strange or missing text changes only the message: the tool then says that the list is missing or damaged. The mark goes away only when a `retire` run has passed its public check. Do not edit or remove these fields by hand: without both, a record that looks whole is trusted again. Names that are left are only a warning: **they never allow a deletion**. A publish stops. To solve it:

1. Open the saved release that the message names. Read its `journal.jsonl`, and that of any `retire` run after it. The `approved` line has the whole list of that run. A `remove` line is a file that it started to delete. An older copy can have no `approved` line: then read the pull request too. If the folder is lost, compare the storage with the newest saved release.
2. List exactly those files in `scripts/retired-pages.json`, in a reviewed pull request.
3. Preview `retire`, then run it with `--apply`. It removes only files in `scripts/retired-pages.json`, proves that they are gone and closes the old removal. The tool cannot check that your list is complete.

If the damaged record still names a file that is not in `scripts/retired-pages.json`, `retire` stops on both websites. It deletes nothing, clears no cache and keeps the record, however often you run it. Decide for each file that it names:

| The file | What to do |
|---|---|
| It was part of the old removal | List it in `scripts/retired-pages.json`, in a reviewed pull request |
| It was never part of it, and must stay public | Leave it off the list and add `--keep <site>/<file>` to `retire`. Use commas for more files |

```bash
node scripts/static-release.mjs retire PapaDevStack --keep marketing/samples/b.webp
```

`--keep` deletes nothing. It works only for a file that a damaged record names and that is still in storage. On production it needs the owner's yes, like the removal itself. The names and the damaged entries stay on record until the removal has passed its public check, so a run that fails asks again.

In an emergency a rollback works with `--retired skip` or `--retired restore`. The old removal stays open with its record, and files that are not on the list can come back.

**A damaged lock.** If `.papa-release/lock.json` cannot be read, every command stops, because nobody can rule out an open removal. Make sure that no release is running. Read the last saved release (`journal.jsonl` and `release` in `manifest.json`) and note open removals. With the owner's yes, delete only that lock file. Then list the open files and run `retire`. A missing lock counts as "no history", so do not skip the note.

**Which links the check follows**

- HTML and SVG: `href`, `src`, `poster`, `srcset`, `imagesrcset`, `<object data>`, `<base>`, styles in the page, redirects (`<meta http-equiv="refresh">`), and other attributes that hold a file address.
- CSS: `url()` and `@import` in small or capital letters, and quoted file names. JSON and web manifests: file names. Escapes such as `\/` are undone first.
- Scripts: addresses of any file type, for example `fetch("./data.json?v=2")`, and addresses built from a folder and a name or a size, such as `/samples/${name}-800.webp`.
- Scripts on the marketing site: page addresses in quotes, such as `"/about"`, `"./about/"` and `"/about/index.html"`.
- Text files, such as `llms.txt`: Markdown links (`[text](link)`, `[name]: link`, `<link>`), `href` and `src` of HTML tags, and full addresses of this site, also without `https://`. A Markdown parser reads the file, so a link over several lines, also in a quote or a list, counts too. Character codes in links are read by the HTML standard, here and in pages, so `/old&num;plans` is a link to `/old`. Words inside a link to another site, such as `?src=/old` or `?links=https://a.example,https://<this site>/old`, do not count. `retire` needs `npm ci` first for the two readers (`mdast-util-from-markdown` and `entities`). A rollback does not. A path in plain words, such as /about, is not a link. A link in a text file never stops a publish. It only stops the removal of the page that it names. A text file that cannot be read also stops every removal, but no publish.
- Relative links count from the public address of the page, the stylesheet or the script. `about/index.html` answers at `/about` and at `/about/`, so both meanings protect a file.
- `<base>` changes where the links of a page count from. An address in a script or JSON file counts from **every** page in use and from the file itself, because the tool does not know which page runs it. An `import` and `new URL(…, import.meta.url)` count only from the script.
- Another host does not count. The site's own hosts are the one of this stage and the one in `sitemap.xml`, on the marketing site also with `www.` in front. The picture for shared links (`<meta content>`) counts with any host.

**Limits.** The check reads text. It does not run scripts. It can miss an address that a script gets from the API or builds in another way (for example `/blog/${name}` for a page). It can miss a page name without a slash (`"about"`). In a text file it reads only `href` and `src` of HTML tags, not `srcset` or `poster`. It can stop for a list of addresses with commas that is not in a link, or is in a code block, because each address in it can be meant. It does not look at links from the other website, in emails or on other sites. It can also stop for a name that is not really a link, or a link in an HTML comment: change or remove it, then run it again.

## Storage and cost

Measured on 27-12-2026: both sites are 171 files and about 6.7 MB. A release that changes both adds about 1.1 MB of versioned files. Sydney prices are US$0.025 per GB a month, US$0.0055 per 1,000 uploads and US$0.00044 per 1,000 reads ([price table](https://cloudcostdb.com/aws/storage/object/standard)). CloudFront gives [1,000 free cache-clear paths a month](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PayingForInvalidation.html); a release uses two.

- 500 releases add about 0.6 GB, or about US$0.01 a month. The requests of one release cost less than US$0.01.
- A saved release holds all live files, so it grows as old files stay. The copy step also gets slower: about 0.2 seconds for each file.

**Proposed, not built. It needs the owner's yes.**

- **Keep:** the live release, the last 10 saved releases, every saved release from the last 90 days, and every versioned file that one of them holds or that was live in the last 30 days (for open tabs).
- **Find unused files:** start from the pages of each kept release, follow their links to scripts, styles and assets, and list the versioned files that no kept release needs.
- **Clean up:** a separate command with a preview, a saved copy first, the exact list in the approval, and the same lock. Never an S3 expiry rule by age: an old file can still be in use.

**Proposed AWS changes, not made:**

1. One private, versioned bucket for each stage (the production one is defined in `infra/lib/github-deploy-stack.ts`, not applied), with public access blocked and no CloudFront. The a11-dev role may write and read there, not delete. Then a11-dev copies last longer than the job, and production copies do not depend on one folder. Expected cost: below US$0.20 a month for each stage.
2. `cloudfront:GetInvalidation` for the a11-dev role, with the same stack tag condition as today. Without it the tool cannot see the cache clear finish on a11-dev, so it reads the public site again until it is correct, for up to 10 minutes.
