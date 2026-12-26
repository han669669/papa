/* global Buffer, Response, setTimeout */
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { calls, clearCache, fakeAws, keysOf, objectFile, putObject, readObject, serve } from "./fixtures/fake-aws.mjs";
import { CALL_LIMIT, LEASE, LOCK_KEY, WORK_LIMIT, isEntry, isVersioned, loadRelease, parseArgs, readBuild, realAws, references, run } from "./static-release.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMMIT = "a".repeat(40);
let dir;
let stack;
let logs;

const sitemap = (...paths) => `<urlset>${paths.map((p) => `<url><loc>https://site.example.com${p}</loc></url>`).join("")}</urlset>`;
const web = (version) => ({
  "index.html": `<script src="/assets/index-${version}.js"></script><link href="/assets/index-CSSCSS01.css"><meta property="og:image" content="https://site.example.com/og.png" />`,
  [`assets/index-${version}.js`]: `fetch("https://api.example.com/v1");"https://auth.example.com";"client-1";"${version}"`,
  "assets/index-CSSCSS01.css": "body{color:red}",
});
const marketing = (version, title = "one") => ({
  "index.html": `<link href="/_astro/site.${version}.css"><a href="/about">About</a><a href="https://app.example.com/sign-in">${title}</a>`,
  "404.html": "<h1>Not here</h1>",
  "about/index.html": `<link href="/_astro/site.${version}.css"><img src="/samples/ad.webp">${title}`,
  "contact/index.html": `<form data-url="https://api.example.com/public"></form>`,
  [`_astro/site.${version}.css`]: `/*${version}*/`,
  "samples/ad.webp": "picture",
  "sitemap.xml": sitemap("/", "/about", "/contact"),
  "robots.txt": "User-agent: *",
  "llms.txt": `# Papa. ${title}`,
});

const bucket = (site) => stack.outputs[site === "web" ? "WebBucketName" : "MarketingBucketName"];
const root = () => path.join(dir, "repo");
const releases = (stage = "dev") => path.join(dir, "releases", stage);
const saveStack = () => writeFileSync(path.join(dir, "stack.json"), JSON.stringify(stack));

function useStack(name) {
  const stage = name === "PapaProdStack" ? "prod" : "dev";
  stack = {
    name,
    outputs: {
      ApiUrl: "https://api.example.com", CognitoDomainUrl: "https://auth.example.com", WebClientId: "client-1",
      WebPublicUrl: "https://app.example.com", MarketingPublicUrl: "https://site.example.com",
      WebBucketName: `${name.toLowerCase()}-webbucket-${stage}`, MarketingBucketName: `${name.toLowerCase()}-marketingbucket-${stage}`,
      WebDistributionId: "EWEBTEST", MarketingDistributionId: "EMARKETINGTEST",
    },
  };
  stack.distributions = { EWEBTEST: stack.outputs.WebBucketName, EMARKETINGTEST: stack.outputs.MarketingBucketName };
  saveStack();
}
function build(site, files) {
  const dist = path.join(root(), "apps", site, "dist");
  rmSync(dist, { recursive: true, force: true });
  for (const [key, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dist, key)), { recursive: true });
    writeFileSync(path.join(dist, key), text);
  }
}
const retire = (lists) => writeFileSync(path.join(root(), "scripts/retired-pages.json"), JSON.stringify({ web: [], marketing: [], ...lists }));

