#!/usr/bin/env node
// Publishes, restores and retires the files of the two static websites (docs/static-releases.md).
//   scripts/deploy-static.sh PapaDevStack [--apply]                                   (builds, then calls "deploy")
//   node scripts/static-release.mjs rollback PapaDevStack --release <id> --site web|marketing|all [--apply]
//   node scripts/static-release.mjs retire PapaDevStack [--apply]
// Without --apply nothing remote changes. A production stack also needs PAPA_ALLOW_PROD=yes, even for a preview.
// Only "retire" deletes, and only the files named in scripts/retired-pages.json.
/* global AbortController, AbortSignal, Buffer, fetch, setTimeout */
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STACKS = { PapaDevStack: "dev", PapaProdStack: "prod" };
const SITES = {
  web: { outputs: { bucket: "WebBucketName", distribution: "WebDistributionId", url: "WebPublicUrl" }, dist: "apps/web/dist", required: ["index.html"] },
  marketing: {
    outputs: { bucket: "MarketingBucketName", distribution: "MarketingDistributionId", url: "MarketingPublicUrl" },
    dist: "apps/marketing/dist",
    required: ["index.html", "404.html", "sitemap.xml", "robots.txt", "llms.txt"],
  },
};
// The types S3 already holds for these files. An unknown extension stops the release.
const TYPES = {
  html: "text/html", css: "text/css", js: "text/javascript", txt: "text/plain", xml: "application/xml", svg: "image/svg+xml",
  png: "image/png", jpg: "image/jpeg", webp: "image/webp", ico: "image/vnd.microsoft.icon", woff2: "font/woff2",
  json: "application/json", webmanifest: "application/manifest+json",
};
const HEADERS = {
  ContentType: "--content-type", CacheControl: "--cache-control", ContentEncoding: "--content-encoding",
  ContentDisposition: "--content-disposition", ContentLanguage: "--content-language", WebsiteRedirectLocation: "--website-redirect-location",
};
export const LOCK_KEY = ".papa-release/lock.json";
const SAFE_KEY = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9_][A-Za-z0-9_./@+-]*$/;
const RELEASE_ID = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const MINUTE = 60_000;
export const LEASE = 60 * MINUTE; // after this another release may take over
export const WORK_LIMIT = 45 * MINUTE; // after this the holder itself stops changing files
export const CALL_LIMIT = 5 * MINUTE; // one AWS call: the last upload ends well before the lock does
const PARALLEL = 8;
const FORMAT = 1;

const hash = (algorithm, bytes, encoding = "hex") => createHash(algorithm).update(bytes).digest(encoding);
const sha256 = (bytes) => hash("sha256", bytes);
const etagOf = (bytes) => `"${hash("md5", bytes)}"`;
/** What a browser sees: fetch undoes the compression that a stored file declares. */
const decoded = ({ bytes, headers }) => ({ gzip: gunzipSync, br: brotliDecompressSync })[headers.ContentEncoding]?.(bytes) ?? bytes;
const extension = (key) => path.posix.extname(key).slice(1).toLowerCase();
/** Vite and Astro put a hash of the content in these names, so a name never changes its content. */
export const isVersioned = (key) => /^(?:assets|_astro)\/.+[.-][A-Za-z0-9_-]{8}\.[a-z0-9]+$/.test(key);
/** Files that name other files, or that people and crawlers open by address. They go last. */
export const isEntry = (key) => ["html", "xml", "txt", "webmanifest", "json"].includes(extension(key));
const sameHeaders = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const canonical = (value) =>
  value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;

export function parseArgs(argv) {
  const fail = (reason) => ({ ok: false, reason });
  const [command, stack, ...rest] = argv;
  if (!["deploy", "rollback", "retire"].includes(command)) return fail("The command is deploy, rollback or retire.");
  if (!Object.hasOwn(STACKS, stack ?? "")) return fail("The stack is PapaDevStack or PapaProdStack.");
  const args = { command, stack, stage: STACKS[stack], apply: false };
  const takes = { deploy: ["commit"], rollback: ["release", "site", "retired"], retire: [] }[command];
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--apply") { args.apply = true; continue; }
    const name = rest[i].replace(/^--/, "");
    if (!rest[i].startsWith("--") || !takes.includes(name)) return fail(`Unknown option for ${command}: ${rest[i]}`);
    if (args[name] !== undefined) return fail(`--${name} is given twice.`);
    const value = rest[(i += 1)];
    if (!value || value.startsWith("--")) return fail(`--${name} needs a value.`);
    args[name] = value;
  }
  if (args.commit !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(args.commit)) return fail("--commit is the full commit id.");
  if (command === "deploy" && args.stage === "prod" && !args.commit) return fail("Production needs --commit <full id>, the commit that was approved.");
  if (command === "rollback") {
    if (!RELEASE_ID.test(args.release ?? "")) return fail("--release is the id of one saved release.");
    if (!["web", "marketing", "all"].includes(args.site)) return fail("--site is web, marketing or all.");
    if (args.retired !== undefined && !["skip", "restore"].includes(args.retired)) return fail("--retired is skip or restore.");
  }
  return { ok: true, args };
}