const release = (args, given = {}) => {
  let time = given.time ?? Date.parse("2026-12-27T00:00:00Z");
  return run(args, {
    env: { PAPA_RELEASE_DIR: path.join(dir, "releases"), ...given.env },
    log: (line) => logs.push(line),
    aws: async (command) => fakeAws(dir, command),
    fetch: async (url) => { const { status, bytes, headers } = serve(dir, stack, url); return new Response(bytes, { status, headers }); },
    git: (...command) => (command[0] === "rev-parse" ? COMMIT : ""),
    root: root(),
    now: () => time,
    sleep: async (ms) => { time += ms; },
    allowTemporary: true,
    ...given,
  });
};
const deploy = (given) => release(["deploy", "PapaDevStack", "--apply"], given);
const rollback = (id, site, given, ...more) => release(["rollback", "PapaDevStack", "--release", id, "--site", site, "--apply", ...more], given);
/** Everything in one bucket, headers included, without the lock. */
const contents = (site) => Object.fromEntries(keysOf(dir, bucket(site)).filter((key) => key !== LOCK_KEY).map((key) => {
  const { bytes, headers } = readObject(dir, bucket(site), key);
  return [key, { text: bytes.toString(), headers }];
}));
const lockState = (site) => JSON.parse(readObject(dir, bucket(site), LOCK_KEY).bytes);
const forgetCalls = () => rmSync(path.join(dir, "calls.jsonl"), { force: true });
const puts = () => calls(dir).filter(({ action, key }) => action === "put-object" && key !== LOCK_KEY).map(({ key }) => key);
const changes = () => calls(dir).filter(({ service, action }) => !["describe-stacks", "list-objects-v2", "get-object", "head-object", "wait"].includes(action) || service === "s3");

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "static-release-test-"));
  logs = [];
  mkdirSync(path.join(root(), "scripts"), { recursive: true });
  useStack("PapaDevStack");
  retire({});
  build("web", web("AAAAAAA1"));
  build("marketing", marketing("AAAAAAA1"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("publishing", () => {
  it("shows the harm of the old way: it deletes old assets and misses a change of the same size", async () => {
    await deploy();
    build("marketing", marketing("BBBBBBB2", "two"));
    const dist = path.join(root(), "apps/marketing/dist");
    for (const name of readdirSync(dist, { recursive: true })) utimesSync(path.join(dist, name), 1, 1);
    fakeAws(dir, ["s3", "sync", dist, `s3://${bucket("marketing")}`, "--delete"]);
    expect(keysOf(dir, bucket("marketing"))).not.toContain("_astro/site.AAAAAAA1.css");
    expect(contents("marketing")["llms.txt"].text).toBe("# Papa. one");
  });

  it("keeps old versioned files, publishes changes of the same size and never deletes", async () => {
    await deploy();
    forgetCalls();
    build("web", web("BBBBBBB2"));
    build("marketing", marketing("BBBBBBB2", "two"));
    await deploy();
    expect(keysOf(dir, bucket("web"))).toEqual(expect.arrayContaining(["assets/index-AAAAAAA1.js", "assets/index-BBBBBBB2.js"]));
    expect(keysOf(dir, bucket("marketing"))).toContain("_astro/site.AAAAAAA1.css");
    expect(contents("marketing")["llms.txt"].text).toBe("# Papa. two");
    expect(calls(dir).filter(({ action, service }) => action === "delete-object" || service === "s3")).toEqual([]);
  });

  it("sends assets first on both sites, checks them, then pages, with each home page last", async () => {
    await deploy();
    const order = puts();
    const firstPage = order.findIndex(isEntry);
    expect(order.slice(firstPage).every(isEntry)).toBe(true);
    expect(order.slice(0, firstPage).some((key) => key.startsWith("_astro/"))).toBe(true);
    expect(order.at(-1)).toBe("index.html");
    const all = calls(dir);
    const checked = all.findIndex(({ action, key }) => action === "head-object" && key === "_astro/site.AAAAAAA1.css");
    expect(checked).toBeGreaterThan(-1);
    expect(checked).toBeLessThan(all.findIndex(({ action, key }) => action === "put-object" && isEntry(key) && key !== LOCK_KEY));
  });

  it("sends a new page before the pages and the sitemap that link to it", async () => {
    await deploy();
    forgetCalls();
    build("marketing", {
      ...marketing("AAAAAAA1", "two"),
      "about/index.html": '<a href="/zebra">New</a>',
      "zebra/index.html": "<h1>New page</h1>",
      "sitemap.xml": sitemap("/", "/about", "/contact", "/zebra"),
    });
    await deploy({ aws: async (command) => {
      if (command[1] === "put-object" && command.includes("zebra/index.html")) await new Promise((resolve) => setTimeout(resolve, 50));
      return fakeAws(dir, command);
    } });
    expect(puts()).toEqual(["zebra/index.html", "about/index.html", "llms.txt", "sitemap.xml", "index.html"]);
  });

  it("publishes no page when an asset does not arrive", async () => {
    await deploy();
    const before = contents("marketing");
    build("marketing", marketing("BBBBBBB2", "two"));
    stack.faults = [{ command: "s3api put-object", key: "_astro/site.BBBBBBB2.css", code: "InternalError" }];
    saveStack();
    await expect(deploy()).rejects.toThrow("InternalError");
    expect(contents("marketing")).toEqual(before);
    expect(lockState("marketing").last.result).toBe("incomplete");
  });

  it("sets the content type and adds no cache header, as the sites have today", async () => {
    await deploy();
    expect(contents("web")["assets/index-AAAAAAA1.js"].headers).toEqual({ ContentType: "text/javascript", Metadata: {} });
    expect(contents("marketing")["sitemap.xml"].headers.ContentType).toBe("application/xml");
  });

  it("publishes a file again when only its headers are wrong", async () => {
    await deploy();
    const { bytes } = readObject(dir, bucket("marketing"), "llms.txt");
    putObject(dir, bucket("marketing"), "llms.txt", bytes, { ContentType: "binary/octet-stream" });
    await deploy();
    expect(contents("marketing")["llms.txt"].headers.ContentType).toBe("text/plain");
  });

  it("refuses to replace a versioned file with other content", async () => {
    await deploy();
    build("web", { ...web("AAAAAAA1"), "assets/index-CSSCSS01.css": "body{color:tan}" });
    forgetCalls();
    await expect(deploy()).rejects.toThrow("already published with other content");
    expect(puts()).toEqual([]);
  });

  it("does not overwrite a file that something else changed after the copy", async () => {
    await deploy();
    build("marketing", marketing("AAAAAAA1", "two"));
    const afterBackup = () => putObject(dir, bucket("marketing"), "llms.txt", "from someone else", { ContentType: "text/plain" });
    await expect(deploy({ afterBackup })).rejects.toThrow("Something else changed it");
    expect(contents("marketing")["llms.txt"].text).toBe("from someone else");
  });

  it.each([
    ["an empty page", (files) => ({ ...files, "about/index.html": "" }), "is empty"],
    ["a missing main page", ({ "404.html": _gone, ...files }) => files, "404.html is missing"],
    ["a missing stylesheet", ({ "_astro/site.AAAAAAA1.css": _gone, ...files }) => files, "which is not there"],
    ["a missing page in the sitemap", (files) => ({ ...files, "sitemap.xml": sitemap("/", "/gone") }), "gone/index.html"],
    ["an unknown file type", (files) => ({ ...files, "notes.map": "x" }), "file type"],
    ["a hidden file", (files) => ({ ...files, ".env": "x" }), "cannot|not a file"],
    ["another stack's addresses", (files) => ({ ...files, "contact/index.html": "https://api.other.example.com" }), "ApiUrl"],
  ])("refuses a build with %s and changes nothing", async (_name, change, reason) => {
    build("marketing", change(marketing("AAAAAAA1")));
    await expect(deploy()).rejects.toThrow(new RegExp(reason));
    expect(changes()).toEqual([]);
  });

  it("refuses a link in the build", () => {
    symlinkSync("/etc/hostname", path.join(root(), "apps/web/dist/link.txt"));
    expect(() => readBuild("web", path.join(root(), "apps/web/dist"), stack.outputs)).toThrow("not a file");
  });

  it("clears both caches and checks every public file", async () => {
    await deploy();
    expect(calls(dir).filter(({ action }) => action === "create-invalidation")).toHaveLength(2);
    expect(calls(dir).filter(({ action }) => action === "wait")).toHaveLength(2);
    expect(logs.join("\n")).toContain("marketing: the public site is correct (9 files the same)");
  });

  it("clears the cache on a second run even when every file is already there", async () => {
    stack.faults = [{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }];
    saveStack();
    await expect(deploy()).rejects.toThrow("ServiceUnavailable");
    stack.faults = [];
    saveStack();
    forgetCalls();
    await deploy();
    expect(puts()).toEqual([]);
    expect(calls(dir).filter(({ action }) => action === "create-invalidation")).toHaveLength(2);
    expect(lockState("web").last).toMatchObject({ result: "published", commit: COMMIT });
  });

  it("fails when the public site keeps the old content", async () => {
    await deploy();
    build("marketing", marketing("AAAAAAA1", "two"));
    const stale = path.join(dir, "stale");
    cpSync(path.join(dir, "cdn"), stale, { recursive: true });
    const aws = async (command) => {
      const answer = fakeAws(dir, command);
      if (command[1] === "create-invalidation") cpSync(stale, path.join(dir, "cdn"), { recursive: true });
      return answer;
    };
    await expect(deploy({ aws })).rejects.toThrow("has other content");
    expect(lockState("marketing").last.result).toBe("incomplete");
  });

  it("on a11-dev goes on without the right to read the cache clear, and on production stops", async () => {
    stack.faults = [{ command: "cloudfront wait", code: "AccessDenied" }];
    saveStack();
    await deploy();
    expect(logs.join("\n")).toContain("cannot read the state of the cache clear");
    useStack("PapaProdStack");
    stack.faults = [{ command: "cloudfront wait", code: "AccessDenied" }];
    saveStack();
    await expect(release(["deploy", "PapaProdStack", "--commit", COMMIT, "--apply"], { env: { PAPA_ALLOW_PROD: "yes", PAPA_RELEASE_DIR: path.join(dir, "releases") } })).rejects.toThrow("AccessDenied");
  });

  it("keeps bucket names and distribution ids out of its messages", async () => {
    stack.faults = [{ command: "s3api list-objects-v2", code: "AccessDenied", message: `no access to ${bucket("web")}` }];
    saveStack();
    const fault = await deploy().catch((error) => error);
    expect(fault.message).toContain("<web bucket>");
    expect(fault.message).not.toContain(bucket("web"));
  });
});

describe("pages that are removed or renamed", () => {
  it("stops before any upload when a live page is not in the build", async () => {
    await deploy();
    const { "contact/index.html": page, ...files } = marketing("BBBBBBB2");
    build("marketing", { ...files, "talk/index.html": page, "sitemap.xml": sitemap("/", "/about", "/talk") });
    forgetCalls();
    await expect(deploy()).rejects.toThrow("contact/index.html");
    expect(puts()).toEqual([]);
    retire({ marketing: ["contact/index.html"] });
    await deploy();
    expect(keysOf(dir, bucket("marketing"))).toContain("contact/index.html");
    expect(logs.join("\n")).toContain('still public until "retire" runs: contact/index.html');
  });

  it("removes only listed files, after a copy, and a rollback asks before it brings them back", async () => {
    await deploy();
    const files = marketing("AAAAAAA1");
    delete files["samples/ad.webp"];
    build("marketing", { ...files, "about/index.html": "<h1>About</h1>" });
    retire({ marketing: ["samples/ad.webp"] });
    await deploy();
    forgetCalls();
    await release(["retire", "PapaDevStack"]);
    expect(changes()).toEqual([]);
    const { releaseId } = await release(["retire", "PapaDevStack", "--apply"]);
    expect(calls(dir).filter(({ action }) => action === "delete-object").map(({ key }) => key)).toEqual(["samples/ad.webp"]);
    expect(serve(dir, stack, "https://site.example.com/samples/ad.webp").status).toBe(404);
    await expect(rollback(releaseId, "marketing")).rejects.toThrow("--retired skip or --retired restore");
    await rollback(releaseId, "marketing", {}, "--retired", "restore");
    expect(contents("marketing")["samples/ad.webp"].text).toBe("picture");
  });

  it("does not remove a file that a live page still names", async () => {
    await deploy();
    retire({ marketing: ["samples/ad.webp"] });
    forgetCalls();
    for (const more of [[], ["--apply"]]) {
      await expect(release(["retire", "PapaDevStack", ...more])).rejects.toThrow("about/index.html needs samples/ad.webp");
    }
    expect(calls(dir).filter(({ action }) => action === "delete-object")).toEqual([]);
    expect(lockState("marketing").state).toBe("free");
  });

  it.each([
    ["a full address", 'x="/samples/serum-800.webp"'],
    ["a list of sizes", 'x="/samples/other-480.webp 480w, /samples/serum-800.webp 800w"'],
    ["an address built from a name", 'n="serum";x=`/samples/${n}-800.webp`'],
    ["an address joined from parts", 'n={serum:1};x="/samples/"+k+"-800.webp"'],
  ])("does not remove a picture that a live script names with %s", async (_, script) => {
    const files = { ...web("AAAAAAA1"), "samples/serum-800.webp": "serum", "samples/other-480.webp": "other" };
    build("web", { ...files, "assets/index-AAAAAAA1.js": `${files["assets/index-AAAAAAA1.js"]};${script}` });
    await deploy();
    retire({ web: ["samples/serum-800.webp"] });
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("samples/serum-800.webp");
    expect(keysOf(dir, bucket("web"))).toContain("samples/serum-800.webp");
  });

  it("removes a picture that no name in the live scripts leads to, though they build other addresses", async () => {
    const files = { ...web("AAAAAAA1"), "samples/serum-800.webp": "serum", "samples/matcha-800.webp": "matcha" };
    build("web", { ...files, "assets/index-AAAAAAA1.js": `${files["assets/index-AAAAAAA1.js"]};n="matcha";x=\`/samples/\${n}-800.webp\`` });
    await deploy();
    retire({ web: ["samples/serum-800.webp"] });
    await release(["retire", "PapaDevStack", "--apply"]);
    expect(keysOf(dir, bucket("web"))).not.toContain("samples/serum-800.webp");
  });

  it("on a11-dev also keeps the shared-link picture that pages name with the production address", async () => {
    build("marketing", { ...marketing("AAAAAAA1"), "og.png": "og", "about/index.html": '<meta property="og:image" content="https://production.example.com/og.png">' });
    await deploy();
    retire({ marketing: ["og.png"] });
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("about/index.html needs og.png");
    build("marketing", marketing("AAAAAAA1"));
    await deploy();
    await release(["retire", "PapaDevStack", "--apply"]);
    expect(keysOf(dir, bucket("marketing"))).not.toContain("og.png");
  });

  it("says before and after a rollback which old pages miss a retired file", async () => {
    await deploy();
    const files = marketing("AAAAAAA1");
    delete files["samples/ad.webp"];
    build("marketing", { ...files, "about/index.html": "<h1>About</h1>" });
    retire({ marketing: ["samples/ad.webp"] });
    const { releaseId } = await deploy();
    await release(["retire", "PapaDevStack", "--apply"]);
    for (const more of [[], ["--apply"]]) {
      logs = [];
      await release(["rollback", "PapaDevStack", "--release", releaseId, "--site", "marketing", "--retired", "skip", ...more]);
      expect(logs.join("\n")).toContain("about/index.html needs samples/ad.webp");
    }
    expect(keysOf(dir, bucket("marketing"))).not.toContain("samples/ad.webp");
  });

  it("removes a file even when the live site already has another broken link", async () => {
    await deploy();
    putObject(dir, bucket("marketing"), "old/index.html", Buffer.from('<img src="/samples/gone.webp">'), { ContentType: "text/html" });
    putObject(dir, bucket("marketing"), "about/index.html", Buffer.from('<img src="/samples/gone.webp">'), { ContentType: "text/html" });
    retire({ marketing: ["old/index.html"] });
    await release(["retire", "PapaDevStack", "--apply"]);
    expect(keysOf(dir, bucket("marketing"))).not.toContain("old/index.html");
  });

  it("can still go back when an old script that nothing uses names a removed picture", async () => {
    build("web", { ...web("AAAAAAA1"), "assets/index-AAAAAAA1.js": `${web("AAAAAAA1")["assets/index-AAAAAAA1.js"]};"/assets/ad-PICTURE1.webp"`, "assets/ad-PICTURE1.webp": "ad" });
    await deploy();
    build("web", web("BBBBBBB2"));
    retire({ web: ["assets/ad-PICTURE1.webp"] });
    await deploy();
    await release(["retire", "PapaDevStack", "--apply"]);
    const { releaseId } = await deploy();
    await rollback(releaseId, "web");
    expect(contents("web")["index.html"].text).toContain("BBBBBBB2");
  });

  it("never lets a main page be listed", async () => {
    retire({ marketing: ["index.html"] });
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("not allowed");
  });
});

describe("the copy before a release", () => {
  it("saves commit, time, stage, files, checksums and headers", async () => {
    await deploy();
    const { releaseId } = await deploy();
    const folder = path.join(releases(), releaseId);
    const manifest = loadRelease(folder, { stack: "PapaDevStack", buckets: { web: bucket("web"), marketing: bucket("marketing") } });
    expect(manifest).toMatchObject({ stack: "PapaDevStack", stage: "dev", commit: COMMIT, action: "deploy", createdAt: "2026-12-27T00:00:00.000Z" });
    expect(manifest.sites.web.before["index.html"]).toMatchObject({ size: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/), headers: { ContentType: "text/html" } });
    expect(manifest.sites.web.release.commit).toBe(COMMIT);
    expect(Object.keys(manifest.sites.marketing.wanted)).toHaveLength(9);
  });

  it.each([
    ["is damaged", (folder) => { const files = path.join(folder, "files"); writeFileSync(path.join(files, readdirSync(files)[0]), "damaged"); }],
    ["is missing", (folder) => { const files = path.join(folder, "files"); rmSync(path.join(files, readdirSync(files)[0])); }],
    ["manifest is missing or changed", (folder) => writeFileSync(path.join(folder, "manifest.json"), "{}")],
  ])("publishes nothing when the copy %s", async (reason, afterBackup) => {
    await deploy();
    forgetCalls();
    build("marketing", marketing("BBBBBBB2", "two"));
    await expect(deploy({ afterBackup })).rejects.toThrow(reason);
    expect(puts()).toEqual([]);
    expect(lockState("web")).toMatchObject({ state: "free", last: { result: "published" } });
  });

  it("publishes nothing when the live files change during the copy", async () => {
    await deploy();
    forgetCalls();
    let lists = 0;
    const aws = async (command) => {
      if (command[1] === "list-objects-v2" && (lists += 1) === 2) putObject(dir, bucket("web"), "new.txt", "x", { ContentType: "text/plain" });
      return fakeAws(dir, command);
    };
    await expect(deploy({ aws })).rejects.toThrow("changed during the copy");
    expect(puts()).toEqual([]);
  });

  it("must be outside the repository", async () => {
    await expect(deploy({ env: { PAPA_RELEASE_DIR: path.join(root(), "saved") } })).rejects.toThrow("outside the repository");
    await expect(deploy({ env: { PAPA_RELEASE_DIR: undefined } })).rejects.toThrow("Set PAPA_RELEASE_DIR");
  });
});

describe("going back", () => {
  let id;
  let first;
  beforeEach(async () => {
    await deploy();
    // Headers that the release tool does not set itself must come back too.
    putObject(dir, bucket("marketing"), "robots.txt", "User-agent: *", { ContentType: "text/plain", CacheControl: "max-age=60", ContentLanguage: "en", Metadata: { note: "kept" } });
    first = { web: contents("web"), marketing: contents("marketing") };
    build("web", web("BBBBBBB2"));
    build("marketing", marketing("BBBBBBB2", "two"));
    ({ releaseId: id } = await deploy());
    forgetCalls();
  });

  it("restores exact contents and headers of both sites, assets before pages", async () => {
    rmSync(objectFile(dir, bucket("marketing"), "_astro/site.AAAAAAA1.css"));
    await rollback(id, "all");
    for (const site of ["web", "marketing"]) expect(contents(site)).toMatchObject(first[site]);
    expect(contents("marketing")["robots.txt"]).toEqual(first.marketing["robots.txt"]);
    const order = puts();
    expect(order[0]).toBe("_astro/site.AAAAAAA1.css");
    expect(order.at(-1)).toBe("index.html");
    expect(calls(dir).filter(({ action }) => action === "create-invalidation")).toHaveLength(2);
    expect(serve(dir, stack, "https://site.example.com/llms.txt").bytes.toString()).toBe("# Papa. one");
    expect(calls(dir).some(({ action }) => action === "delete-object")).toBe(false);
    expect(keysOf(dir, bucket("web"))).toContain("assets/index-BBBBBBB2.js");
  });

  it.each([["web", "marketing"], ["marketing", "web"]])("restores %s alone and leaves %s as it is", async (site, other) => {
    const now = contents(other);
    await rollback(id, site);
    expect(contents(site)).toMatchObject(first[site]);
    expect(contents(other)).toEqual(now);
    expect(calls(dir).filter((call) => call.bucket === bucket(other))).toEqual([]);
    expect(calls(dir).filter(({ action }) => action === "create-invalidation")).toHaveLength(1);
  });

  it("can itself be undone, and keeps every saved release", async () => {
    const second = contents("web");
    const { releaseId } = await rollback(id, "web");
    await rollback(releaseId, "web");
    expect(contents("web")).toEqual(second);
    expect(readdirSync(releases())).toHaveLength(4);
  });

  it.each([
    ["a changed manifest", (folder) => writeFileSync(path.join(folder, "manifest.json"), readFileSync(path.join(folder, "manifest.json"), "utf8").replace("text/html", "text/plain"))],
    ["no manifest", (folder) => rmSync(path.join(folder, "manifest.json"))],
    ["no checksum", (folder) => rmSync(path.join(folder, "manifest.sha256"))],
    ["a damaged file", (folder) => { const files = path.join(folder, "files"); writeFileSync(path.join(files, readdirSync(files)[0]), "x"); }],
    ["a missing file", (folder) => { const files = path.join(folder, "files"); rmSync(path.join(files, readdirSync(files)[0])); }],
  ])("refuses a saved release with %s and changes nothing", async (_name, spoil) => {
    spoil(path.join(releases(), id));
    await expect(rollback(id, "all")).rejects.toThrow("This saved release cannot be used");
    expect(changes()).toEqual([]);
  });

  it("refuses a saved release of the other stage", async () => {
    cpSync(path.join(releases("dev"), id), path.join(releases("prod"), id), { recursive: true });
    useStack("PapaProdStack");
    await expect(release(["rollback", "PapaProdStack", "--release", id, "--site", "all", "--apply"], { env: { PAPA_ALLOW_PROD: "yes", PAPA_RELEASE_DIR: path.join(dir, "releases") } })).rejects.toThrow("it belongs to PapaDevStack");
    expect(changes()).toEqual([]);
  });

  it("recovers from a release that stopped among the pages: run it again, or go back", async () => {
    build("marketing", marketing("CCCCCCC3", "three"));
    const saved = contents("marketing");
    stack.faults = [{ command: "s3api put-object", key: "index.html", code: "InternalError" }];
    saveStack();
    await expect(deploy()).rejects.toThrow("InternalError");
    const failed = readdirSync(releases()).find((name) => existsSync(path.join(releases(), name, "journal.jsonl")) && readFileSync(path.join(releases(), name, "journal.jsonl"), "utf8").includes('"failed"'));
    expect(contents("marketing")["llms.txt"].text).toBe("# Papa. three");
    expect(contents("marketing")["index.html"]).toEqual(saved["index.html"]);
    stack.faults = [];
    saveStack();
    const { releaseId: mixed } = await deploy();
    expect(contents("marketing")["index.html"].text).toContain("three");
    // The copy of the half-finished state is not something to go back to.
    await expect(rollback(mixed, "marketing")).rejects.toThrow("did not finish");
    await rollback(failed, "marketing");
    expect(contents("marketing")).toMatchObject(saved);
  });
});

describe("two releases at once", () => {
  it("lets only one of them publish", async () => {
    await deploy();
    build("marketing", marketing("BBBBBBB2", "two"));
    const inside = [];
    const afterBackup = () => { inside.push(deploy().catch((error) => error.message)); };
    const aws = async (command) => {
      const answer = fakeAws(dir, command);
      if (command[1] === "put-object" && command.includes("llms.txt")) await Promise.all(inside);
      return answer;
    };
    await deploy({ afterBackup, aws });
    expect(await inside[0]).toContain("Another release is running");
    expect(lockState("web").state).toBe("free");
  });

  it("frees the first site when the second is busy", async () => {
    putObject(dir, bucket("marketing"), LOCK_KEY, JSON.stringify({ state: "held", release: "other", expiresAt: Date.parse("2026-12-27T00:30:00Z"), last: null }), {});
    await expect(deploy()).rejects.toThrow("Another release is running on marketing");
    expect(lockState("web").state).toBe("free");
    expect(lockState("marketing").release).toBe("other");
    expect(puts()).toEqual([]);
  });

  it("takes over a lock that ran out, and marks what was there as incomplete", async () => {
    putObject(dir, bucket("web"), LOCK_KEY, JSON.stringify({ state: "held", release: "gone", expiresAt: Date.parse("2026-12-26T23:59:00Z"), last: { commit: COMMIT, result: "published" } }), {});
    const { releaseId } = await deploy();
    expect(JSON.parse(readFileSync(path.join(releases(), releaseId, "manifest.json"))).sites.web.release.result).toBe("incomplete");
  });

  it("stops changing files long before its lock runs out", async () => {
    let time = Date.parse("2026-12-27T00:00:00Z");
    await expect(deploy({ now: () => time, afterBackup: () => { time += 46 * 60_000; } })).rejects.toThrow("took too long");
    expect(puts()).toEqual([]);
  });

  it("stops an upload that hangs, so it cannot outlive the lock", async () => {
    expect(WORK_LIMIT + CALL_LIMIT).toBeLessThan(LEASE);
    const bin = path.join(dir, "slow");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "aws"), "#!/bin/sh\nexec sleep 20\n");
    chmodSync(path.join(bin, "aws"), 0o755);
    const aws = realAws({ PATH: `${bin}:${process.env.PATH}` }, 200);
    await expect(aws(["s3api", "put-object"])).rejects.toThrow("no answer");
  });
});

describe("previews and production", () => {
  it("changes nothing remote without --apply", async () => {
    await deploy();
    build("marketing", marketing("BBBBBBB2", "two"));
    const { releaseId } = await deploy();
    build("marketing", marketing("CCCCCCC3", "three"));
    forgetCalls();
    const saved = readdirSync(releases());
    expect(await release(["deploy", "PapaDevStack"])).toEqual({ applied: false });
    expect(await release(["rollback", "PapaDevStack", "--release", releaseId, "--site", "all"])).toEqual({ applied: false });
    expect(changes()).toEqual([]);
    expect(readdirSync(releases())).toEqual(saved);
    expect(logs.join("\n")).toContain("add _astro/site.CCCCCCC3.css");
  });

  it.each([
    [["deploy", "PapaProdStack", "--commit", COMMIT, "--apply"]],
    [["deploy", "PapaProdStack", "--commit", COMMIT]],
    [["rollback", "PapaProdStack", "--release", "20261227T000000Z-0123abcd", "--site", "web", "--apply"]],
    [["retire", "PapaProdStack", "--apply"]],
  ])("refuses %j without the production guard, before any AWS call", async (args) => {
    await expect(release(args)).rejects.toThrow("PAPA_ALLOW_PROD=yes");
    expect(calls(dir)).toEqual([]);
  });

  it("publishes to production only the approved, clean commit", async () => {
    useStack("PapaProdStack");
    const env = { PAPA_ALLOW_PROD: "yes", PAPA_RELEASE_DIR: path.join(dir, "releases") };
    await expect(release(["deploy", "PapaProdStack", "--commit", "b".repeat(40), "--apply"], { env })).rejects.toThrow("not at the approved commit");
    await expect(release(["deploy", "PapaProdStack", "--commit", COMMIT, "--apply"], { env, git: (name) => (name === "status" ? " M file" : COMMIT) })).rejects.toThrow("not in the approved commit");
    await expect(release(["deploy", "PapaProdStack", "--commit", COMMIT, "--apply"], { env, allowTemporary: false })).rejects.toThrow("lasting folder");
    expect(changes()).toEqual([]);
    await release(["deploy", "PapaProdStack", "--commit", COMMIT, "--apply"], { env });
    expect(readdirSync(releases("prod"))).toHaveLength(1);
    expect(existsSync(releases("dev"))).toBe(false);
  });

  it("refuses a bucket of the other stage", async () => {
    stack.outputs.WebBucketName = "papaprodstack-webbucket-x";
    saveStack();
    await expect(deploy()).rejects.toThrow("does not belong to PapaDevStack");
  });

  it.each([
    [["deploy", "PapaProdStack", "--apply"]], [["deploy", "OtherProdStack"]], [["deploy", "PapaDevStack", "--force"]], [["rollback", "PapaDevStack", "--site", "all"]],
    [["rollback", "PapaDevStack", "--release", "../x", "--site", "all"]], [["rollback", "PapaDevStack", "--release", "20261227T000000Z-0123abcd"]], [["remove", "PapaDevStack"]],
  ])("does not accept %j", (args) => expect(parseArgs(args).ok).toBe(false));
});