/** Runs every item, a few at a time. After a fault it starts no more, but waits for those already running. */
async function eachOf(items, work) {
  const queue = [...items];
  const faults = [];
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
      while (queue.length && !faults.length) {
        try { await work(queue.shift()); } catch (error) { faults.push(error); }
      }
    }),
  );
  if (faults.length) throw faults[0];
}

/** Files that this file needs, as keys. A page link such as /about counts as about/index.html. */
export function references(site, key, text) {
  const found = new Set();
  const add = (raw) => {
    const clean = raw.replaceAll("&#38;", "&").replaceAll("&amp;", "&").split(/[?#]/)[0];
    if (!clean.startsWith("/") || clean.startsWith("//")) return;
    const target = decodeURI(clean).slice(1);
    if (path.posix.extname(target)) found.add(target);
    else if (site === "marketing") found.add(target === "" ? "index.html" : `${target.replace(/\/$/, "")}/index.html`);
  };
  const kind = extension(key);
  if (kind === "html") {
    for (const [, , value] of text.matchAll(/\s(?:href|src|poster)=(["'])(.*?)\1/g)) add(value);
    for (const [, , value] of text.matchAll(/\ssrcset=(["'])(.*?)\1/g)) for (const part of value.split(",")) add(part.trim().split(/\s+/)[0]);
  }
  // The picture for shared links has a full address, always the production one. It counts on every stage, on purpose:
  // the same pages go to production next, so a11-dev must catch a page that names a removed picture.
  // The app also names the picture of the marketing site, so this is for the marketing pages only.
  if (kind === "html" && site === "marketing") for (const [, value] of text.matchAll(/<meta[^>]*\scontent=["']https:\/\/[^/"']+(\/[^"']+\.(?:png|jpg|webp))["']/g)) add(value);
  if (kind === "html" || kind === "css") for (const [, , value] of text.matchAll(/url\((["']?)([^"')]+)\1\)/g)) add(value);
  if (kind === "js" || kind === "html") {
    for (const [, value] of text.matchAll(/["'`(]\/?((?:assets|_astro)\/[\w.-]+\.(?:js|css|webp|png|svg|jpg|woff2))["'`)]/g)) found.add(value);
    for (const [, value] of text.matchAll(/["'`(,\s](\/[\w./@+-]+\.(?:js|css|webp|png|svg|jpg|ico|woff2))(?=["'`),\s])/g)) add(value);
  }
  if (key === "sitemap.xml") for (const [, value] of text.matchAll(/<loc>([^<]+)<\/loc>/g)) add(new URL(value).pathname);
  return [...found];
}

/** True when a script can build this address from parts, for example `/samples/${name}-800.webp` with "serum" in the same site. */
function builtByScript(key, scripts) {
  const folder = path.posix.dirname(key);
  if (folder === "." || !["${", '"', "'", "`"].some((next) => scripts.includes(`${folder}/${next}`))) return false;
  const words = path.posix.basename(key, path.posix.extname(key)).split(/(?=[-_.])/);
  return words.some((_, i) => {
    const name = words.slice(0, i + 1).join("");
    return [`"${name}"`, `'${name}'`, `\`${name}\``].some((text) => scripts.includes(text)) || new RegExp(`[{,]\\s*${name.replace(/[.+]/g, "\\$&")}\\s*:`).test(scripts);
  });
}

/** What is wrong with a set of files as a website: missing main pages, or a file in use that names one that is not there (or one in "gone"). */
function siteFaults(site, keys, read, gone = []) {
  const faults = SITES[site].required.filter((key) => !keys.has(key)).map((key) => `${key} is missing`);
  // Older versioned files stay in storage. They count only when something in use still names them.
  const inUse = new Set([...keys].filter((key) => !isVersioned(key)));
  for (const key of inUse) {
    if (!["html", "css", "js", "xml"].includes(extension(key))) continue;
    for (const target of references(site, key, read(key).toString("utf8"))) {
      if (keys.has(target)) inUse.add(target);
      else faults.push(`${key} needs ${target}, which is not there`);
    }
  }
  const scripts = gone.length ? [...inUse].filter((key) => ["html", "js"].includes(extension(key))).map((key) => read(key).toString("utf8")).join("\n") : "";
  for (const key of gone) if (builtByScript(key, scripts)) faults.push(`a script can build the address of ${key}`);
  return faults;
}

/** Reads and checks one built site. */
export function readBuild(site, folder, outputs) {
  const files = new Map();
  const walk = (relative) => {
    for (const name of readdirSync(path.join(folder, relative)).sort()) {
      const key = relative ? `${relative}/${name}` : name;
      const info = lstatSync(path.join(folder, key));
      if (info.isDirectory()) { walk(key); continue; }
      if (!info.isFile() || !SAFE_KEY.test(key)) throw new Error(`${site}: ${key} is not a file that can be published`);
      const type = TYPES[extension(key)];
      if (!type) throw new Error(`${site}: ${key} has a file type that is not in the list`);
      const bytes = readFileSync(path.join(folder, key));
      if (!bytes.length) throw new Error(`${site}: ${key} is empty`);
      files.set(key, { bytes, sha256: sha256(bytes), size: bytes.length, headers: { ContentType: type, Metadata: {} } });
    }
  };
  if (!existsSync(folder)) throw new Error(`${site}: there is no build`);
  walk("");
  const faults = siteFaults(site, new Set(files.keys()), (key) => files.get(key).bytes);
  // A build with the addresses of another stage must not go out.
  const text = [...files].filter(([key]) => ["html", "js"].includes(extension(key))).map(([, file]) => file.bytes.toString("utf8")).join("\n");
  const settings = site === "web" ? ["ApiUrl", "CognitoDomainUrl", "WebClientId"] : ["ApiUrl", "WebPublicUrl"];
  for (const name of settings) if (!text.includes(outputs[name].replace(/\/+$/, ""))) faults.push(`it was not built with this stack's ${name}`);
  if (faults.length) throw new Error(`The ${site} build is not complete: ${faults.slice(0, 10).join("; ")}`);
  return files;
}

/** Splits the work: files nothing depends on yet go first, pages last. */
export function plan(site, wanted, live, { restoring = false } = {}) {
  const changed = [...wanted.keys()].filter((key) => {
    const now = live.get(key);
    if (now && !restoring && isVersioned(key) && now.sha256 !== wanted.get(key).sha256) {
      throw new Error(`${site}: ${key} is already published with other content. A versioned file is never replaced.`);
    }
    return !now || now.sha256 !== wanted.get(key).sha256 || !sameHeaders(now.headers, wanted.get(key).headers);
  });
  const extra = [...live.keys()].filter((key) => !wanted.has(key));
  // New pages first, then the pages that can link to them, then the sitemap and other lists, then the home page.
  const turn = (key) => (key === "index.html" ? 3 : extension(key) !== "html" ? 2 : live.has(key) ? 1 : 0);
  const entries = changed.filter(isEntry).sort((a, b) => turn(a) - turn(b) || a.localeCompare(b));
  return {
    assets: changed.filter((key) => !isEntry(key)).sort(),
    entries,
    entryTurns: [0, 1, 2, 3].map((n) => entries.filter((key) => turn(key) === n)),
    unchanged: wanted.size - changed.length,
    kept: extra.filter(isVersioned),
    leftOver: extra.filter((key) => !isVersioned(key)).sort(),
  };
}

const fileOf = (folder, digest) => path.join(folder, "files", digest);

/** Reads a saved release and refuses it if any part is missing, changed or from another stage. */
export function loadRelease(folder, { stack, buckets }) {
  const bad = (reason) => new Error(`This saved release cannot be used: ${reason}`);
  let text;
  let manifest;
  try {
    text = readFileSync(path.join(folder, "manifest.json"));
    if (sha256(text) !== readFileSync(path.join(folder, "manifest.sha256"), "utf8").trim()) throw new Error("checksum");
    manifest = JSON.parse(text);
  } catch {
    throw bad("the manifest is missing or changed");
  }
  if (manifest.format !== FORMAT || manifest.releaseId !== path.basename(folder) || !manifest.sites || !manifest.createdAt) throw bad("the manifest is incomplete");
  if (manifest.stack !== stack || manifest.stage !== STACKS[stack]) throw bad(`it belongs to ${manifest.stack}, not to ${stack}`);
  for (const [site, saved] of Object.entries(manifest.sites)) {
    if (!SITES[site] || !saved.before || typeof saved.before !== "object") throw bad("the manifest is incomplete");
    if (saved.bucket !== buckets[site]) throw bad(`its ${site} files come from other storage`);
    if (saved.count !== Object.keys(saved.before).length) throw bad("the manifest is incomplete");
    for (const [key, file] of Object.entries(saved.before)) {
      if (!SAFE_KEY.test(key) || !/^[0-9a-f]{64}$/.test(file?.sha256 ?? "") || !file.headers?.ContentType || !file.etag) throw bad(`the entry for ${key} is incomplete`);
      let bytes;
      try { bytes = readFileSync(fileOf(folder, file.sha256)); } catch { throw bad(`the copy of ${key} is missing`); }
      if (bytes.length !== file.size || sha256(bytes) !== file.sha256) throw bad(`the copy of ${key} is damaged`);
    }
  }
  return manifest;
}

export async function run(argv, given = {}) {
  const { env = process.env, log = console.log, fetch: get = fetch, root = ROOT, now = Date.now, signal } = given;
  const sleep = given.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const git = given.git ?? ((...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim());
  const callAws = given.aws ?? realAws(env);
  const parsed = parseArgs(argv);
  if (!parsed.ok) throw new Error(parsed.reason);
  const { command, stack, stage, apply, ...options } = parsed.args;
  if (stage === "prod" && env.PAPA_ALLOW_PROD !== "yes") throw new Error("Refusing to work on a production stack without PAPA_ALLOW_PROD=yes");

  // Bucket names and distribution ids stay out of the log: the dev workflow's log is public.
  const hidden = new Map();
  const aws = async (...args) => {
    try {
      const answer = await callAws(args);
      return answer.trim() ? JSON.parse(answer) : null;
    } catch (error) {
      let text = String(error.stderr || error.message);
      for (const [value, name] of hidden) text = text.replaceAll(value, `<${name}>`);
      throw Object.assign(new Error(`aws ${args[0]} ${args[1]} failed: ${text.trim().slice(0, 500)}`), { aws: text });
    }
  };
  const lostRace = (error) => /PreconditionFailed|ConditionalRequestConflict|\b412\b|\b409\b/.test(error.aws ?? "");

  const commit = git("rev-parse", "HEAD");
  if (command === "deploy" && stage === "prod") {
    if (options.commit !== commit) throw new Error("This checkout is not at the approved commit.");
    if (git("status", "--porcelain")) throw new Error("This checkout has changes that are not in the approved commit.");
  }

  const folderSetting = env.PAPA_RELEASE_DIR;
  if ((apply || command === "rollback") && !folderSetting) throw new Error("Set PAPA_RELEASE_DIR to a private folder outside the repository. Saved releases go there.");
  let store = null;
  if (folderSetting) {
    if (!path.isAbsolute(folderSetting)) throw new Error("PAPA_RELEASE_DIR must be a full path.");
    if (apply) mkdirSync(folderSetting, { recursive: true, mode: 0o700 });
    if (existsSync(folderSetting)) {
      const real = realpathSync(folderSetting);
      const inside = (parent) => !path.relative(realpathSync(parent), real).startsWith("..");
      if (inside(root)) throw new Error("PAPA_RELEASE_DIR must be outside the repository.");
      if (stage === "prod" && apply && !given.allowTemporary && inside(tmpdir())) throw new Error("PAPA_RELEASE_DIR must be a lasting folder for production, not a temporary one.");
    }
    store = path.join(folderSetting, stage);
  }

  const stacks = await aws("cloudformation", "describe-stacks", "--stack-name", stack);
  const outputs = Object.fromEntries((stacks.Stacks[0].Outputs ?? []).map((output) => [output.OutputKey, output.OutputValue]));
  const buckets = {};
  for (const name of ["ApiUrl", "CognitoDomainUrl", "WebClientId", ...Object.values(SITES).flatMap((site) => Object.values(site.outputs))]) {
    if (!outputs[name] || outputs[name] === "None") throw new Error(`Stack output ${name} is missing on ${stack}`);
  }
  for (const [site, { outputs: names }] of Object.entries(SITES)) {
    buckets[site] = outputs[names.bucket];
    hidden.set(buckets[site], `${site} bucket`);
    hidden.set(outputs[names.distribution], `${site} distribution`);
    if (!buckets[site].startsWith(`${stack.toLowerCase()}-${site}bucket`)) throw new Error(`The ${site} bucket does not belong to ${stack}.`);
  }

  const retired = JSON.parse(readFileSync(path.join(root, "scripts/retired-pages.json"), "utf8"));
  for (const [site, keys] of Object.entries(retired)) {
    if (!SITES[site] || !Array.isArray(keys) || keys.some((key) => !SAFE_KEY.test(key) || SITES[site].required.includes(key))) throw new Error("scripts/retired-pages.json has an entry that is not allowed.");
  }

  // Everything that can be checked without a change is checked before the lock and the first upload.
  const builds = {};
  if (command === "deploy") for (const site of Object.keys(SITES)) {
    builds[site] = readBuild(site, path.join(root, SITES[site].dist), outputs);
    const back = retired[site].filter((key) => builds[site].has(key));
    if (back.length) throw new Error(`${site}: the build has files that are listed as retired: ${back.join(", ")}`);
  }
  let saved = null;
  if (command === "rollback") {
    saved = loadRelease(path.join(store, options.release), { stack, buckets });
  }
  const sites = command === "deploy" ? Object.keys(SITES) : command === "retire" ? Object.keys(SITES).filter((site) => retired[site].length) : options.site === "all" ? Object.keys(SITES) : [options.site];
  if (!sites.length) { log("Nothing is listed in scripts/retired-pages.json."); return { applied: false }; }
  if (saved) for (const site of sites) {
    const before = saved.sites[site]?.before;
    if (!before) throw new Error(`This saved release has no ${site} files.`);
    if (saved.sites[site].release?.result === "incomplete") throw new Error(`This copy of ${site} was taken after a release that did not finish. Use the saved release before it.`);
    const faults = siteFaults(site, new Set(Object.keys(before)), (key) => readFileSync(fileOf(path.join(store, options.release), before[key].sha256)));
    if (faults.length) throw new Error(`The saved ${site} files are not a complete website: ${faults.slice(0, 10).join("; ")}`);
  }

  const releaseId = `${new Date(now()).toISOString().replace(/[-:]|\.\d+/g, "")}-${randomBytes(4).toString("hex")}`;
  const started = now();
  const locks = {};
  const changed = new Set();
  let journal = () => {};

  const mayChange = () => {
    if (!apply) throw new Error("A preview must not change anything.");
    if (signal?.aborted) throw new Error("Stopped by a signal.");
    if (now() - started > WORK_LIMIT) throw new Error("This release took too long, so it stopped changing files.");
  };
  const headerArgs = (headers) => [
    ...Object.entries(HEADERS).flatMap(([name, flag]) => (headers[name] ? [flag, headers[name]] : [])),
    ...(Object.keys(headers.Metadata ?? {}).length ? ["--metadata", JSON.stringify(headers.Metadata)] : []),
  ];
  const headersFrom = (answer) => ({
    ...Object.fromEntries(Object.keys(HEADERS).filter((name) => answer[name]).map((name) => [name, answer[name]])),
    Metadata: answer.Metadata ?? {},
  });

  const work = mkdtempSync(path.join(tmpdir(), "papa-release-"));
  chmodSync(work, 0o700);

  // --- The lock: one small file per bucket, changed only if it is still the version that was read. ---
  async function readLock(site) {
    const file = path.join(work, `lock-${site}.json`);
    try {
      const answer = await aws("s3api", "get-object", "--bucket", buckets[site], "--key", LOCK_KEY, file);
      return { etag: answer.ETag, state: JSON.parse(readFileSync(file, "utf8")) };
    } catch (error) {
      if (/NoSuchKey|\b404\b/.test(error.aws ?? "")) return null;
      throw error;
    }
  }
  async function writeLock(site, state, etag) {
    const file = path.join(work, `lock-${site}-next.json`);
    writeFileSync(file, JSON.stringify(state));
    const answer = await aws("s3api", "put-object", "--bucket", buckets[site], "--key", LOCK_KEY, "--body", file, "--content-type", "application/json", "--cache-control", "no-store", ...(etag ? ["--if-match", etag] : ["--if-none-match", "*"]));
    return answer.ETag;
  }
  async function lock(site) {
    const current = await readLock(site);
    const last = current?.state.last ?? null;
    const busy = current?.state.state === "held" && current.state.expiresAt > now();
    if (!apply) {
      if (busy) log(`${site}: another release is running now.`);
      return last;
    }
    if (busy) throw new Error(`Another release is running on ${site}. Nothing was changed.`);
    // A holder that disappeared left the site in an unknown state.
    const previous = current?.state.state === "held" ? { ...last, result: "incomplete" } : last;
    mayChange();
    try {
      const etag = await writeLock(site, { state: "held", release: releaseId, expiresAt: started + LEASE, last: previous }, current?.etag);
      locks[site] = { etag, previous };
    } catch (error) {
      if (!lostRace(error)) throw error;
      // A repeated request after a lost answer finds our own lock.
      const winner = await readLock(site);
      if (winner?.state.release !== releaseId) throw new Error(`Another release is running on ${site}. Nothing was changed.`);
      locks[site] = { etag: winner.etag, previous };
    }
    return previous;
  }
  async function unlock(site, last) {
    try {
      await writeLock(site, { state: "free", last }, locks[site].etag);
    } catch (error) {
      log(`${site}: the release lock could not be freed. It ends by itself after an hour. ${error.message}`);
    }
  }

  // --- The copy of what is live now. ---
  const list = async (site) => {
    const rows = (await aws("s3api", "list-objects-v2", "--bucket", buckets[site], "--query", "Contents[].[Key,Size,ETag]")) ?? [];
    return rows.filter(([key]) => key !== LOCK_KEY).sort(([a], [b]) => (a < b ? -1 : 1));
  };
  async function snapshot(site, folder) {
    const rows = await list(site);
    const before = {};
    await eachOf(rows, async ([key, size, etag]) => {
      if (!SAFE_KEY.test(key)) throw new Error(`${site}: a live file has a name this tool cannot save: ${JSON.stringify(key)}`);
      const temporary = path.join(folder, "files", `.part-${hash("sha256", `${site}/${key}`)}`);
      const answer = await aws("s3api", "get-object", "--bucket", buckets[site], "--key", key, "--if-match", etag, temporary);
      if (answer.Expires || answer.ExpiresString) throw new Error(`${site}: ${key} has an Expires header, which this tool cannot restore`);
      const bytes = readFileSync(temporary);
      if (bytes.length !== size || (!etag.includes("-") && etagOf(bytes) !== etag)) throw new Error(`${site}: the copy of ${key} is not the same as the live file`);
      const digest = sha256(bytes);
      renameSync(temporary, fileOf(folder, digest));
      before[key] = { sha256: digest, size, etag, headers: headersFrom(answer) };
    });
    if (JSON.stringify(await list(site)) !== JSON.stringify(rows)) throw new Error(`${site}: the live files changed during the copy`);
    return Object.fromEntries(Object.entries(before).sort(([a], [b]) => (a < b ? -1 : 1)));
  }

  // --- Uploads. ---
  async function put(site, key, file, live) {
    mayChange();
    const source = path.join(work, `put-${hash("sha256", `${site}/${key}`)}`);
    writeFileSync(source, file.bytes);
    journal({ event: "put", site, key, sha256: file.sha256 });
    changed.add(site);
    try {
      await aws("s3api", "put-object", "--bucket", buckets[site], "--key", key, "--body", source, "--checksum-sha256", hash("sha256", file.bytes, "base64"), ...headerArgs(file.headers), ...(live ? ["--if-match", live.etag] : ["--if-none-match", "*"]));
    } catch (error) {
      // A repeated request after a lost answer finds our own file. The check that follows reads it back.
      if (!lostRace(error)) throw error;
    }
    const answer = await aws("s3api", "head-object", "--bucket", buckets[site], "--key", key);
    if (answer.ETag !== etagOf(file.bytes) || answer.ContentLength !== file.bytes.length || !sameHeaders(headersFrom(answer), file.headers)) {
      throw new Error(`${site}: ${key} in storage is not the file that was sent. Something else changed it.`);
    }
  }

  // --- The public address. ---
  const address = (site, key) => {
    const base = outputs[SITES[site].outputs.url].replace(/\/+$/, "");
    if (key === "index.html") return `${base}/`;
    return site === "marketing" && key.endsWith("/index.html") ? `${base}/${key.slice(0, -"/index.html".length)}` : `${base}/${key}`;
  };
  async function publicFault(site, key, file) {
    try {
      const answer = await get(address(site, key), { redirect: "manual", signal: AbortSignal.timeout(20_000) });
      const bytes = Buffer.from(await answer.arrayBuffer());
      if (answer.status !== 200) return `answered ${answer.status}`;
      if (sha256(bytes) !== sha256(decoded(file))) return "has other content";
      if (answer.headers.get("content-type") !== file.headers.ContentType) return "has another content type";
      if ((answer.headers.get("cache-control") ?? undefined) !== file.headers.CacheControl) return "has another cache header";
      if (!answer.headers.get("strict-transport-security") || answer.headers.get("x-content-type-options") !== "nosniff") return "has no security headers";
      return null;
    } catch (error) {
      return `could not be read (${error.name})`;
    }
  }
  async function goneFault(site, key, file) {
    try {
      const answer = await get(address(site, key), { redirect: "manual", signal: AbortSignal.timeout(20_000) });
      return sha256(Buffer.from(await answer.arrayBuffer())) === file.sha256 ? "is still served" : null;
    } catch (error) {
      return `could not be read (${error.name})`;
    }
  }
  async function verifyPublic(site, checks) {
    const until = now() + 10 * MINUTE;
    let left = checks;
    for (;;) {
      const faults = [];
      await eachOf(left, async (check) => {
        const fault = await check.test();
        if (fault) faults.push({ ...check, fault });
      });
      if (!faults.length) return;
      if (now() >= until || signal?.aborted) throw new Error(`${site}: the public site is not as expected: ${faults.slice(0, 5).map(({ key, fault }) => `${key} ${fault}`).join("; ")}`);
      left = faults;
      await sleep(10_000);
    }
  }
  async function clearCache(site) {
    mayChange();
    const distribution = outputs[SITES[site].outputs.distribution];
    const { Invalidation } = await aws("cloudfront", "create-invalidation", "--distribution-id", distribution, "--paths", "/*");
    journal({ event: "invalidate", site });
    try {
      await aws("cloudfront", "wait", "invalidation-completed", "--distribution-id", distribution, "--id", Invalidation.Id);
    } catch (error) {
      // The a11-dev workflow role may clear the cache but not read the result. The public check below then waits instead.
      if (stage === "prod" || !/AccessDenied/.test(error.aws ?? "")) throw error;
      log(`${site}: this role cannot read the state of the cache clear, so the check of the public site waits for it.`);
    }
  }

  const outcome = {};
  try {
    const previous = {};
    for (const site of sites) previous[site] = await lock(site);

    const folder = apply ? path.join(store, releaseId) : path.join(work, releaseId);
    mkdirSync(path.join(folder, "files"), { recursive: true, mode: 0o700 });
    if (apply) journal = (entry) => appendFileSync(path.join(folder, "journal.jsonl"), `${JSON.stringify({ at: new Date(now()).toISOString(), ...entry })}\n`, { mode: 0o600 });
    const manifest = {
      format: FORMAT, releaseId, createdAt: new Date(started).toISOString(), stack, stage, action: command,
      commit: saved ? null : commit, restores: saved ? saved.releaseId : null, sites: {},
    };
    for (const site of sites) {
      const before = await snapshot(site, folder);
      const wanted = builds[site] ? Object.fromEntries([...builds[site]].map(([key, { sha256: digest, size, headers }]) => [key, { sha256: digest, size, headers }])) : undefined;
      manifest.sites[site] = { bucket: buckets[site], release: previous[site], count: Object.keys(before).length, before, wanted };
    }
    const text = JSON.stringify(manifest, null, 2);
    writeFileSync(path.join(folder, "manifest.json"), text, { mode: 0o600 });
    writeFileSync(path.join(folder, "manifest.sha256"), `${sha256(text)}\n`, { mode: 0o600 });
    given.afterBackup?.(folder);
    // The same reader that a rollback uses. A copy that it refuses stops the release here.
    const backup = loadRelease(folder, { stack, buckets });
    for (const site of sites) log(`${site}: ${backup.sites[site].count} live files copied and checked.`);

    const jobs = sites.map((site) => {
      const live = new Map(Object.entries(backup.sites[site].before));
      const wanted = builds[site] ?? new Map();
      const listed = new Set(retired[site]);
      if (saved) {
        const back = Object.keys(saved.sites[site].before).filter((key) => listed.has(key));
        if (back.length && !options.retired) throw new Error(`${site}: this would bring back retired files: ${back.join(", ")}. Add --retired skip or --retired restore.`);
        for (const [key, file] of Object.entries(saved.sites[site].before)) {
          if (options.retired === "skip" && listed.has(key)) continue;
          wanted.set(key, { ...file, bytes: readFileSync(fileOf(path.join(store, options.release), file.sha256)) });
        }
        // The owner chose this with --retired skip. After a takedown a missing picture is better than its return.
        const missing = options.retired === "skip" ? siteFaults(site, new Set(wanted.keys()), (key) => wanted.get(key).bytes, back) : [];
        if (missing.length) log(`${site}: WARNING: these old files will miss a retired file: ${missing.join("; ")}`);
      }
      if (command === "retire") {
        const remove = [...listed].filter((key) => live.has(key));
        const read = (key) => readFileSync(fileOf(folder, live.get(key).sha256));
        const known = new Set(siteFaults(site, new Set(live.keys()), read));
        const faults = siteFaults(site, new Set([...live.keys()].filter((key) => !listed.has(key))), read, remove).filter((fault) => !known.has(fault));
        if (faults.length) throw new Error(`${site}: live files still use a file on the list: ${faults.slice(0, 10).join("; ")}. Publish the site without these links first.`);
        return { site, live, wanted, remove, assets: [], entryTurns: [] };
      }
      const steps = plan(site, wanted, live, { restoring: Boolean(saved) });
      const forgotten = steps.leftOver.filter((key) => !listed.has(key));
      log(`${site}: ${steps.assets.length} assets, then ${steps.entries.length} pages to publish. ${steps.unchanged} unchanged. ${steps.kept.length} older versioned files stay.`);
      for (const key of [...steps.assets, ...steps.entries]) log(`  ${live.has(key) ? "change" : "add"} ${key}`);
      if (forgotten.length && command === "deploy") {
        throw new Error(`${site}: these live files are not in the build and would stay public: ${forgotten.join(", ")}. Put them back, or list them in scripts/retired-pages.json in a reviewed pull request.`);
      }
      if (saved && steps.leftOver.length) log(`${site}: newer files stay public after this rollback: ${steps.leftOver.join(", ")}`);
      const waiting = steps.leftOver.filter((key) => listed.has(key));
      if (waiting.length && !saved) log(`${site}: retired files are still public until "retire" runs: ${waiting.join(", ")}`);
      return { site, live, wanted, ...steps, remove: [] };
    });
    if (command === "retire") for (const { site, remove } of jobs) log(`${site}: ${remove.length ? `to remove: ${remove.join(", ")}` : "no listed file is live."}`);

    if (!apply) {
      log("Preview only. Nothing was changed. Add --apply to do it.");
      return { applied: false };
    }

    for (const { site, assets, wanted, live } of jobs) await eachOf(assets, (key) => put(site, key, wanted.get(key), live.get(key)));
    // No page goes out on either site until every file that a page can need is in storage.
    for (const { site, wanted, live, assets } of jobs) {
      const present = new Map((await list(site)).map(([key, , etag]) => [key, etag]));
      for (const [key, file] of wanted) {
        if (isEntry(key)) continue;
        const expected = assets.includes(key) ? etagOf(file.bytes) : live.get(key).etag;
        if (present.get(key) !== expected) throw new Error(`${site}: ${key} is not in storage as expected. No page was published.`);
      }
    }
    for (const { site, entryTurns, wanted, live } of jobs) {
      for (const keys of entryTurns) await eachOf(keys, (key) => put(site, key, wanted.get(key), live.get(key)));
    }
    for (const { site, remove, live } of jobs) {
      await eachOf(remove, async (key) => {
        mayChange();
        journal({ event: "remove", site, key });
        changed.add(site);
        await aws("s3api", "delete-object", "--bucket", buckets[site], "--key", key, "--if-match", live.get(key).etag);
      });
    }
    // Always, even with no upload: an earlier run can have stopped between the upload and this step.
    for (const { site } of jobs) await clearCache(site);
    for (const { site, wanted, remove, live } of jobs) {
      await verifyPublic(site, [
        ...[...wanted].map(([key, file]) => ({ key, test: () => publicFault(site, key, file) })),
        ...remove.map((key) => ({ key, test: () => goneFault(site, key, live.get(key)) })),
      ]);
      outcome[site] = "published";
      log(`${site}: the public site is correct (${wanted.size} files the same${remove.length ? `, ${remove.length} removed` : ""}).`);
    }
    journal({ event: "done" });
    log(`Done. To go back, use the saved release ${releaseId}.`);
    return { applied: true, releaseId };
  } catch (error) {
    if (changed.size) {
      journal({ event: "failed", reason: error.message });
      log(`This release did not finish. Older versioned files are still there. Run the same command again, or go back with the saved release ${releaseId} (docs/static-releases.md).`);
    }
    throw error;
  } finally {
    for (const site of Object.keys(locks)) {
      const release = { release: releaseId, commit: saved ? (saved.sites[site].release?.commit ?? null) : command === "retire" ? (locks[site].previous?.commit ?? null) : commit };
      const done = outcome[site] && command !== "retire";
      const last = done ? { ...release, result: "published" } : changed.has(site) && !outcome[site] ? { ...release, result: "incomplete" } : locks[site].previous;
      await unlock(site, last);
    }
    rmSync(work, { recursive: true, force: true });
  }

}

export function realAws(env, limit = CALL_LIMIT) {
  const call = promisify(execFile);
  const region = env.AWS_REGION || "ap-southeast-2";
  return async (args) => {
    // "wait" changes nothing and ends by itself after ten minutes.
    const timeout = args[1] === "wait" ? 0 : limit;
    try {
      return (await call("aws", [...args, "--region", region, "--output", "json"], { env: { ...env, AWS_PAGER: "" }, maxBuffer: 64 * 1024 * 1024, timeout })).stdout;
    } catch (error) {
      if (timeout && error.killed && error.signal === "SIGTERM") throw new Error("no answer in time, so the call was stopped");
      throw error;
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const stop = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, () => stop.abort());
  run(process.argv.slice(2), { signal: stop.signal }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