it("knows versioned names and page references", () => {
  expect(["assets/index-CJMjR-s6.css", "_astro/_slug_.CzXQAGhr.css"].every(isVersioned)).toBe(true);
  expect(["samples/ad-800.webp", "assets/logo.svg", "og.png"].some(isVersioned)).toBe(false);
  expect(references("marketing", "x.html", `<a href="/contact?topic=a&#38;open=1"><img srcset="/a.webp 1x, /b.webp 2x"><a href="//cdn.example.com/x.js">`)).toEqual(["contact/index.html", "a.webp", "b.webp"]);
});

// The real shell script, with "aws" and "npm" replaced by stand-ins and a local web server as the public address.
describe("scripts/deploy-static.sh", () => {
  let server;
  const script = async (args, env = {}) => {
    const bin = path.join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "aws"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(HERE, "fixtures/fake-aws.mjs")}" "$@"\n`);
    writeFileSync(path.join(bin, "npm"), "#!/bin/sh\nexit 0\n");
    for (const name of ["aws", "npm"]) chmodSync(path.join(bin, name), 0o755);
    for (const name of ["deploy-static.sh", "static-release.mjs"]) if (existsSync(path.join(HERE, name))) cpSync(path.join(HERE, name), path.join(root(), "scripts", name));
    return promisify(execFile)("bash", [path.join(root(), "scripts/deploy-static.sh"), ...args], {
      env: { ...process.env, NODE_USE_ENV_PROXY: "", PAPA_ALLOW_PROD: "", PATH: `${bin}:${process.env.PATH}`, FAKE_AWS_DIR: dir, PAPA_RELEASE_DIR: path.join(dir, "releases"), ...env },
    });
  };
  beforeEach(async () => {
    const { execFileSync } = await import("node:child_process");
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root(), stdio: "ignore" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "x");
    const ports = [];
    server = [];
    for (const site of ["web", "marketing"]) {
      const one = createServer((request, response) => {
        const { status, bytes, headers } = serve(dir, { outputs: { ...stack.outputs, WebPublicUrl: "http://web", MarketingPublicUrl: "http://marketing" } }, `http://${site}${request.url}`);
        response.writeHead(status, headers).end(Buffer.from(bytes));
      });
      await new Promise((resolve) => one.listen(0, "127.0.0.1", resolve));
      server.push(one);
      ports.push(one.address().port);
    }
    stack.outputs.WebPublicUrl = `http://127.0.0.1:${ports[0]}`;
    stack.outputs.MarketingPublicUrl = `http://127.0.0.1:${ports[1]}`;
    saveStack();
    build("marketing", { ...marketing("AAAAAAA1"), "pricing/index.html": stack.outputs.WebPublicUrl });
  });
  afterEach(() => Promise.all(server.map((one) => new Promise((resolve) => one.close(resolve)))));

  it("publishes both sites, keeps old assets, sends pages last and deletes nothing", async () => {
    putObject(dir, bucket("web"), "assets/index-OLDOLD00.js", "old", { ContentType: "text/javascript" });
    putObject(dir, bucket("marketing"), "llms.txt", "# Papa. 111", { ContentType: "text/plain" });
    utimesSync(path.join(root(), "apps/marketing/dist/llms.txt"), 1, 1);
    clearCache(dir, bucket("web"));
    await script(["PapaDevStack", "--apply"]);
    expect(keysOf(dir, bucket("web"))).toContain("assets/index-OLDOLD00.js");
    expect(contents("marketing")["llms.txt"].text).toBe("# Papa. one");
    const order = puts();
    expect(order.slice(order.findIndex(isEntry)).every(isEntry)).toBe(true);
    expect(calls(dir).some(({ action }) => action === "delete-object")).toBe(false);
  }, 30_000);

  it("is a preview without --apply", async () => {
    const { stdout } = await script(["PapaDevStack"]);
    expect(stdout).toContain("Preview only");
    expect(changes()).toEqual([]);
  }, 30_000);

  it("keeps the production guard", async () => {
    await expect(script(["PapaProdStack", "--apply"])).rejects.toMatchObject({ stderr: expect.stringContaining("PAPA_ALLOW_PROD=yes") });
    expect(calls(dir)).toEqual([]);
  }, 30_000);
});

it("the a11-dev workflow publishes with the reviewed script, for that stack only", () => {
  const workflow = readFileSync(path.join(HERE, "../.github/workflows/deploy.yml"), "utf8");
  expect(workflow).toContain("scripts/deploy-static.sh PapaDevStack --apply");
  expect(workflow).not.toMatch(/PapaProdStack|PAPA_ALLOW_PROD|static-release\.mjs (?:rollback|retire)/);
});
