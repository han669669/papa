/* global Buffer, Response, setTimeout */
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { calls, clearCache, fakeAws, keysOf, objectFile, putObject, readObject, rewrite, serve } from "./fixtures/fake-aws.mjs";
import { CALL_LIMIT, LEASE, LOCK_KEY, WORK_LIMIT, isEntry, isVersioned, loadRelease, parseArgs, publicPaths, readBuild, realAws, references, run, servedFile } from "./static-release.mjs";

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

  // The page shows url(/gone.webp) as words. Nothing loads it, so it cannot stop a publish.
  it.each([
    ["words on a page", "help/index.html", "<p>Write url&lpar;/gone.webp&rpar; here</p>"],
    ["a quoted example on a page", "help/index.html", "<code>background: url&#40;&quot;/gone.webp&quot;&#41;</code>"],
    ["an import example on a page", "help/index.html", "<code>&commat;import &quot;/gone.css&quot;</code>"],
    ["a comment in a stylesheet", "_astro/extra.AAAAAAA1.css", "/* url&lpar;/gone.webp&rpar; */ body { color: red }"],
  ])("publishes a build where a file name is only an example in HTML codes: %s", async (_name, file, text) => {
    build("marketing", { ...marketing("AAAAAAA1"), "help/index.html": '<link rel="stylesheet" href="/_astro/extra.AAAAAAA1.css">', "_astro/extra.AAAAAAA1.css": "body { color: red }", [file]: text });
    await deploy();
    expect(contents("marketing")[file].text).toBe(text);
  });

  it.each([
    ["a style with coded quotes", "help/index.html", '<p style="background:url(&quot;/gone.webp&quot;)">Help</p>'],
    ["a style with a coded slash", "help/index.html", '<p style="background:url(&sol;gone.webp)">Help</p>'],
    ["a stylesheet", "_astro/extra.AAAAAAA1.css", 'body { background: url("/gone.webp") }'],
    ["an import in a stylesheet", "_astro/extra.AAAAAAA1.css", '@import "/gone.css";'],
  ])("refuses a build where a real address has no file: %s", async (_name, file, text) => {
    build("marketing", { ...marketing("AAAAAAA1"), "help/index.html": '<link rel="stylesheet" href="/_astro/extra.AAAAAAA1.css">', "_astro/extra.AAAAAAA1.css": "body { color: red }", [file]: text });
    await expect(deploy()).rejects.toThrow("which is not there");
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

describe("proof that a removed file is gone (review finding 3)", () => {
  const OLD = { web: "samples/old.webp", marketing: "samples/old.webp" };
  const url = (site) => `${stack.outputs[site === "web" ? "WebPublicUrl" : "MarketingPublicUrl"]}/samples/old.webp`;
  /** Both sites are live with an unused picture, which is then listed. "answer" replaces what the public address says about it. */
  const retireWith = async (site, answer, given = {}) => {
    retire({});
    // Each case starts on a site with no unfinished removal.
    for (const each of ["web", "marketing"]) rmSync(objectFile(dir, bucket(each), LOCK_KEY), { force: true });
    build(site, { ...(site === "web" ? web : marketing)("AAAAAAA1"), [OLD[site]]: "old picture" });
    await deploy();
    logs = [];
    retire({ [site]: [OLD[site]] });
    let asked = 0;
    const result = release(["retire", "PapaDevStack", "--apply"], {
      fetch: async (address) => {
        const { status, bytes, headers } = serve(dir, stack, address);
        const real = () => new Response(bytes, { status, headers });
        return address === url(site) ? (answer?.(asked++, real) ?? real()) : real();
      },
      ...given,
    });
    return result.then((value) => ({ ...value, asked }));
  };
  const say = (status, body, headers = {}) => new Response(status >= 300 && status < 400 ? null : body, { status, headers: { "content-type": "text/html", ...headers } });

  it("accepts the marketing site's own 404 page", async () => {
    expect((await retireWith("marketing")).applied).toBe(true);
    expect(serve(dir, stack, url("marketing")).status).toBe(404);
  });

  it("accepts the app's own fallback page", async () => {
    expect((await retireWith("web")).applied).toBe(true);
    expect(serve(dir, stack, url("web")).bytes.toString()).toBe(web("AAAAAAA1")["index.html"]);
  });

  it.each(["web", "marketing"])("refuses 200 with the old file on %s", async (site) => {
    await expect(retireWith(site, () => say(200, "old picture"))).rejects.toThrow("samples/old.webp is still served");
  });

  it.each(["web", "marketing"])("refuses 200 with unknown content on %s", async (site) => {
    await expect(retireWith(site, () => say(200, "<h1>Something else</h1>"))).rejects.toThrow("samples/old.webp");
  });

  it.each(["web", "marketing"].flatMap((site) => [500, 502, 503, 504, 403].map((status) => [site, status])))("refuses an error on %s: %i", async (site, status) => {
    await expect(retireWith(site, () => say(status, "Service error"))).rejects.toThrow(`samples/old.webp answered ${status}`);
  });

  it("refuses an answer that belongs to the other kind of site, or a 404 with another page", async () => {
    await expect(retireWith("web", () => say(404, "<h1>Not here</h1>"))).rejects.toThrow("answered 404");
    await expect(retireWith("marketing", () => say(404, "gateway: not found"))).rejects.toThrow("samples/old.webp");
    await expect(retireWith("marketing", () => say(200, "<h1>Not here</h1>"))).rejects.toThrow("answered 200");
  });

  it.each([301, 302, 307, 308])("refuses a redirect: %i", async (status) => {
    await expect(retireWith("marketing", () => say(status, null, { location: "https://site.example.com/" }))).rejects.toThrow(`answered ${status}`);
  });

  it.each(["TypeError", "TimeoutError"])("refuses when the address cannot be read: %s", async (name) => {
    await expect(retireWith("web", () => { throw Object.assign(new Error("no answer"), { name }); })).rejects.toThrow(`could not be read (${name})`);
  });

  it("knows the old file when it was stored compressed", async () => {
    build("marketing", { ...marketing("AAAAAAA1"), "samples/old.webp": "x" });
    await deploy();
    putObject(dir, bucket("marketing"), "samples/old.webp", gzipSync("old picture"), { ContentType: "image/webp", ContentEncoding: "gzip" });
    retire({ marketing: ["samples/old.webp"] });
    // fetch undoes the compression, so the answer holds the plain content.
    await expect(release(["retire", "PapaDevStack", "--apply"], { fetch: async (address) => (address === url("marketing") ? say(200, "old picture") : new Response("")) })).rejects.toThrow("is still served");
  });

  it("goes on after a short fault, once the removal is proved", async () => {
    const { applied, asked } = await retireWith("marketing", (n) => (n < 2 ? say(503, "busy") : undefined));
    expect([applied, asked]).toEqual([true, 3]);
  });

  it("stops after a limited time and does not record success", async () => {
    let asked = 0;
    await expect(retireWith("marketing", () => { asked += 1; return say(500, "broken"); })).rejects.toThrow("not as expected");
    expect(asked).toBeGreaterThan(1);
    expect(asked).toBeLessThan(100);
    expect(logs.join("\n")).not.toContain("gone from the public site");
    expect(lockState("marketing").last).toMatchObject({ result: "incomplete", unfinished: "retire" });
  });
});

describe("a removal that stopped halfway (review finding 4)", () => {
  const files = ["samples/old.webp", "samples/older.webp"];
  const setUp = async (listed = files.slice(0, 1)) => {
    build("marketing", { ...marketing("AAAAAAA1"), "samples/old.webp": "old picture", "samples/older.webp": "older picture" });
    await deploy();
    retire({ marketing: listed });
    forgetCalls();
  };
  const fault = (faults, more = {}) => { Object.assign(stack, { faults, staleCache: false }, more); saveStack(); };
  const again = (given) => release(["retire", "PapaDevStack", "--apply"], given);
  const removed = () => calls(dir).filter(({ action }) => action === "delete-object").map(({ key }) => key);
  const cleared = () => calls(dir).filter(({ action }) => action === "create-invalidation").length;
  const status = (key) => serve(dir, stack, `https://site.example.com/${key}`).status;

  it("does not report success on a second run while the old file is still public", async () => {
    await setUp();
    fault([{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }]);
    await expect(again()).rejects.toThrow("ServiceUnavailable");
    expect(keysOf(dir, bucket("marketing"))).not.toContain("samples/old.webp");
    expect(status("samples/old.webp")).toBe(200);
    const afterFirst = lockState("marketing");

    fault([], { staleCache: true });
    await expect(again()).rejects.toThrow("samples/old.webp is still served");
    expect(logs.join("\n")).not.toContain("gone from the public site");
    for (const lock of [afterFirst, lockState("marketing")]) expect(lock).toMatchObject({ state: "free", last: { result: "incomplete", unfinished: "retire" } });
  });

  it("finishes on a second run: clears the cache again, deletes nothing more and proves the removal", async () => {
    await setUp();
    fault([{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }]);
    await expect(again()).rejects.toThrow();
    fault([]);
    forgetCalls();
    await again();
    expect([removed(), cleared(), status("samples/old.webp")]).toEqual([[], 1, 404]);
    expect(lockState("marketing").last).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
    // The site is whole again, so a later copy of it can be used to go back.
    build("marketing", { ...marketing("AAAAAAA1"), "samples/older.webp": "older picture" });
    const { releaseId } = await deploy();
    await rollback(releaseId, "marketing");
  });

  it("checks a file that was not in storage before the first run", async () => {
    await setUp();
    fakeAws(dir, ["s3api", "delete-object", "--bucket", bucket("marketing"), "--key", "samples/old.webp"]);
    fault([], { staleCache: true });
    await expect(again()).rejects.toThrow("samples/old.webp is still served");
    // Nothing in storage changed, but the removal is not proved, so the record must say so.
    expect(lockState("marketing").last).toMatchObject({ result: "incomplete", unfinished: "retire" });
    fault([]);
    expect((await again()).applied).toBe(true);
  });

  it("goes on when only some of the files were deleted", async () => {
    await setUp(files);
    fault([{ command: "s3api delete-object", key: "samples/older.webp", code: "InternalError" }]);
    await expect(again()).rejects.toThrow("InternalError");
    expect(keysOf(dir, bucket("marketing"))).toContain("samples/older.webp");
    expect(keysOf(dir, bucket("marketing"))).not.toContain("samples/old.webp");
    fault([]);
    forgetCalls();
    await again();
    expect(removed()).toEqual(["samples/older.webp"]);
    expect(files.map(status)).toEqual([404, 404]);
  });

  it("goes on after a process that disappeared in the middle", async () => {
    await setUp();
    const { etag } = readObject(dir, bucket("marketing"), LOCK_KEY);
    putObject(dir, bucket("marketing"), LOCK_KEY, JSON.stringify({ state: "held", action: "retire", release: "gone", expiresAt: Date.parse("2026-12-26T23:59:00Z"), last: { release: "r1", commit: COMMIT, result: "published" } }), {});
    expect(readObject(dir, bucket("marketing"), LOCK_KEY).etag).not.toBe(etag);
    fakeAws(dir, ["s3api", "delete-object", "--bucket", bucket("marketing"), "--key", "samples/old.webp"]);
    await again();
    expect(status("samples/old.webp")).toBe(404);
    expect(lockState("marketing").last).toEqual({ release: "r1", commit: COMMIT, result: "published" });
  });

  it("does not turn an unfinished publish into a finished one", async () => {
    await setUp();
    const last = { release: "r2", commit: COMMIT, result: "incomplete" };
    putObject(dir, bucket("marketing"), LOCK_KEY, JSON.stringify({ state: "free", last }), {});
    await again();
    expect(lockState("marketing").last).toEqual(last);
  });

  it("can run again after success, and checks again", async () => {
    await setUp();
    const before = keysOf(dir, bucket("marketing")).filter((key) => key !== LOCK_KEY);
    for (const expected of [["samples/old.webp"], [], []]) {
      forgetCalls();
      logs = [];
      expect((await again()).applied).toBe(true);
      expect(removed()).toEqual(expected);
      expect(cleared()).toBe(1);
      expect(logs.join("\n")).toContain("1 listed file is gone from the public site");
    }
    expect(keysOf(dir, bucket("marketing")).filter((key) => key !== LOCK_KEY)).toEqual(before.filter((key) => key !== "samples/old.webp"));
  });

  it("stays unfinished when storage is right but the public check fails", async () => {
    await setUp();
    fault([], { staleCache: true });
    await expect(again()).rejects.toThrow("is still served");
    expect(removed()).toEqual(["samples/old.webp"]);
    expect(lockState("marketing").last.result).toBe("incomplete");
  });

  it("shows in a preview what is already out of storage and still needs its check", async () => {
    await setUp(files);
    fakeAws(dir, ["s3api", "delete-object", "--bucket", bucket("marketing"), "--key", "samples/old.webp"]);
    await release(["retire", "PapaDevStack"]);
    expect(logs.join("\n")).toContain("to delete: samples/older.webp");
    expect(logs.join("\n")).toContain("already out of storage, to check: samples/old.webp");
  });
});

describe("links that protect a file from removal (review finding 5)", () => {
  /** Publishes one extra page or file with this text beside the picture, lists the picture and tries to remove it. */
  const tryRemoving = async (site, key, extra) => {
    build(site, { ...(site === "web" ? web : marketing)("AAAAAAA1"), [key]: "old", ...extra });
    await deploy();
    retire({ [site]: [key] });
    return release(["retire", "PapaDevStack", "--apply"]);
  };
  const script = web("AAAAAAA1")["assets/index-AAAAAAA1.js"];
  const front = web("AAAAAAA1")["index.html"];

  it.each([
    // The address of about/index.html is /about, and /about/ also works. So both meanings of a relative link count.
    ["marketing", "a picture beside the page address", "old.webp", { "about/index.html": '<img src="./old.webp">' }],
    ["marketing", "the same without a dot", "old.webp", { "about/index.html": '<img src="old.webp">' }],
    ["marketing", "a parent path", "images/old.webp", { "docs/setup/index.html": '<img src="../images/old.webp">' }],
    ["marketing", "a nested path", "docs/img/deep/old.webp", { "docs/setup/index.html": '<img src="img/deep/old.webp">' }],
    ["marketing", "a path from the root", "images/old.webp", { "about/index.html": '<img src="/images/old.webp">' }],
    ["marketing", "a query and a fragment", "old.webp", { "about/index.html": '<img src="./old.webp?v=2#top">' }],
    ["marketing", "an encoded name", "old+2.webp", { "about/index.html": '<img src="./old%2B2.webp">' }],
    ["marketing", "an attribute with no quotes", "old.webp", { "about/index.html": "<img src=./old.webp alt=x>" }],
    ["marketing", "srcset", "old.webp", { "about/index.html": '<img srcset="./new.webp 1x, ./old.webp 2x">', "new.webp": "new" }],
    ["marketing", "a preload with imagesrcset", "old.webp", { "about/index.html": '<link rel="preload" as="image" imagesrcset="./old.webp 1x">' }],
    ["marketing", "poster", "old.webp", { "about/index.html": '<video poster="./old.webp"></video>' }],
    ["marketing", "a base address", "images/old.webp", { "about/index.html": '<base href="/images/"><img src="old.webp">' }],
    ["marketing", "the site's own full address", "old.webp", { "about/index.html": '<img src="https://site.example.com/old.webp">' }],
    ["marketing", "a style in the page", "old.webp", { "about/index.html": "<style>a{background:url(./old.webp)}</style>" }],
    ["marketing", "a stylesheet, from its own folder", "styles/img/old.webp", { "about/index.html": '<link href="/styles/main.css">', "styles/main.css": "a{background:url('img/old.webp?x#y')}" }],
    ["marketing", "a font", "fonts/old.woff2", { "about/index.html": '<link href="/styles/main.css">', "styles/main.css": "@font-face{src:url(../fonts/old.woff2)}" }],
    ["marketing", "a stylesheet that is imported", "styles/old.css", { "about/index.html": '<link href="/styles/main.css">', "styles/main.css": '@import "./old.css";' }],
    ["marketing", "a picture in an imported stylesheet", "styles/more/old.webp", { "about/index.html": '<link href="/styles/main.css">', "styles/main.css": '@import url("more/next.css");', "styles/more/next.css": "a{background:url(old.webp)}" }],
    ["marketing", "a relative page link", "talk/index.html", { "about/index.html": '<a href="./talk">Talk</a>' }],
    ["marketing", "a script in the page that opens it", "talk/index.html", { "about/index.html": "<script>location.href='/talk?from=about'</script>" }],
    ["marketing", "a script in the page, by file name", "talk/index.html", { "about/index.html": '<script>location.assign("/talk/index.html#top")</script>' }],
    ["marketing", "a script in the page, relative", "talk/index.html", { "about/index.html": '<script>open("./talk/")</script>' }],
    ["marketing", "the www address, which redirects to the site", "old.webp", { "about/index.html": '<img src="https://www.site.example.com/old.webp">' }],
    ["marketing", "a script in the page, by full address", "talk/index.html", { "about/index.html": '<script>open("https://site.example.com/talk")</script>' }],
    ["marketing", "a script file that opens it", "talk/index.html", { "about/index.html": '<script src="/scripts/go.js"></script>', "scripts/go.js": "location.href=`/talk`" }],
    ["marketing", "a script file, relative to the page", "docs/talk/index.html", { "docs/setup/index.html": '<script src="/scripts/go.js"></script>', "scripts/go.js": 'location.href="./talk"' }],
    ["web", "a relative path in the page", "old.webp", { "index.html": `${front}<img src="./old.webp">` }],
    ["web", "a script, relative to the page", "samples/old.webp", { "assets/index-AAAAAAA1.js": `${script};x="./samples/old.webp?v=1"` }],
    ["web", "a script, relative to itself", "assets/img/old.webp", { "assets/index-AAAAAAA1.js": `${script};new URL("img/old.webp",import.meta.url)` }],
    ["web", "a script that another script loads", "assets/old.js", { "assets/index-AAAAAAA1.js": `${script};import("./old.js")` }],
    ["web", "a relative address built from a name", "samples/old-800.webp", { "assets/index-AAAAAAA1.js": `${script};n="old";x=\`./samples/\${n}-800.webp\`` }],
    ["web", "an address built from a size", "samples/old-800.webp", { "assets/index-AAAAAAA1.js": `${script};x=\`/samples/old-\${w}.webp\`` }],
    ["web", "a folder joined to a full name", "samples/old.webp", { "assets/index-AAAAAAA1.js": `${script};x="/samples/"+"old.webp"` }],
    ["web", "an address in the main folder built from a name", "old.webp", { "assets/index-AAAAAAA1.js": `${script};n="old";x=\`/\${n}.webp\`` }],
    ["web", "a web manifest", "icons/old.png", { "index.html": `${front}<link rel="manifest" href="/site.webmanifest">`, "site.webmanifest": '{"icons":[{"src":"icons/old.png"}]}' }],
  ])("%s: keeps a file named by %s", async (site, _, key, extra) => {
    await expect(tryRemoving(site, key, extra)).rejects.toThrow(key);
    expect(keysOf(dir, bucket(site))).toContain(key);
    expect(calls(dir).filter(({ action }) => action === "delete-object")).toEqual([]);
  });

  it.each([
    ["marketing", "a picture on another host", "old.webp", { "about/index.html": '<img src="https://cdn.example.net/old.webp"><img src="//cdn.example.net/old.webp">' }],
    ["marketing", "the same name in another folder", "old.webp", { "about/index.html": '<img src="/images/old.webp">', "images/old.webp": "other" }],
    ["marketing", "links that are not files", "old.webp", { "about/index.html": '<a href="mailto:?subject=old.webp">m</a><a href="#old.webp">f</a><img src="data:image/webp;base64,AA">' }],
    ["marketing", "a picture on a host that only looks like www", "old.webp", { "about/index.html": '<img src="https://www.cdn.example.net/old.webp"><img src="https://wwwsite.example.com/old.webp">' }],
    ["marketing", "a style on another host", "old.webp", { "about/index.html": "<style>a{background:url(https://cdn.example.net/old.webp)}</style>" }],
    ["marketing", "a script that opens other pages", "talk/index.html", { "about/index.html": '<script>open("https://cdn.example.net/talk");open("/talks");open("/about/talk")</script>' }],
    ["web", "a script that names another host", "old.webp", { "assets/index-AAAAAAA1.js": `${script};x="https://cdn.example.net/old.webp"` }],
    ["web", "nothing at all", "samples/old.webp", {}],
  ])("%s: removes an unused file beside %s", async (site, _, key, extra) => {
    expect((await tryRemoving(site, key, extra)).applied).toBe(true);
    expect(keysOf(dir, bucket(site))).not.toContain(key);
  });

  it("reads the live page, not the new build", async () => {
    build("marketing", { ...marketing("AAAAAAA1"), "old.webp": "old", "about/index.html": '<img src="./old.webp">' });
    await deploy();
    build("marketing", marketing("AAAAAAA1"));
    retire({ marketing: ["old.webp"] });
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("about/index.html needs old.webp");
    await deploy();
    expect((await release(["retire", "PapaDevStack", "--apply"])).applied).toBe(true);
  });

  it("refuses a build with a relative link to a file that is not there", async () => {
    build("marketing", { ...marketing("AAAAAAA1"), "about/index.html": '<img src="./gone.webp">' });
    await expect(deploy()).rejects.toThrow("about/index.html needs gone.webp");
  });
});

describe("links that the second review found (finding 5)", () => {
  const front = web("AAAAAAA1")["index.html"];
  const packed = { gzip: gzipSync, br: brotliCompressSync, deflate: deflateSync, GZIP: gzipSync, "gzip, br": (text) => brotliCompressSync(gzipSync(text)) };
  const files = (site, key, extra) => ({ ...(site === "web" ? web : marketing)("AAAAAAA1"), ...(key ? { [key]: "{}" } : {}), ...extra });
  const deletions = () => calls(dir).filter(({ action }) => action === "delete-object").map(({ key }) => key);
  /** Publishes, then stores some files compressed, as another tool could have done. */
  const publish = async (site, key, extra, encoding) => {
    retire({});
    build(site, files(site, key, extra));
    await deploy();
    if (encoding) for (const [name, text] of Object.entries(extra)) {
      putObject(dir, bucket(site), name, packed[encoding](text), { ...readObject(dir, bucket(site), name).headers, ContentEncoding: encoding });
    }
    retire({ [site]: [key] });
    forgetCalls();
    logs = [];
  };
  /** The refusal, and then the removal after the link is really gone. */
  const refusesUntilUnused = async (site, key, extra, encoding) => {
    await publish(site, key, extra, encoding);
    const before = contents(site);
    const { last } = lockState(site);
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow(new RegExp(`(?:needs|can need|address of) ${key}`));
    expect(contents(site)).toEqual(before);
    expect(calls(dir).filter(({ action }) => ["delete-object", "create-invalidation"].includes(action))).toEqual([]);
    expect(lockState(site).last).toEqual(last);
    expect(logs.join("\n")).not.toContain("gone from the public site");

    // The same files without the link: the ones that held it now hold nothing.
    build(site, files(site, null, Object.fromEntries(Object.keys(extra).map((name) => [name, name === "index.html" ? front : " "]))));
    await deploy();
    forgetCalls();
    expect((await release(["retire", "PapaDevStack", "--apply"])).applied).toBe(true);
    expect(deletions()).toEqual([key]);
    expect(logs.join("\n")).toContain("1 listed file is gone from the public site");
  };
  const removes = async (site, key, extra, encoding) => {
    await publish(site, key, extra, encoding);
    expect((await release(["retire", "PapaDevStack", "--apply"])).applied).toBe(true);
    expect(deletions()).toEqual([key]);
  };
  const page = (text) => ({ "about/index.html": text });
  const loads = page('<script src="/loader.js"></script>');
  const based = page('<base href="/images/"><script src="/loader.js"></script>');

  it.each(Object.keys(packed))("A: reads a page stored as %s", async (encoding) => {
    // Long enough for a real compression: a short text can stay readable inside br.
    const html = `${"<p>Real product, real label, one clear idea.</p>\n".repeat(40)}<img src="./old.webp"><img alt="./old.web" src="./old.webp">`;
    expect(packed[encoding](html).includes('"./old.webp"')).toBe(false);
    await refusesUntilUnused("marketing", "old.webp", page(html), encoding);
  });
  it.each([
    ["css", { "main.css": "a{background:url(old.webp)}" }],
    ["js", { "loader.js": 'x="/old.webp"' }],
    ["svg", { "art.svg": '<svg><image href="old.webp"/></svg>' }],
    ["json", { "list.json": '{"src":"/old.webp"}' }],
    ["webmanifest", { "site.webmanifest": '{"icons":[{"src":"old.webp"}]}' }],
  ])("A: reads compressed %s on both sites", async (_, extra) => {
    for (const site of ["web", "marketing"]) await refusesUntilUnused(site, "old.webp", extra, "gzip");
  });
  it.each([
    ["damaged gzip", Buffer.from("not gzip"), { ContentEncoding: "gzip" }],
    ["cut gzip", gzipSync('<img src="./old.webp">').subarray(0, 20), { ContentEncoding: "gzip" }],
    ["damaged br", Buffer.from("not brotli"), { ContentEncoding: "br" }],
    ["an unknown compression", Buffer.from('<img src="./old.webp">'), { ContentEncoding: "zstd" }],
    ["compression that is not declared", gzipSync('<img src="./old.webp">'), {}],
  ])("A: refuses when a page has %s, and names the page", async (_, bytes, headers) => {
    await publish("marketing", "old.webp", {});
    putObject(dir, bucket("marketing"), "about/index.html", bytes, { ContentType: "text/html", ...headers });
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("about/index.html cannot be read");
    expect(keysOf(dir, bucket("marketing"))).toContain("old.webp");
    expect(deletions()).toEqual([]);
  });
  it("A: removes an unused file beside a compressed page", () => removes("marketing", "old.webp", page('<img src="/samples/ad.webp">'), "br"));
  it("A: goes back to the exact compressed bytes and headers, even of a file that it cannot read", async () => {
    await publish("marketing", "old.webp", page('<img src="./old.webp">'), "br");
    putObject(dir, bucket("marketing"), "contact/index.html", Buffer.from("other"), { ContentType: "text/html", ContentEncoding: "zstd" });
    const stored = () => ["about/index.html", "contact/index.html"].map((key) => { const { bytes, headers } = readObject(dir, bucket("marketing"), key); return [bytes.toString("hex"), headers]; });
    const before = stored();
    retire({});
    build("marketing", files("marketing", "old.webp", page("new")));
    const { releaseId } = await deploy();
    expect(stored()).not.toEqual(before);
    // The public check cannot pass for a compression that nobody can undo. It says so, after the files are back.
    await expect(rollback(releaseId, "marketing")).rejects.toThrow("contact/index.html");
    expect(stored()).toEqual(before);
    expect(logs.join("\n")).toContain("WARNING: contact/index.html cannot be read");
  });

  it.each([
    ["URL( )", "body { background: URL(../old.webp) }"],
    ["Url( ) with quotes", "body { background: Url( '../old.webp' ) }"],
    ["@IMPORT with quotes", '@IMPORT "../old.css";'],
    ["@Import URL( )", "@Import URL(../old.css);"],
  ])("B: finds %s in a stylesheet", (_, css) => refusesUntilUnused("marketing", css.includes("old.css") ? "old.css" : "old.webp", { ...page('<link href="/styles/main.css">'), "styles/main.css": css }));
  it.each([
    ["a style in the page", "<STYLE>a{background:URL(/old.webp)}</STYLE>"],
    ["a style attribute", '<p style="background:URL(/old.webp)">'],
  ])("B: finds URL( ) in %s", (_, html) => refusesUntilUnused("marketing", "old.webp", page(html)));
  it("B: does not count URL( ) on another host or in another folder", () =>
    removes("marketing", "old.webp", { "main.css": "a{background:URL(https://cdn.example.net/old.webp)}b{background:URL(img/old.webp)}", "img/old.webp": "x" }));

  it("C: counts an address in a script file from the base address of the page", () =>
    refusesUntilUnused("marketing", "images/old.webp", { ...based, "loader.js": 'new Image().src = "./old.webp";' }));
  it("C: the same in the app", () =>
    refusesUntilUnused("web", "images/old.webp", { "index.html": `<base href="/images/">${front}`, "loader.js": 'new Image().src = "./old.webp";' }));
  it.each(["images/old.webp", "photos/old.webp"])("C: counts for each page of a shared script: %s", (key) =>
    refusesUntilUnused("marketing", key, { ...based, "team/index.html": '<BASE target="_top"><BASE HREF="/photos/"><script src="/loader.js"></script>', "loader.js": 'new Image().src = "./old.webp";' }));
  it("C: finds a built address on a page with a base address", () =>
    refusesUntilUnused("marketing", "images/old.webp", { ...page('<base href="/images/start"><script src="/loader.js"></script>'), "loader.js": 'n="old";new Image().src=`./${n}.webp`' }));
  it("C: counts an import from the script itself", () =>
    refusesUntilUnused("marketing", "scripts/old.js", { ...page('<base href="/images/"><script type="module" src="/scripts/go.js"></script>'), "scripts/go.js": 'import "./old.js"' }));
  it.each([
    ["an import, from the page", "images/old.js", { ...based, "loader.js": 'import("./old.js");import a from "./old.js"', "old.js": " " }],
    ["import.meta.url, from the page", "images/old.webp", { ...based, "loader.js": 'new URL("./old.webp",import.meta.url)', "old.webp": "x" }],
    ["a page link, from the address without the base", "talk.webp", { ...page('<base href="/images/"><img src="talk.webp">'), "images/talk.webp": "x" }],
    ["a base on another host", "old.webp", page('<base href="https://cdn.example.net/"><img src="old.webp">')],
    ["a base in a comment", "images/old.webp", { ...page('<!-- <base href="/images/"> --><script src="/loader.js"></script>'), "loader.js": 'x="./old.webp"', "old.webp": "x" }],
  ])("C: does not count %s", (_, key, extra) => removes("marketing", key, extra));

  it.each([
    ["an escaped slash in JSON", "old.webp", { "list.json": '{"src":"\\/old.webp"}' }],
    ["a character code in JSON", "old.webp", { "list.json": '{"src":"\\u002fold.webp"}' }],
    ["an escaped slash in a script", "old.webp", page('<script>x="\\/old.webp"</script>')],
    ["an escape in CSS", "old.webp", { "main.css": 'a{background:url("old\\.webp")}' }],
    ["a longer character code in a script", "old.webp", page('<script>x="\\u{2f}old.webp"</script>')],
    ["a CSS string on two lines", "old.webp", { "main.css": 'a{background:url("ol\\\nd.webp")}' }],
    ["a page inside a page", "old.webp", page('<iframe srcdoc="<img src=&quot;/old.webp&quot;>"></iframe>')],
    ["a page inside a page, with no quotes", "old.webp", page('<iframe srcdoc="&lt;img src=/old.webp&gt;"></iframe>')],
    ["a page inside a page with a base address", "images/old.webp", page('<base href="/images/"><iframe srcdoc="<img src=old.webp>"></iframe>')],
    ["a redirect in the page", "talk/index.html", page('<meta http-equiv="refresh" content="0; URL=/talk">')],
    ["the stylesheet of an SVG", "old.css", { "art.svg": '<?xml-stylesheet href="old.css"?><svg></svg>' }],
  ])("keeps a file named by %s", (_, key, extra) => refusesUntilUnused("marketing", key, extra));

  const holders = [["a script file", (code) => ({ ...loads, "loader.js": code })], ["a script in the page", (code) => page(`<script>${code}</script>`)]];
  it.each(holders.flatMap(([where, hold]) => [
    ["./data.json", "data.json"], ["/data.json", "data.json"], ["data.json", "data.json"], ["./data.json?v=2#top", "data.json"],
    ["../files/data.json?v=2", "files/data.json"], ["https://site.example.com/data.json", "data.json"],
    ["/notes/old.txt", "notes/old.txt"], ["/feed/old.xml", "feed/old.xml"], ["./old.webmanifest", "old.webmanifest"], ["/old.ico", "old.ico"], ["/pages/old.html", "pages/old.html"],
  ].map(([address, key]) => [address, where, key, hold(`fetch("${address}")`)])))("D: keeps %s named by %s", (_, __, key, extra) => refusesUntilUnused("marketing", key, extra));
  it.each(["./data.json", "/data.json"])("D: keeps %s in the app", (address) => refusesUntilUnused("web", "data.json", { "loader.js": `fetch('${address}')` }));
  it.each([
    ["an attribute", page('<div data-src="./data.json"></div>')],
    ["another JSON file", { "list.json": '["data.json"]' }],
    ["a JSON file in another folder, from the page", { ...loads, "loader.js": 'fetch("/lists/all.json")', "lists/all.json": '["./data.json"]' }],
  ])("D: keeps a JSON file named by %s", (_, extra) => refusesUntilUnused("marketing", "data.json", extra));
  it.each([
    ["another folder", 'fetch("/other/data.json")', { "other/data.json": "{}" }],
    ["another host", 'fetch("https://cdn.example.net/data.json");fetch("//cdn.example.net/data.json")', {}],
    ["a longer name", 'fetch("/my-data.json")', { "my-data.json": "{}" }],
    ["nothing", "let a = 1", {}],
  ])("D: removes an unused JSON file beside %s", async (_, code, extra) => {
    for (const [, hold] of holders) await removes("marketing", "data.json", { "loader.js": " ", ...hold(code), ...extra });
  });
});

describe("links in llms.txt protect a page from removal", () => {
  const site = "https://site.example.com";
  /** A live page that only llms.txt names, listed for removal. */
  const publish = async (key, text, { file = "llms.txt", where = "marketing", encoding } = {}) => {
    retire({});
    const files = where === "web" ? { ...web("AAAAAAA1"), [key]: "old" } : { ...marketing("AAAAAAA1"), [key]: "<h1>Old</h1>" };
    build(where, { ...files, [file]: text });
    await deploy();
    if (encoding) putObject(dir, bucket(where), file, encoding(text), { ContentType: "text/plain", ContentEncoding: "gzip" });
    retire({ [where]: [key] });
    forgetCalls();
    logs = [];
  };
  const refuses = async (key, text, given = {}) => {
    const { file = "llms.txt", where = "marketing" } = given;
    await publish(key, text, given);
    const before = contents(where);
    const { last } = lockState(where);
    for (const mode of [[], ["--apply"]]) {
      await expect(release(["retire", "PapaDevStack", ...mode])).rejects.toThrow(`${where}: a file on the list can still be in use: ${file} can need ${key}. Nothing was deleted.`);
    }
    expect(contents(where)).toEqual(before);
    expect(calls(dir).filter(({ action }) => ["delete-object", "create-invalidation"].includes(action))).toEqual([]);
    expect(lockState(where).last).toEqual(last);
    expect(logs.join("\n")).not.toContain("gone from the public site");
  };
  const removes = async (key, text, given = {}) => {
    const { where = "marketing" } = given;
    await publish(key, text, given);
    await release(["retire", "PapaDevStack", "--apply"]);
    expect(calls(dir).filter(({ action }) => action === "delete-object").map(({ key: gone }) => gone)).toEqual([key]);
    expect(lockState(where).last.retiring ?? []).toEqual([]);
  };

  it.each([
    ["a full Markdown link", "old/index.html", `See [Old](${site}/old) for the status.`],
    ["a full Markdown link with a slash", "old/index.html", `See [Old](${site}/old/).`],
    ["a full Markdown link to the file", "old/index.html", `See [Old](${site}/old/index.html).`],
    ["the www. address", "old/index.html", "See [Old](https://www.site.example.com/old)."],
    ["capitals in the host", "old/index.html", "See [Old](HTTPS://Site.Example.com/old)."],
    ["a link from the root", "old/index.html", "- [Old](/old): the old page"],
    ["a link from the folder", "old/index.html", "- [Old](old)"],
    ["a link with a dot", "old/index.html", "- [Old](./old/)"],
    ["a link with two dots", "old/index.html", "- [Old](../old)"],
    ["a link with a title", "old/index.html", `- [Old](/old "The old page")`],
    ["a link in angle brackets", "old/index.html", "- [Old](</old>)"],
    ["a link with a part", "old/index.html", `- [Old](${site}/old#plans)`],
    ["a link with a query", "old/index.html", `- [Old](${site}/old?from=ai&amp;x=1)`],
    ["a relative link with both", "old/index.html", "- [Old](/old/?a=1#b)"],
    ["a link in a list of links", "old/index.html", "Read [the old page][1].\n\n[1]: /old"],
    ["an address in angle brackets", "old/index.html", `Read <${site}/old>.`],
    ["a plain address at the end of a sentence", "old/index.html", `Read ${site}/old. Then sign in.`],
    ["a plain address without https", "old/index.html", "Read site.example.com/old, then sign in."],
    ["an address in bold", "old/index.html", `Read **${site}/old**.`],
    ["an HTML link", "old/index.html", `<a href="/old">Old</a>`],
    ["an escaped name", "old_page/index.html", "- [Old](/old\\_page)"],
    ["a percent code", "old+page/index.html", "- [Old](/old%2Bpage)"],
    ["a folder with a dot", "v1.2/index.html", `- [Old](${site}/v1.2/)`],
    ["a folder with a dot, to the file", "v1.2/index.html", `- [Old](${site}/v1.2/index.html)`],
    ["a page deep in folders", "guides/2026/old/index.html", `- [Old](${site}/guides/2026/old)`],
    ["a page deep in a folder with a dot", "docs/v1.2/setup/index.html", "- [Old](/docs/v1.2/setup/?a#b)"],
    ["a picture", "samples/old.webp", `![Old](${site}/samples/old.webp)`],
    ["a file with no page", "guide.txt", `Read ${site}/guide.txt.`],
    ["an href with no quotes", "old/index.html", "<a href=/old>Old</a>"],
    ["an address that ends in an underscore", "old_/index.html", `See ${site}/old_`],
    ["an underscore that is only for the text", "old/index.html", `See _${site}/old_`],
    ["a broken character code in the same file", "old/index.html", "&#99999999999; &#xffffffff; [Old](/old)"],
  ])("refuses, for %s", (_, key, text) => refuses(key, `# Papa.\n\n${text}\n`));

  const DOTTED = "docs/v1.2/index.html";
  it.each([
    ["a link over three lines", "old/index.html", "[Old](\n  /old\n)"],
    ["a link over three lines in a quote", "old/index.html", "> [Old](\n>   /old\n> )"],
    ["a link over three lines in a quote in a quote", "old/index.html", "> > [Old](\n> >   /old\n> > )"],
    ["a link over three lines in a quote in a list", "old/index.html", "- > [Old](\n  >   /old\n  > )"],
    ["a link in a quote whose next line has no mark", "old/index.html", "> [Old](\n/old\n)"],
    ["a link in a quote with Windows line ends", "old/index.html", "> [Old](\r\n>   /old\r\n> )"],
    ["a link in angle brackets in a quote", "old/index.html", "> [Old](\n> </old>\n> )"],
    ["a link with a title on the next line in a quote", "old/index.html", '> [Old](\n> /old\n> "The old page")'],
    ["a picture link in a quote", "samples/old.webp", "> ![Old](\n>   /samples/old.webp\n> )"],
    ["a definition over two lines", "old/index.html", "Read [it][old].\n\n[old]:\n  /old"],
    ["a definition over two lines in a quote", "old/index.html", "> Read [it][old].\n>\n> [old]:\n>   /old"],
    ["a definition whose name has two lines, in a quote", "old/index.html", "> [the old\n> page]:\n> /old"],
    ["a definition in a list", "old/index.html", "- [old]: /old"],
    ["an HTML link over two lines", "old/index.html", '<a\n  href="/old">Old</a>'],
    ["an HTML link whose value is on the next line", "old/index.html", '<a href=\n  "/old">Old</a>'],
    ["an HTML link with a line end in its value", "old/index.html", '<a href="\n  /old\n">Old</a>'],
    ["an HTML link over two lines in a quote", "old/index.html", '> See <a\n>   href="/old">Old</a>.'],
    ["an HTML link with no quotes over two lines in a quote", "old/index.html", "> See <a class=x\n>   href=/old>Old</a>."],
    ["an HTML link with a line end in its value in a quote", "old/index.html", '> See <a href="\n>   /old\n> ">Old</a>.'],
    ["an HTML block over two lines in a quote", "old/index.html", '> <div>\n> <a\n>   href="/old">Old</a>\n> </div>'],
    ["an HTML picture over two lines in a quote", "samples/old.webp", '> <img alt="Old"\n>   src="/samples/old.webp">'],
    ["a relative link in a quote", "old/index.html", "> [Old](\n>   ./old/\n> )"],
    ["a full address in a quote", "old/index.html", `> [Old](\n>   ${site}/old\n> )`],
    ["a page deep in a folder with a dot, in a quote", DOTTED, "> [Old](\n>   /docs/v1.2/\n> )"],
    ["a dotted page as a definition in a quote", DOTTED, `> [old]:\n>   ${site}/docs/v1.2/index.html`],
    ["a query and a part in a quote", "old/index.html", "> [Old](\n>   /old?from=ai&amp;x=1#plans\n> )"],
    ["an HTML link with a query over two lines in a quote", DOTTED, '> See <a\n>   href="../docs/v1.2/?a=1#b">Old</a>.'],
    ["an HTML link whose value is on the next line in a quote", "old/index.html", '> See <a href=\n>   "/old">Old</a>.'],
  ])("refuses, for %s (lines and quotes)", (_, key, text) => refuses(key, `# Papa.\n\n${text}\n`));

  const OTHER = "https://other.example.net/view";
  const outside = [
    ["src in the query of another site", `[External](${OTHER}?src=/old#section)`],
    ["href in the query of another site", `[External](${OTHER}?href=/old#section)`],
    ["a second value in the query", `[External](${OTHER}?a=1&src=/old&href=/old)`],
    ["a coded & in the query", `[External](${OTHER}?a=1&amp;href=/old)`],
    ["the query of a plain address", `Read ${OTHER}?src=/old.`],
    ["the query of an address in angle brackets", `Read <${OTHER}?a=1;src=/old>.`],
    ["the path of an address in angle brackets", `Read <https://other.example.net/href=/old>.`],
    ["the query of a definition", `Read [it][1].\n\n[1]: ${OTHER}?src=/old`],
    ["the query of an HTML link", `<a href="${OTHER}?src=/old">External</a>`],
    ["the query of an HTML link with no quotes", `<a href=${OTHER}?href=/old>External</a>`],
    ["the query over several lines in a quote", `> [External](\n>   ${OTHER}?src=/old\n> )`],
    ["an address of this site in a list in the query", `[External](${OTHER}?pages=/a,site.example.com/old)`],
    ["the part after #", `[External](${OTHER}#src=/old)`],
  ];
  it.each(outside)("removes the page, for %s", (_, text) => removes("old/index.html", `# Papa.\n\n${text}\n`));
  it.each(outside)("refuses, for %s beside a real link", (_, text) => refuses("old/index.html", `# Papa.\n\n${text}\n\n> [Old](\n>   /old\n> )\n`));
  it.each([
    ["in the same line", `[External](${OTHER}?src=/x) and [Old](/old?src=/x)`],
    ["in one HTML tag", `<a data-from="${OTHER}?src=/x" href="/old">Old</a>`],
    ["after a comma", `${OTHER}?src=/x,${site}/old`],
    ["in a table with no spaces", `|${OTHER}?src=/x|site.example.com/old|`],
  ])("refuses, for a real link next to another site %s", (_, text) => refuses("old/index.html", `# Papa.\n\n${text}\n`));

  it.each([
    ["&num; before a part", "old/index.html", '<a href="/old&num;section">Old</a>'],
    ["&quest; before a query", "old/index.html", '<a href="/old&quest;ref=guide">Old</a>'],
    ["a decimal code before a part", "old/index.html", '<a href="/old&#35;section">Old</a>'],
    ["a decimal code with no semicolon", "old/index.html", '<a href="/old&#35section">Old</a>'],
    ["a hexadecimal code before a query", "old/index.html", '<a href="/old&#x3F;ref=guide">Old</a>'],
    ["a hexadecimal code in capitals", "old/index.html", '<a href="/old&#X23;section">Old</a>'],
    ["&sol; in the path", "old/index.html", '<a href="&sol;old&sol;">Old</a>'],
    ["&colon; in a full address", "old/index.html", '<a href="https&colon;//site.example.com/old">Old</a>'],
    ["&lowbar; in a name", "old_page/index.html", '<a href="/old&lowbar;page">Old</a>'],
    ["a hyphen as a code", "old-page/index.html", '<a href="/old&#45;page">Old</a>'],
    ["&plus; in a name", "old+page/index.html", '<a href="/old&plus;page">Old</a>'],
    ["a letter as a code", "old/index.html", '<a href="/&#111;&#x6c;d">Old</a>'],
    ["&NewLine; and &Tab;, which an address leaves out", "old/index.html", '<a href="&NewLine;/o&Tab;ld">Old</a>'],
    ["a relative link", "old/index.html", '<a href="&period;/old&num;a">Old</a>'],
    ["a full address", "old/index.html", `<a href="${site}/old&quest;a=1&amp;b=2&num;c">Old</a>`],
    ["a folder with a dot", "docs/v1.2/index.html", '<a href="/docs/v1&period;2/&num;a">Old</a>'],
    ["a page deep in folders", "guides/2026/old/index.html", '<a href="/guides&sol;2026&sol;old&quest;a">Old</a>'],
    ["a picture", "samples/old.webp", '<img alt="Old" src="/samples/old&period;webp&quest;v=2">'],
    ["single quotes", "old/index.html", "<a href='/old&num;section'>Old</a>"],
    ["no quotes", "old/index.html", "<a href=/old&num;section>Old</a>"],
    ["a tag over two lines in a quote", "old/index.html", '> See <a\n>   href="/old&num;section">Old</a>.'],
    ["a value over two lines in a quote", "old/index.html", '> See <a href="\n>   /old&quest;a&num;b">Old</a>.'],
    ["a Markdown link", "old/index.html", "[Old](/old&num;section)"],
    ["a Markdown link in a quote", "old/index.html", "> [Old](\n>   /old&quest;ref=guide\n> )"],
    ["a definition", "old/index.html", "Read [it][1].\n\n[1]: /old&num;section"],
    ["a broken code after the part", "old/index.html", '<a href="/old#&bogus;&#;&#x;">Old</a>'],
    ["a number that is no character, beside a real link", "old/index.html", '<a href="/x&#1114112;&#xD800;&#0;">X</a> <a href="/old&num;a">Old</a>'],
    ["another site with codes beside it", "old/index.html", '<a href="https&colon;//other.example.net/&quest;a">X</a> <a href="/old&num;a">Old</a>'],
  ])("refuses, for an HTML code: %s", (_, key, text) => refuses(key, `# Papa.\n\n${text}\n`));

  it.each([
    ["a link", "old/index.html", '<a href="/old&num;section">Old</a>'],
    ["a list of pictures", "samples/old.webp", '<img srcset="/samples/old&period;webp&quest;v=1 2x">'],
  ])("refuses, for an HTML code in a page: %s", async (_, key, text) => {
    await publish(key, `<h1>Help</h1>${text}`, { file: "help/index.html" });
    const before = contents("marketing");
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow(`help/index.html needs ${key}`);
    expect(contents("marketing")).toEqual(before);
    expect(calls(dir).filter(({ action }) => ["delete-object", "create-invalidation"].includes(action))).toEqual([]);
  });

  it("refuses, for a style whose bracket is written as a code", async () => {
    await publish("samples/old.webp", '<p style="background:url&lpar;/samples/old.webp&rpar;">Help</p>', { file: "help/index.html" });
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("help/index.html can need samples/old.webp");
    expect(Object.keys(contents("marketing"))).toContain("samples/old.webp");
    expect(calls(dir).filter(({ action }) => ["delete-object", "create-invalidation"].includes(action))).toEqual([]);
  });

  it.each([
    ["a name that does not exist", '<a href="/old&bogus;section">Other</a>'],
    ["a name with no semicolon that needs one", '<a href="/old&numsection">Other</a>'],
    ["a code with no digits", '<a href="/old&#;section">Other</a>'],
    ["a number that is no character", '<a href="/old&#1114112;">Other</a>'],
    ["a code that is itself written as a code", '<a href="/old&amp;num;section">Other</a>'],
    ["another site", '<a href="https&colon;&sol;&sol;other.example.net&sol;old&num;section">Other</a>'],
    ["this address in the query of another site", `<a href="https://other.example.net/view&quest;u=${site}/old&num;a">Other</a>`],
  ])("removes the page, for an HTML code: %s", (_, text) => removes("old/index.html", `# Papa.\n\n${text}\n`));

  const LIST = `${OTHER}?links=https://a.example,${site}/old`;
  const lists = [
    ["commas", `[Resources](${LIST})`],
    ["commas and more after it", `[Resources](${LIST},https://b.example)`],
    ["semicolons", `[Resources](${OTHER}?links=https://a.example;${site}/old)`],
    ["coded commas and &", `[Resources](${OTHER}?a=1&amp;links=https://a.example&comma;${site}/old)`],
    ["percent codes and commas", `[Resources](${OTHER}?a=%20x&links=https%3A%2F%2Fa.example,${site}/old)`],
    ["an escaped sign", `[Resources](${OTHER}?a\\_b=https://a.example,${site}/old)`],
    ["the part after #", `[Resources](${OTHER}#https://a.example,${site}/old)`],
    ["the path", `[Resources](https://other.example.net/https://a.example,${site}/old)`],
    ["an address with no https:", `[Resources](//other.example.net/view?links=https://a.example,${site}/old)`],
    ["an address with no https:, in HTML", `<a href="//other.example.net/view?links=https://a.example,${site}/old">Resources</a>`],
    ["a mail link", `[Mail](mailto:x?body=https://a.example,${site}/old)`],
    ["round brackets in it", `[Resources](${OTHER}?a=(1)&links=https://a.example,${site}/old)`],
    ["angle brackets around it", `[Resources](<${LIST}>)`],
    ["a title after it", `[Resources](${LIST} "All of them")`],
    ["a quote over several lines", `> [Resources](\n>   ${LIST}\n> )`],
    ["a picture", `![Resources](${LIST})`],
    ["a definition", `Read [it][1].\n\n[1]: ${LIST}`],
    ["a definition over two lines in a quote", `> [the list]:\n>   ${LIST}`],
    ["an address in angle brackets", `Read <${LIST}>.`],
    ["an HTML link", `<a href="${LIST}">Resources</a>`],
    ["an HTML link in single quotes", `<a href='${LIST}'>Resources</a>`],
    ["an HTML link with no quotes", `<a href=${LIST}>Resources</a>`],
    ["an HTML picture", `<img src="${LIST}">`],
    ["an HTML link over two lines in a quote", `> See <a\n>   href="${LIST}">Resources</a>.`],
  ];
  it.each(lists)("removes the page, for a list of addresses in another site's link: %s", (_, text) => removes("old/index.html", `# Papa.\n\n${text}\n`));
  it.each(lists)("refuses, for a list in another site's link beside a real link: %s", (_, text) => refuses("old/index.html", `# Papa.\n\n${text}\n\nRead ${site}/old.\n`));
  it.each([
    ["a Markdown link in the same line", `[Resources](${LIST}) and [Old](/old)`],
    ["a plain address in the same line", `[Resources](${LIST}) and ${site}/old`],
    ["a plain address with a comma right after it", `[Resources](${LIST}),${site}/old`],
    ["the text of the link", `[${site}/old](${LIST})`],
    ["the title of the link", `[Resources](${LIST} "${site}/old")`],
    ["a picture of another site in a real link", `[![Resources](${LIST})](/old)`],
    ["a real picture in a link to another site", `[![Old](/old)](${LIST})`],
    ["two HTML links in one line", `<a href="${LIST}">Resources</a><a href="/old">Old</a>`],
    ["two links in one HTML tag", `<img src="${LIST}" href="/old">`],
    ["the text between two HTML tags", `<a href="${LIST}">${site}/old</a>`],
    ["the line after an empty definition", `[1]: ${LIST}\n[2]: /old`],
    ["a plain list with commas", `https://a.example,${site}/old`],
    ["a plain list with semicolons", `https://a.example;${site}/old`],
  ])("refuses, for a list in another site's link and %s", (_, text) => refuses("old/index.html", `# Papa.\n\n${text}\n`));

  it("refuses for another text file, and for a text file of the app", async () => {
    await refuses("old/index.html", `Read [Old](/old).`, { file: "docs/llms-full.txt" });
    await refuses("old.webp", "See https://app.example.com/old.webp.", { where: "web" });
  });

  it("reads a compressed llms.txt, and refuses one that it cannot read", async () => {
    await refuses("old/index.html", "- [Old](/old)", { encoding: gzipSync });
    await publish("old/index.html", "- [Old](/old)", { encoding: (text) => Buffer.from(text) });
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("llms.txt cannot be read, so its links are not known");
    expect(calls(dir).filter(({ action }) => ["delete-object", "create-invalidation"].includes(action))).toEqual([]);
  });

  it("publishes a text file that it cannot read, and only stops a removal", async () => {
    retire({});
    build("marketing", { ...marketing("AAAAAAA1"), "old/index.html": "<h1>Old</h1>", "llms.txt": Buffer.from([0x23, 0xff, 0xfe]) });
    await deploy();
    expect(readObject(dir, bucket("marketing"), "llms.txt").bytes).toEqual(Buffer.from([0x23, 0xff, 0xfe]));
    retire({ marketing: ["old/index.html"] });
    forgetCalls();
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("llms.txt cannot be read, so its links are not known");
    expect(calls(dir).filter(({ action }) => ["delete-object", "create-invalidation"].includes(action))).toEqual([]);
  });

  it.each([
    ["no link at all", "old/index.html", "The old page has the word old in it, and /old too."],
    ["the same path on another site", "old/index.html", "- [Old](https://other.example.net/old)"],
    ["the same path on a host that starts the same", "old/index.html", "Read site.example.com.evil.example.net/old and https://site.example.com.evil.example.net/old."],
    ["the same path on the app", "old/index.html", "- [Old](https://app.example.com/old)"],
    ["this address inside the query of another site", "old/index.html", "- [Add](https://other.example.net/add?url=https%3A%2F%2Fsite.example.com%2Fold)"],
    ["an email address", "old/index.html", `- [Mail](mailto:old${"@"}site.example.com)`],
    ["another page with a longer name", "old/index.html", `- [Older](${site}/older) and [Old plans](/old/plans)`],
    ["the short address of a folder with a dot, which is not that page", "v1.2/index.html", `- [Old](${site}/v1.2)`],
  ])("removes the page, for %s", (_, key, text) => removes(key, `# Papa.\n\n${text}\n`));

  it("removes the page after an llms.txt without the link is published", async () => {
    await refuses("old/index.html", `- [Old](${site}/old)`);
    build("marketing", { ...marketing("AAAAAAA1"), "llms.txt": "# Papa. new" });
    await deploy();
    expect(serve(dir, stack, `${site}/old`).status).toBe(200);
    forgetCalls();
    await release(["retire", "PapaDevStack", "--apply"]);
    expect(calls(dir).filter(({ action }) => action === "delete-object").map(({ key }) => key)).toEqual(["old/index.html"]);
    expect(serve(dir, stack, `${site}/old`).status).toBe(404);
  });

  it("does not stop a publish for a link in llms.txt to a page that is not there", async () => {
    build("marketing", { ...marketing("AAAAAAA1"), "llms.txt": `- [Soon](${site}/soon)` });
    await deploy();
    expect(contents("marketing")["llms.txt"].text).toContain("/soon");
  });

  it("finds the links of the real llms.txt", () => {
    const text = readFileSync(path.join(HERE, "../apps/marketing/src/pages/llms.txt.ts"), "utf8").replaceAll("${SITE}", "https://heypapa.pro");
    const { may, needs } = references("marketing", "llms.txt", text, ["heypapa.pro"]);
    expect(needs).toEqual([]);
    const pages = ["product", "examples", "agencies", "in-house", "mcp", "pricing", "docs", "about"].map((name) => `${name}/index.html`);
    expect(may).toEqual(expect.arrayContaining(pages));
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

describe("a change of only the headers during a release", () => {
  const ALL = { ContentType: "text/plain", CacheControl: "max-age=60", ContentLanguage: "en", ContentDisposition: "inline", WebsiteRedirectLocation: "/there", Metadata: { note: "kept" } };
  const KEY = "robots.txt";
  const files = (site, version, title) => ({ ...(site === "web" ? web(version) : marketing(version, title)), [KEY]: `User-agent: ${site}` });
  /** Both sites live, with one file whose headers another tool has set. */
  const publish = async (site) => {
    for (const each of ["web", "marketing"]) build(each, files(each, "AAAAAAA1"));
    await deploy();
    putObject(dir, bucket(site), KEY, `User-agent: ${site}`, ALL);
    clearCache(dir, bucket(site));
    for (const each of ["web", "marketing"]) build(each, files(each, "BBBBBBB2", "two"));
    forgetCalls();
  };
  /** Writes the same content again with other headers. "sameDate" stands for two writes within one second. */
  const reheader = (site, headers, { key = KEY, sameDate = false } = {}) => {
    const { bytes, etag, modified } = readObject(dir, bucket(site), key);
    putObject(dir, bucket(site), key, bytes, headers);
    const when = sameDate ? new Date(modified) : new Date(Date.parse(modified) + 5000);
    utimesSync(objectFile(dir, bucket(site), key), when, when);
    expect(readObject(dir, bucket(site), key).etag).toBe(etag);
  };
  /** Does "work" once, just before or just after the first call that fits. */
  const around = (site, action, key, when, work) => {
    let done = false;
    return async (command) => {
      const fits = !done && command[1] === action && command.includes(bucket(site)) && (!key || command.includes(key));
      if (fits) done = true;
      if (fits && when === "before") work();
      const answer = fakeAws(dir, command);
      if (fits && when === "after") work();
      return answer;
    };
  };
  const written = () => calls(dir).filter(({ action, key }) => ["put-object", "delete-object", "create-invalidation"].includes(action) && key !== LOCK_KEY);
  const savedIds = () => readdirSync(releases()).sort();

  const variants = [
    ["Content-Type", { ...ALL, ContentType: "text/markdown" }],
    ["Cache-Control", { ...ALL, CacheControl: "no-store" }],
    ["Cache-Control, removed", { ...ALL, CacheControl: undefined }],
    ["Content-Encoding", { ...ALL, ContentEncoding: "identity" }],
    ["Content-Language", { ...ALL, ContentLanguage: "ms" }],
    ["Content-Disposition", { ...ALL, ContentDisposition: "attachment" }],
    ["the redirect", { ...ALL, WebsiteRedirectLocation: "/elsewhere" }],
    ["own metadata, added", { ...ALL, Metadata: { note: "kept", more: "new" } }],
    ["own metadata, changed", { ...ALL, Metadata: { note: "other" } }],
    ["own metadata, removed", { ...ALL, Metadata: {} }],
  ];
  const moments = [
    ["before the file is copied", "get-object", "before", false],
    ["after the file is copied", "get-object", "after", false],
    ["after the file is copied, within the same second", "get-object", "after", true],
  ];
  const cases = ["web", "marketing"].flatMap((site) => variants.flatMap(([what, headers]) => moments.map(([moment, action, when, sameDate]) => [site, what, moment, { headers, action, when, sameDate }])));

  it.each(cases)("%s: refuses the copy when %s changes %s", async (site, what, moment, { headers, action, when, sameDate }) => {
    await publish(site);
    const before = { web: lockState("web").last, marketing: lockState("marketing").last };
    const known = savedIds();
    const aws = around(site, action, KEY, when, () => reheader(site, headers, { sameDate }));
    await expect(deploy({ aws })).rejects.toThrow(`${site}: ${KEY} or its headers changed during the copy. Nothing was published or deleted.`);
    expect(written()).toEqual([]);
    expect(readObject(dir, bucket(site), KEY).headers).toEqual(JSON.parse(JSON.stringify(headers)));
    for (const each of ["web", "marketing"]) expect(lockState(each)).toMatchObject({ state: "free", last: before[each] });
    const [rejected] = savedIds().filter((id) => !known.includes(id));
    expect(existsSync(path.join(releases(), rejected, "manifest.json"))).toBe(false);
    await expect(rollback(rejected, site)).rejects.toThrow("the manifest is missing or changed");
    expect(written()).toEqual([]);
  });

  it.each(["web", "marketing"])("%s: finds a change that comes after the last look at the headers", async (site) => {
    await publish(site);
    const last = keysOf(dir, bucket(site)).filter((key) => key !== LOCK_KEY).at(-1);
    let looks = 0;
    const total = keysOf(dir, bucket(site)).length - 1;
    const aws = async (command) => {
      const answer = fakeAws(dir, command);
      if (command[1] === "head-object" && command.includes(bucket(site)) && (looks += 1) === total) reheader(site, { ContentType: "text/markdown" }, { key: last });
      return answer;
    };
    await expect(deploy({ aws })).rejects.toThrow(`${site}: the live files changed during the copy`);
    expect(written()).toEqual([]);
  });

  it.each(["web", "marketing"])("%s: goes on when nothing changes, and brings back the exact old headers", async (site) => {
    await publish(site);
    const before = contents(site);
    const { releaseId } = await deploy();
    expect(readObject(dir, bucket(site), KEY).headers).toEqual({ ContentType: "text/plain", Metadata: {} });
    expect(loadRelease(path.join(releases(), releaseId), { stack: stack.name, buckets: { web: bucket("web"), marketing: bucket("marketing") } }).sites[site].before[KEY].headers).toEqual(ALL);
    await rollback(releaseId, site);
    expect(contents(site)).toMatchObject(before);
    expect(readObject(dir, bucket(site), KEY).headers).toEqual(ALL);
  });

  it("works again after a refused copy, with the new headers in the next copy", async () => {
    await publish("marketing");
    const headers = { ...ALL, CacheControl: "no-store" };
    await expect(deploy({ aws: around("marketing", "get-object", KEY, "after", () => reheader("marketing", headers)) })).rejects.toThrow("changed during the copy");
    const { releaseId } = await deploy();
    await rollback(releaseId, "marketing");
    expect(readObject(dir, bucket("marketing"), KEY).headers).toEqual(headers);
  });

  it("cannot use a copy that stopped halfway", async () => {
    await publish("marketing");
    const known = savedIds();
    const aws = async (command) => {
      if (command[1] === "head-object") throw Object.assign(new Error("gone"), { stderr: "An error occurred (InternalError)" });
      return fakeAws(dir, command);
    };
    await expect(deploy({ aws })).rejects.toThrow("InternalError");
    const [stopped] = savedIds().filter((id) => !known.includes(id));
    await expect(rollback(stopped, "all")).rejects.toThrow("the manifest is missing or changed");
    expect(written()).toEqual([]);
  });

  it("refuses it in a rollback and in a removal too", async () => {
    await publish("marketing");
    const { releaseId } = await deploy();
    putObject(dir, bucket("marketing"), KEY, "User-agent: marketing", ALL);
    forgetCalls();
    const aws = () => around("marketing", "get-object", KEY, "after", () => reheader("marketing", { ...ALL, CacheControl: `max-age=${Math.random()}` }));
    await expect(rollback(releaseId, "marketing", { aws: aws() })).rejects.toThrow("changed during the copy");
    retire({ marketing: ["samples/ad.webp"] });
    await expect(release(["retire", "PapaDevStack", "--apply"], { aws: aws() })).rejects.toThrow("changed during the copy");
    expect(written()).toEqual([]);
  });

  // A release of both websites copies "web" first, so "web" can change while "marketing" is copied.
  const later = [
    ["web", "while the first marketing file is copied", "get-object", "404.html", "before"],
    ["web", "after the last marketing file is copied", "get-object", "sitemap.xml", "after"],
    ["marketing", "while its own files are copied", "get-object", KEY, "after"],
  ];
  const both = later.flatMap(([site, moment, action, key, when]) => variants.flatMap(([what, headers]) => [true, false].map((sameDate) => [site, what, moment, sameDate ? "within the same second" : "five seconds later", { headers, action, key, when, sameDate }])));
  const plain = async (command) => fakeAws(dir, command);
  const operations = {
    deploy: (aws = plain) => deploy({ aws }),
    rollback: (aws = plain, id) => rollback(id, "all", { aws }),
    "rollback without retired files": (aws = plain, id) => rollback(id, "all", { aws }, "--retired", "skip"),
    retire: (aws = plain) => { retire({ web: ["old.webp"], marketing: ["samples/old.webp"] }); return release(["retire", "PapaDevStack", "--apply"], { aws }); },
  };
  /** Both sites with a file that can be removed, one saved release to go back to, and other headers on KEY since then. */
  const publishBoth = async () => {
    for (const each of ["web", "marketing"]) build(each, { ...files(each, "AAAAAAA1"), [each === "web" ? "old.webp" : "samples/old.webp"]: "old" });
    await deploy();
    for (const each of ["web", "marketing"]) build(each, { ...files(each, "BBBBBBB2", "two"), [each === "web" ? "old.webp" : "samples/old.webp"]: "old" });
    const { releaseId } = await deploy();
    for (const each of ["web", "marketing"]) {
      putObject(dir, bucket(each), KEY, `User-agent: ${each}`, ALL);
      build(each, { ...files(each, "CCCCCCC3", "six"), [each === "web" ? "old.webp" : "samples/old.webp"]: "old" });
    }
    forgetCalls();
    return releaseId;
  };
  const refusesBoth = async (work, id, { site, key = KEY, headers }, message) => {
    const last = { web: lockState("web").last, marketing: lockState("marketing").last };
    const known = savedIds();
    await expect(work()).rejects.toThrow(message);
    expect(written()).toEqual([]);
    expect(readObject(dir, bucket(site), key)?.headers).toEqual(headers && JSON.parse(JSON.stringify(headers)));
    for (const each of ["web", "marketing"]) expect(lockState(each)).toMatchObject({ state: "free", last: last[each] });
    const [rejected] = savedIds().filter((name) => !known.includes(name));
    expect(existsSync(path.join(releases(), rejected, "manifest.json"))).toBe(false);
    expect(logs.join("\n")).not.toContain(rejected);
    for (const each of ["web", "marketing", "all"]) await expect(rollback(rejected, each)).rejects.toThrow("the manifest is missing or changed");
    expect(written()).toEqual([]);
  };

  it.each(both)("both sites: refuses the copy when %s changes %s %s, %s", async (site, what, moment, _, { headers, action, key, when, sameDate }) => {
    const id = await publishBoth();
    const aws = around("marketing", action, key, when, () => reheader(site, headers, { sameDate }));
    await refusesBoth(() => deploy({ aws }), id, { site, headers }, `${site}: ${KEY} or its headers changed during the copy. Nothing was published or deleted.`);
  });

  const changesOfHome = [
    ["Cache-Control", { ContentType: "text/html", CacheControl: "no-store" }],
    ["own metadata", { ContentType: "text/html", CacheControl: "max-age=0", Metadata: { note: "new" } }],
  ];
  it.each(Object.keys(operations).flatMap((name) => changesOfHome.flatMap(([what, headers]) => later.slice(0, 2).map(([, moment, action, key, when]) => [name, what, moment, { headers, action, key, when }]))))("%s: refuses when %s of the app home page changes %s", async (name, _, __, { headers, action, key, when }) => {
    const id = await publishBoth();
    const aws = around("marketing", action, key, when, () => reheader("web", headers, { key: "index.html" }));
    await refusesBoth(() => operations[name](aws, id), id, { site: "web", key: "index.html", headers: { Metadata: {}, ...headers } }, "web: index.html or its headers changed during the copy");
    // The next clean run has the new headers in its copy, and finishes.
    logs = [];
    const { releaseId } = await operations[name](undefined, id);
    const { sites } = loadRelease(path.join(releases(), releaseId), { stack: stack.name, buckets: { web: bucket("web"), marketing: bucket("marketing") } });
    expect(sites.web.before["index.html"].headers).toEqual({ Metadata: {}, ...headers });
    if (name === "deploy") {
      await rollback(releaseId, "web");
      expect(readObject(dir, bucket("web"), "index.html").headers).toEqual({ Metadata: {}, ...headers });
    }
  });

  it.each([
    ["new content", () => putObject(dir, bucket("web"), "index.html", "other", { ContentType: "text/html" }), { key: "index.html", headers: { ContentType: "text/html", Metadata: {} } }, "web: index.html or its headers changed during the copy"],
    ["a new file", () => putObject(dir, bucket("web"), "new.txt", "new", { ContentType: "text/plain" }), { key: "new.txt", headers: { ContentType: "text/plain", Metadata: {} } }, "web: the live files changed during the copy"],
    ["a removed file", () => { rmSync(objectFile(dir, bucket("web"), "old.webp")); rmSync(`${objectFile(dir, bucket("web"), "old.webp")}.headers`); }, { key: "old.webp", headers: undefined }, "during the copy"],
  ])("both sites: refuses %s on the app while marketing is copied", async (_, change, after, message) => {
    const id = await publishBoth();
    const missing = after.headers === undefined ? /NoSuchKey|404|Not Found|during the copy/ : message;
    await refusesBoth(() => deploy({ aws: around("marketing", "get-object", "404.html", "before", change) }), id, { site: "web", ...after }, missing);
  });

  it("both sites: finds a change of the first site that comes after its last look at the headers", async () => {
    const id = await publishBoth();
    const total = ["web", "marketing"].reduce((sum, site) => sum + keysOf(dir, bucket(site)).filter((key) => key !== LOCK_KEY).length, 0);
    const headers = { ContentType: "text/html", CacheControl: "no-store" };
    let looks = 0;
    const aws = async (command) => {
      const answer = fakeAws(dir, command);
      if (command[1] === "head-object" && !command.includes(LOCK_KEY) && (looks += 1) === total) reheader("web", headers, { key: "index.html" });
      return answer;
    };
    await refusesBoth(() => deploy({ aws }), id, { site: "web", key: "index.html", headers: { ...headers, Metadata: {} } }, "web: the live files changed during the copy");
  });

  it("both sites: copies everything first, then looks at everything, then lists both, and only then writes", async () => {
    await publishBoth();
    await deploy();
    const all = calls(dir).filter(({ service, key }) => service === "s3api" && key !== LOCK_KEY);
    const first = all.slice(0, all.findIndex(({ action }) => action === "put-object"));
    const looks = first.map(({ action }) => action);
    const lastCopy = looks.lastIndexOf("get-object");
    expect(looks.indexOf("head-object")).toBeGreaterThan(lastCopy);
    const live = looks.filter((action) => action === "get-object").length;
    expect(looks.slice(lastCopy + 1, lastCopy + 1 + live)).toEqual(Array(live).fill("head-object"));
    expect(first.slice(lastCopy + 1 + live, lastCopy + 3 + live).map(({ action, bucket: name }) => [action, name]).sort()).toEqual([["list-objects-v2", bucket("marketing")], ["list-objects-v2", bucket("web")]]);
  });

  it("both sites: goes on when nothing changes, for a release, a rollback and a removal", async () => {
    const id = await publishBoth();
    for (const work of Object.values(operations)) await work(undefined, id);
    expect(lockState("web").state).toBe("free");
    expect(JSON.stringify([lockState("web"), lockState("marketing")])).not.toContain("incomplete");
    expect(keysOf(dir, bucket("web"))).not.toContain("old.webp");
    expect(keysOf(dir, bucket("marketing"))).not.toContain("samples/old.webp");
  });

  it("a preview refuses it too, and one website alone is not stopped by the other", async () => {
    const id = await publishBoth();
    const change = () => around("marketing", "get-object", "404.html", "before", () => reheader("web", { ContentType: "text/html", CacheControl: `max-age=${savedIds().length}` }, { key: "index.html" }));
    await expect(release(["deploy", "PapaDevStack"], { aws: change() })).rejects.toThrow("web: index.html or its headers changed during the copy");
    expect(calls(dir).filter(({ action }) => /put|delete|create/.test(action))).toEqual([]);
    await rollback(id, "marketing", { aws: change() });
    expect(contents("marketing")["about/index.html"]).toBeDefined();
  });

  it.each([true, false])("does not replace a file whose headers changed after the copy (same second: %s)", async (sameDate) => {
    await publish("marketing");
    const headers = { ...ALL, CacheControl: "no-store" };
    await expect(deploy({ afterBackup: () => reheader("marketing", headers, { sameDate }) })).rejects.toThrow(`${KEY} or its headers are not as in the copy. Something else changed it`);
    expect(readObject(dir, bucket("marketing"), KEY).headers).toEqual(headers);
    const sent = calls(dir).filter(({ action, bucket: name }) => action === "put-object" && name === bucket("marketing")).map(({ key }) => key);
    expect(sent).not.toContain(KEY);
    expect(sent).not.toContain("index.html");
  });

  it("publishes no page when the headers of an unchanged picture changed after the copy", async () => {
    await publish("marketing");
    await expect(deploy({ afterBackup: () => reheader("marketing", { ContentType: "image/png" }, { key: "samples/ad.webp" }) })).rejects.toThrow("samples/ad.webp is not in storage as expected. No page was published.");
    expect(puts().filter(isEntry)).toEqual([]);
  });

  it("does not delete a file whose headers changed after the copy", async () => {
    build("marketing", { ...marketing("AAAAAAA1"), "samples/old.webp": "old" });
    await deploy();
    retire({ marketing: ["samples/old.webp"] });
    forgetCalls();
    await expect(release(["retire", "PapaDevStack", "--apply"], { afterBackup: () => reheader("marketing", { ContentType: "image/png" }, { key: "samples/old.webp" }) })).rejects.toThrow("samples/old.webp or its headers are not as in the copy");
    expect(written()).toEqual([]);
    expect(keysOf(dir, bucket("marketing"))).toContain("samples/old.webp");
    // The next run makes a new copy and finishes.
    await release(["retire", "PapaDevStack", "--apply"]);
    expect(keysOf(dir, bucket("marketing"))).not.toContain("samples/old.webp");
  });

  it("asks S3 once more for each live file, and once more for each file that it replaces", async () => {
    await publish("marketing");
    const live = keysOf(dir, bucket("marketing")).filter((key) => key !== LOCK_KEY);
    await deploy();
    const mine = calls(dir).filter(({ bucket: name, key }) => name === bucket("marketing") && key !== LOCK_KEY);
    const heads = mine.filter(({ action }) => action === "head-object").length;
    const sent = mine.filter(({ action }) => action === "put-object").map(({ key }) => key);
    expect(heads).toBe(live.length + sent.length + sent.filter((key) => live.includes(key)).length);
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

/** Follows the way back that the tool printed: previews it, then runs it with --apply. Returns the commands. */
async function followAdvice(lines, given) {
  const commands = lines.flatMap((line) => line.match(/preview this: (.*)$/)?.[1] ?? []);
  // The first version of the tool named only an id. This keeps the tests honest against it: they follow that id.
  const id = lines.join("\n").match(/saved release (\d{8}T\d{6}Z-[0-9a-f]{8})/)?.[1];
  if (!commands.length && id) commands.push(`node scripts/static-release.mjs rollback PapaDevStack --release ${id} --site all`);
  for (const command of commands) {
    const [settings, args] = command.split("node scripts/static-release.mjs ");
    const env = Object.fromEntries([...settings.matchAll(/(\w+)=(?:'([^']*)'|(\S+))/g)].map(([, name, a, b]) => [name, a ?? b]));
    for (const more of [[], ["--apply"]]) await release([...args.split(" "), ...more], { ...given, ...(settings ? { env } : {}) });
  }
  return commands;
}
const setFaults = (faults, more = {}) => { Object.assign(stack, { faults, staleCache: false }, more); saveStack(); };
const deletions = () => calls(dir).filter(({ action }) => action === "delete-object").map(({ key }) => key);

describe("a removal that is not finished stays open (third review, finding 1)", () => {
  const OLD = "samples/old.webp";
  const OLDER = "samples/older.webp";
  const pictures = { [OLD]: "old picture", [OLDER]: "older picture" };
  const retireNow = (given) => release(["retire", "PapaDevStack", "--apply"], given);
  const isPublic = (key, site = "marketing") => serve(dir, stack, `${stack.outputs[site === "web" ? "WebPublicUrl" : "MarketingPublicUrl"]}/${key}`).bytes.toString() === pictures[key];
  const open = (site = "marketing") => lockState(site).last?.retiring;
  /** A copy of both sites from before the removal. */
  const copyWithOld = () => readdirSync(releases()).find((name) => {
    const { sites } = JSON.parse(readFileSync(path.join(releases(), name, "manifest.json")));
    return sites.web && sites.marketing?.before[OLD];
  });
  const accessDenied = { command: "cloudfront wait", code: "AccessDenied" };
  /** The pictures leave storage, but CloudFront still serves them, so the removal fails. */
  const stuck = async (keys = [OLD], sites = ["marketing"], faults = []) => {
    const files = { web: web("AAAAAAA1"), marketing: marketing("AAAAAAA1") };
    for (const site of sites) build(site, { ...files[site], ...pictures });
    await deploy();
    retire(Object.fromEntries(sites.map((site) => [site, keys])));
    for (const site of sites) build(site, files[site]);
    if (keys.length === 1) for (const site of sites) build(site, { ...files[site], [OLDER]: pictures[OLDER] });
    await deploy();
    setFaults(faults, { staleCache: true });
    await expect(retireNow()).rejects.toThrow("is still served");
    // The edge keeps the pictures, and takes every other change.
    setFaults(faults);
    keepAtEdge(keys, sites);
    logs = [];
    forgetCalls();
  };
  /** CloudFront takes new files but goes on serving these. */
  let edge = [];
  const keepAtEdge = (keys, sites) => { edge = sites.flatMap((site) => keys.map((key) => `${stack.outputs[site === "web" ? "WebPublicUrl" : "MarketingPublicUrl"]}/${key}`)); };
  const stale = async (url) => {
    if (edge.includes(url)) return new Response(pictures[url.slice(url.indexOf("samples/"))], { status: 200, headers: { "content-type": "image/webp" } });
    const { status, bytes, headers } = serve(dir, stack, url);
    return new Response(bytes, { status, headers });
  };
  beforeEach(() => { edge = []; });
  const keep = (...more) => ({ ...marketing(...more), [OLDER]: pictures[OLDER] });

  it("a later publish succeeds, but the removal stays open and is named", async () => {
    await stuck();
    build("marketing", keep("BBBBBBB2", "two"));
    expect((await deploy({ fetch: stale })).applied).toBe(true);
    expect(lockState("marketing").last).toMatchObject({ commit: COMMIT, result: "incomplete", unfinished: "retire", was: "published", retiring: [OLD] });
    expect(logs.join("\n")).toMatch(/marketing: WARNING: a removal is not finished.*samples\/old\.webp.*retire PapaDevStack --apply/);
    expect(deletions()).toEqual([]);
    await expect(retireNow({ fetch: stale })).rejects.toThrow("samples/old.webp is still served");
    expect(open()).toEqual([OLD]);
  });

  it("a publish that changes nothing does not close it", async () => {
    await stuck();
    await deploy({ fetch: stale });
    expect(puts()).toEqual([]);
    expect(open()).toEqual([OLD]);
  });

  it("a publish that stops halfway keeps both facts apart: publish and removal", async () => {
    await stuck();
    build("marketing", keep("BBBBBBB2", "two"));
    setFaults([{ command: "s3api put-object", key: "index.html", code: "InternalError" }]);
    await expect(deploy({ fetch: stale })).rejects.toThrow("InternalError");
    expect(lockState("marketing").last).toMatchObject({ was: "incomplete", retiring: [OLD] });
    setFaults([]);
    edge = [];
    await retireNow();
    // The removal is proved. The publish is still not finished.
    expect(lockState("marketing").last).toMatchObject({ result: "incomplete" });
    expect(open()).toBeUndefined();
    await deploy();
    expect(lockState("marketing").last).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
  });

  it("a rollback with --retired skip does not close it, and the emergency way back stays open", async () => {
    await stuck();
    const id = copyWithOld();
    expect((await rollback(id, "marketing", { fetch: stale }, "--retired", "skip")).applied).toBe(true);
    expect(open()).toEqual([OLD]);
    expect(lockState("marketing").last.was).toBe("published");
    expect(contents("marketing")[OLD]).toBeUndefined();
    expect(deletions()).toEqual([]);
  });

  it("the owner can restore the file with a clear choice, and the removal still stays open", async () => {
    await stuck();
    const id = copyWithOld();
    await expect(rollback(id, "marketing")).rejects.toThrow("--retired skip or --retired restore");
    await rollback(id, "marketing", {}, "--retired", "restore");
    expect(isPublic(OLD)).toBe(true);
    expect(open()).toEqual([OLD]);
  });

  it("a second failed removal keeps it open, and a third run closes it without another deletion", async () => {
    await stuck();
    await expect(retireNow({ fetch: stale })).rejects.toThrow("is still served");
    expect(open()).toEqual([OLD]);
    await retireNow();
    expect(deletions()).toEqual([]);
    expect(isPublic(OLD)).toBe(false);
    expect(lockState("marketing").last).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
  });

  it("closes only the files that are proved gone, and names the rest", async () => {
    await stuck([OLD, OLDER]);
    expect(open()).toEqual([OLD, OLDER]);
    keepAtEdge([OLDER], ["marketing"]);
    await expect(retireNow({ fetch: stale })).rejects.toThrow("samples/older.webp is still served");
    expect(open()).toEqual([OLDER]);
    await deploy({ fetch: stale });
    expect(open()).toEqual([OLDER]);
    await retireNow();
    expect(open()).toBeUndefined();
  });

  it("keeps the two websites apart", async () => {
    await stuck([OLD, OLDER], ["web", "marketing"]);
    keepAtEdge([OLD, OLDER], ["web"]);
    await expect(retireNow({ fetch: stale })).rejects.toThrow("web: the public site is not as expected");
    expect(open("web")).toEqual([OLD, OLDER]);
    keepAtEdge([OLD], ["marketing"]);
    await expect(retireNow({ fetch: stale })).rejects.toThrow("marketing: the public site is not as expected");
    expect([open("web"), open("marketing")]).toEqual([undefined, [OLD]]);
    await deploy({ fetch: stale });
    expect([lockState("web").last.result, open("marketing")]).toEqual(["published", [OLD]]);
  });

  it.each([
    ["before the first deletion", "delete-object"],
    ["after the deletion", "create-invalidation"],
  ])("survives a process that disappears %s, and a publish after its lock ran out", async (_name, step) => {
    build("marketing", { ...marketing("AAAAAAA1"), ...pictures });
    await deploy();
    build("marketing", keep("AAAAAAA1"));
    retire({ marketing: [OLD] });
    await deploy();
    // From this call on nothing is written any more, as when the machine is gone.
    let dead = false;
    await expect(retireNow({ aws: async (command) => {
      if (command[1] === step) dead = true;
      if (dead) throw new Error("the process is gone");
      return fakeAws(dir, command);
    } })).rejects.toThrow("the process is gone");
    expect(lockState("marketing")).toMatchObject({ state: "held", last: { retiring: [OLD] } });
    const later = { time: Date.parse("2026-12-27T01:01:00Z"), fetch: stale };
    await expect(deploy({ ...later, time: Date.parse("2026-12-27T00:30:00Z") })).rejects.toThrow("Another release is running");
    keepAtEdge([OLD], ["marketing"]);
    await deploy(later);
    expect(open()).toEqual([OLD]);
    await expect(retireNow(later)).rejects.toThrow("is still served");
    await retireNow();
    expect(open()).toBeUndefined();
  });

  it("survives a publish that disappears after it", async () => {
    await stuck();
    build("marketing", keep("BBBBBBB2", "two"));
    let dead = false;
    await expect(deploy({ aws: async (command) => {
      if (command[1] === "put-object" && command.includes("index.html")) dead = true;
      if (dead) throw new Error("the process is gone");
      return fakeAws(dir, command);
    } })).rejects.toThrow();
    expect(lockState("marketing")).toMatchObject({ state: "held", last: { was: "incomplete", retiring: [OLD] } });
    await deploy({ time: Date.parse("2026-12-27T01:01:00Z"), fetch: stale });
    expect(lockState("marketing").last).toMatchObject({ was: "published", retiring: [OLD] });
  });

  it("does not lose it when the file leaves the list", async () => {
    await stuck();
    retire({});
    await deploy({ fetch: stale });
    expect(open()).toEqual([OLD]);
    logs = [];
    forgetCalls();
    await release(["retire", "PapaDevStack"]);
    expect(logs.join("\n")).toContain("already out of storage, to check: samples/old.webp");
    expect(changes()).toEqual([]);
    await expect(retireNow({ fetch: stale })).rejects.toThrow("samples/old.webp is still served");
    await retireNow();
    expect(open()).toBeUndefined();
    logs = [];
    expect((await retireNow()).applied).toBe(false);
    expect(logs.join("\n")).toContain("Nothing is listed");
  });

  it("does not let a build bring the file back, also when it left the list", async () => {
    await stuck();
    retire({});
    build("marketing", { ...keep("BBBBBBB2", "two"), [OLD]: pictures[OLD] });
    await expect(deploy()).rejects.toThrow("the build has files whose removal is not finished: samples/old.webp");
    const id = copyWithOld();
    await expect(rollback(id, "marketing")).rejects.toThrow("--retired skip or --retired restore");
    expect(puts()).toEqual([]);
    expect(open()).toEqual([OLD]);
  });

  it("works for the a11-dev role, which cannot see the cache clear finish", async () => {
    await stuck([OLD], ["marketing"], [accessDenied]);
    await deploy({ fetch: stale });
    expect(open()).toEqual([OLD]);
    await expect(retireNow({ fetch: stale })).rejects.toThrow("is still served");
    await retireNow();
    expect(logs.join("\n")).toContain("cannot read the state of the cache clear");
    expect(open()).toBeUndefined();
  });

  it("no command reports the removal as done while the file is public", async () => {
    await stuck();
    const id = copyWithOld();
    for (const step of [() => deploy({ fetch: stale }), () => rollback(id, "all", { fetch: stale }, "--retired", "skip"), () => retireNow({ fetch: stale }).catch(() => {}), () => deploy({ fetch: stale })]) {
      logs = [];
      await step();
      expect(open()).toEqual([OLD]);
      expect(lockState("marketing").last.result).toBe("incomplete");
      expect(logs.join("\n")).not.toContain("gone from the public site");
      expect(logs.join("\n")).toContain("WARNING: a removal is not finished");
    }
  });
});

describe("the way back that the tool prints (third review, finding 2)", () => {
  let first;
  const failAt = (site, key = "index.html") => async (command) => {
    if (command[1] === "put-object" && command.includes(bucket(site)) && command.includes(key)) throw Object.assign(new Error("InternalError"), { stderr: "InternalError" });
    return fakeAws(dir, command);
  };
  const change = (version, title) => { build("web", web(version)); build("marketing", marketing(version, title)); };
  /** Files of the first release, with contents and headers. Newer versioned files may stay beside them. */
  const isFirst = (...sites) => { for (const site of sites) expect(contents(site)).toMatchObject(first[site]); };
  beforeEach(async () => {
    await deploy();
    putObject(dir, bucket("marketing"), "robots.txt", "User-agent: *", { ContentType: "text/plain", CacheControl: "max-age=60", ContentLanguage: "en", Metadata: { note: "kept" } });
    first = { web: contents("web"), marketing: contents("marketing") };
    change("BBBBBBB2", "two");
    logs = [];
  });
  const run2 = async (work) => { logs = []; await work(); const lines = logs; logs = []; return lines; };

  it("after a normal publish", async () => {
    const lines = await run2(deploy);
    expect(await followAdvice(lines)).toHaveLength(1);
    isFirst("web", "marketing");
  });

  it("after a publish that stopped halfway, at once", async () => {
    const lines = await run2(() => expect(deploy({ aws: failAt("marketing") })).rejects.toThrow("InternalError"));
    await followAdvice(lines);
    isFirst("web", "marketing");
  });

  it("after a publish that stopped halfway and a good second run", async () => {
    await expect(deploy({ aws: failAt("marketing") })).rejects.toThrow("InternalError");
    const lines = await run2(deploy);
    expect(contents("marketing")["index.html"].text).toContain("two");
    await followAdvice(lines);
    isFirst("web", "marketing");
    expect(contents("marketing")["robots.txt"]).toEqual(first.marketing["robots.txt"]);
  });

  it("after several stopped publishes and a good one", async () => {
    await expect(deploy({ aws: failAt("marketing") })).rejects.toThrow("InternalError");
    change("CCCCCCC3", "three");
    await expect(deploy({ aws: failAt("web") })).rejects.toThrow("InternalError");
    await expect(deploy({ aws: failAt("marketing", "llms.txt") })).rejects.toThrow("InternalError");
    const lines = await run2(deploy);
    await followAdvice(lines);
    isFirst("web", "marketing");
  });

  it("after a process that disappeared, once its lock ran out", async () => {
    let dead = false;
    await expect(deploy({ aws: async (command) => {
      if (command.includes("llms.txt")) dead = true;
      if (dead) throw new Error("the process is gone");
      return fakeAws(dir, command);
    } })).rejects.toThrow("the process is gone");
    expect(lockState("marketing").state).toBe("held");
    const lines = await run2(() => deploy({ time: Date.parse("2026-12-27T01:01:00Z") }));
    await followAdvice(lines, { time: Date.parse("2026-12-27T02:30:00Z") });
    isFirst("web", "marketing");
  });

  it("a process that disappeared before its first change leaves a complete site", async () => {
    await expect(deploy({ aws: async (command) => {
      if (command[1] === "put-object" && !command.includes("--if-none-match") && existsSync(path.join(dir, "gone"))) throw new Error("the process is gone");
      return fakeAws(dir, command);
    }, afterBackup: () => { writeFileSync(path.join(dir, "gone"), ""); throw new Error("the process is gone"); } })).rejects.toThrow("the process is gone");
    expect(lockState("web")).toMatchObject({ state: "held", changed: false, last: { result: "published" } });
    const lines = await run2(() => deploy({ time: Date.parse("2026-12-27T01:01:00Z") }));
    await followAdvice(lines, { time: Date.parse("2026-12-27T02:30:00Z") });
    isFirst("web", "marketing");
  });

  it.each([["web", "marketing"], ["marketing", "web"]])("when only %s stopped, it names one copy for each site", async (site, other) => {
    // Only this site has a new version in the first run, so the other one stays complete.
    build(other, (other === "web" ? web : marketing)("AAAAAAA1"));
    putObject(dir, bucket("marketing"), "robots.txt", "User-agent: *", { ContentType: "text/plain", Metadata: {} });
    first.marketing = contents("marketing");
    await expect(deploy({ aws: failAt(site) })).rejects.toThrow("InternalError");
    expect([lockState(site).last.result, lockState(other).last.result]).toEqual(["incomplete", "published"]);
    // The second run changes both sites.
    change("BBBBBBB2", "two");
    const lines = await run2(deploy);
    expect(await followAdvice(lines)).toHaveLength(2);
    isFirst("web", "marketing");
  });

  it("after a rollback that stopped halfway and a good second run", async () => {
    const { releaseId } = await deploy();
    const second = { web: contents("web"), marketing: contents("marketing") };
    await expect(rollback(releaseId, "all", { aws: failAt("marketing") })).rejects.toThrow("InternalError");
    const lines = await run2(() => rollback(releaseId, "all"));
    isFirst("web", "marketing");
    await followAdvice(lines);
    for (const site of ["web", "marketing"]) expect(contents(site)).toMatchObject(second[site]);
  });

  it("does not offer a way back to the mixed state after going back from it", async () => {
    const failed = await run2(() => expect(deploy({ aws: failAt("marketing") })).rejects.toThrow("InternalError"));
    const id = failed.join("\n").match(/--release (\S+)/)[1];
    const lines = await run2(() => rollback(id, "all"));
    expect(lines.join("\n")).toContain("no way back to it");
    expect(await followAdvice(lines)).toEqual([]);
  });

  describe("after a removal", () => {
    const OLD = "samples/old.webp";
    const status = () => serve(dir, stack, `https://site.example.com/${OLD}`).status;
    const retireNow = () => release(["retire", "PapaDevStack", "--apply"]);
    let before;
    beforeEach(async () => {
      build("marketing", { ...marketing("BBBBBBB2", "two"), [OLD]: "old picture" });
      await deploy();
      build("marketing", marketing("BBBBBBB2", "two"));
      retire({ marketing: [OLD] });
      await deploy();
      before = contents("marketing");
    });

    it("that stopped and then finished: keeps the file away, and only the owner's choice brings it back", async () => {
      setFaults([{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }]);
      await expect(retireNow()).rejects.toThrow("ServiceUnavailable");
      setFaults([]);
      const lines = await run2(retireNow);
      const [command] = await followAdvice(lines);
      expect(command).toContain("--site marketing --retired skip");
      expect(status()).toBe(404);
      const id = command.match(/--release (\S+)/)[1];
      await rollback(id, "marketing", {}, "--retired", "restore");
      expect(contents("marketing")).toEqual(before);
    });

    it("whose file left the list: prints no command that would bring it back", async () => {
      setFaults([{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }]);
      await expect(retireNow()).rejects.toThrow("ServiceUnavailable");
      setFaults([]);
      retire({});
      const lines = await run2(retireNow);
      expect(lines.join("\n")).toContain("would bring that back");
      expect(await followAdvice(lines)).toEqual([]);
    });

    it("that is still open: a publish offers the last complete release, not the one before the removal", async () => {
      setFaults([{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }]);
      await expect(retireNow()).rejects.toThrow("ServiceUnavailable");
      setFaults([]);
      const live = contents("marketing");
      build("marketing", marketing("CCCCCCC3", "three"));
      await deploy();
      const third = contents("marketing");
      build("marketing", marketing("DDDDDDD4", "four"));
      const lines = await run2(deploy);
      await followAdvice(lines);
      expect(contents("marketing")).toMatchObject(third);
      expect(live[OLD]).toBeUndefined();
      expect(lockState("marketing").last.retiring).toEqual([OLD]);
    });
  });

  it.each([
    ["is missing", (folder) => rmSync(folder, { recursive: true })],
    ["has a damaged file", (folder) => { const files = path.join(folder, "files"); writeFileSync(path.join(files, readdirSync(files)[0]), "x"); }],
    ["has a changed manifest", (folder) => writeFileSync(path.join(folder, "manifest.json"), "{}")],
  ])("prints no command when the copy %s, and says what to do", async (_name, spoil) => {
    const failed = await run2(() => expect(deploy({ aws: failAt("marketing") })).rejects.toThrow("InternalError"));
    const id = failed.join("\n").match(/\d{8}T\d{6}Z-[0-9a-f]{8}/)[0];
    spoil(path.join(releases(), id));
    const lines = await run2(deploy);
    expect(await followAdvice(lines)).toEqual([]);
    expect(lines.join("\n")).toMatch(new RegExp(`the last complete copy is ${id}, but it cannot be used`));
    expect(lines.join("\n")).toContain("revert the change on main");
  });

  it("prints no command when the copy has a file that the public check cannot read", async () => {
    putObject(dir, bucket("marketing"), "robots.txt", "packed", { ContentType: "text/plain", ContentEncoding: "zstd", Metadata: {} });
    const lines = await run2(deploy);
    const commands = await followAdvice(lines);
    expect(commands.map((command) => command.match(/--site (\S+)/)[1])).toEqual(["web"]);
    expect(lines.join("\n")).toContain("The public check cannot read robots.txt (zstd)");
  });

  it("in a new process with another release folder: names the copy, and the first folder still works", async () => {
    await expect(deploy({ aws: failAt("marketing") })).rejects.toThrow("InternalError");
    const other = { PAPA_RELEASE_DIR: path.join(dir, "other releases") };
    const lines = await run2(() => deploy({ env: other }));
    expect(await followAdvice(lines)).toEqual([]);
    const id = lines.join("\n").match(/the last complete copy is (\S+),/)[1];
    await rollback(id, "all");
    isFirst("web", "marketing");
  });

  it("works from a folder with a space in its name", async () => {
    const lines = await run2(() => deploy({ env: { PAPA_RELEASE_DIR: path.join(dir, "other releases") } }));
    expect(await followAdvice(lines)).toHaveLength(1);
    isFirst("web", "marketing");
  });

  it("in the a11-dev workflow: does not name a copy that ends with the job", async () => {
    const lines = await run2(() => deploy({ env: { PAPA_RELEASE_DIR: path.join(dir, "releases"), GITHUB_ACTIONS: "true" } }));
    expect(await followAdvice(lines)).toEqual([]);
    expect(lines.join("\n")).toContain("is not kept after this job. To go back on a11-dev, revert the change on main.");
  });

  it("says so when no complete copy is known", async () => {
    for (const site of ["web", "marketing"]) putObject(dir, bucket(site), LOCK_KEY, JSON.stringify({ state: "free", last: { release: "r", commit: COMMIT, result: "incomplete" } }), {});
    const lines = await run2(deploy);
    expect(await followAdvice(lines)).toEqual([]);
    expect(lines.join("\n")).toContain("no saved copy of a complete site is known");
  });

  it("names no way back when nothing was changed", async () => {
    await deploy();
    const lines = await run2(deploy);
    expect(lines.join("\n")).toContain("changed nothing");
    expect(await followAdvice(lines)).toEqual([]);
  });

  it("on production asks for the owner's yes and prints the guard", async () => {
    useStack("PapaProdStack");
    const prod = { PAPA_ALLOW_PROD: "yes", PAPA_RELEASE_DIR: path.join(dir, "releases") };
    const publish = () => release(["deploy", "PapaProdStack", "--commit", COMMIT, "--apply"], { env: prod });
    await publish();
    const live = contents("marketing");
    change("CCCCCCC3", "three");
    await expect(release(["deploy", "PapaProdStack", "--commit", COMMIT, "--apply"], { env: prod, aws: failAt("marketing") })).rejects.toThrow("InternalError");
    const lines = await run2(publish);
    expect(lines.join("\n")).toContain("Then add --apply, after the owner's yes.");
    const [command] = await followAdvice(lines);
    expect(command).toMatch(/^PAPA_RELEASE_DIR='[^']+' PAPA_ALLOW_PROD=yes node /);
    expect(contents("marketing")).toMatchObject(live);
  });
});

/** The hour after which the lock of a process that disappeared has run out, counted from the first release of a test. */
const hour = (n) => Date.parse("2026-12-27T00:00:00Z") + n * 61 * 60_000;
/** A process that disappears: from the first call that matches, nothing more reaches AWS, also not the release of the lock. */
const vanishing = (matches) => {
  let dead = false;
  const check = (call) => {
    dead ||= Boolean(matches(call));
    if (dead) throw new Error("the process is gone");
  };
  return {
    aws: async (command) => { check({ command }); return fakeAws(dir, command); },
    fetch: async (url) => {
      check({ url });
      const { status, bytes, headers } = serve(dir, stack, url);
      return new Response(bytes, { status, headers });
    },
  };
};

describe("a removal never grows by itself (fourth review, finding 1)", () => {
  const A = "samples/a.webp";
  const B = "samples/b.webp";
  const C = "samples/c.webp";
  const pictures = { [A]: "picture a", [B]: "picture b" };
  const retireNow = (given) => release(["retire", "PapaDevStack", "--apply"], given);
  const recorded = (site = "marketing") => lockState(site).last?.retiring;
  const publicStatus = (key) => serve(dir, stack, `https://site.example.com/${key}`).status;
  const keepsB = () => {
    expect(contents("marketing")[B].text).toBe("picture b");
    expect(publicStatus(B)).toBe(200);
    expect(deletions()).not.toContain(B);
  };
  let first;
  /** A and B are live. Only A is on the reviewed list. */
  beforeEach(async () => {
    build("marketing", { ...marketing("AAAAAAA1"), ...pictures });
    first = (await deploy()).releaseId;
    build("marketing", { ...marketing("AAAAAAA1"), [B]: pictures[B] });
    retire({ marketing: [A] });
    await deploy();
    first = readdirSync(releases()).find((name) => name !== first);
    logs = [];
    forgetCalls();
  });
  const stops = {
    "before the first deletion": ({ command }) => command?.[1] === "delete-object",
    "after the deletion, before the cache clear": ({ command }) => command?.[1] === "create-invalidation",
    "during the public check": ({ url }) => url?.endsWith(A),
  };
  const nextSteps = {
    "an unchanged publish": (given) => deploy(given),
    "a changed publish": (given) => { build("marketing", marketing("BBBBBBB2", "two")); return deploy(given); },
    "a rollback": (given) => rollback(first, "marketing", given, "--retired", "skip"),
  };
  const cases = Object.keys(stops).flatMap((stop) => Object.keys(nextSteps).map((step) => [stop, step]));

  it.each(cases)("stopped %s, then %s while B was on the list for a moment: B stays", async (stop, step) => {
    await expect(retireNow(vanishing(stops[stop]))).rejects.toThrow();
    expect(lockState("marketing")).toMatchObject({ state: "held", changed: true, last: { retiring: [A] } });
    retire({ marketing: [A, B] });
    build("marketing", marketing("AAAAAAA1"));
    await nextSteps[step]({ time: hour(1) });
    const kept = recorded();
    retire({ marketing: [A] });
    await retireNow({ time: hour(2) });
    keepsB();
    expect(kept).toEqual([A]);
    expect(publicStatus(A)).toBe(404);
    expect(recorded()).toBeUndefined();
  });

  it("control: the same steps with a removal that failed but did not disappear", async () => {
    setFaults([{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }]);
    await expect(retireNow()).rejects.toThrow("ServiceUnavailable");
    setFaults([]);
    retire({ marketing: [A, B] });
    build("marketing", marketing("AAAAAAA1"));
    await deploy();
    retire({ marketing: [A] });
    await retireNow();
    keepsB();
  });

  it("a preview of a longer list adds nothing", async () => {
    await expect(retireNow(vanishing(stops["during the public check"]))).rejects.toThrow();
    retire({ marketing: [A, B] });
    forgetCalls();
    await release(["retire", "PapaDevStack"], { time: hour(1) });
    expect(changes()).toEqual([]);
    retire({ marketing: [A] });
    await retireNow({ time: hour(1) });
    keepsB();
  });

  it("an explicit later removal can add B", async () => {
    await expect(retireNow(vanishing(stops["during the public check"]))).rejects.toThrow();
    retire({ marketing: [A, B] });
    build("marketing", marketing("AAAAAAA1"));
    await deploy({ time: hour(1) });
    expect(deletions()).toEqual([A]);
    await retireNow({ time: hour(2) });
    expect(deletions()).toEqual([A, B]);
    expect([publicStatus(A), publicStatus(B)]).toEqual([404, 404]);
  });

  it("keeps A open when it left the list, and still does not touch B", async () => {
    await expect(retireNow(vanishing(stops["before the first deletion"]))).rejects.toThrow();
    retire({ marketing: [B] });
    build("marketing", { ...marketing("AAAAAAA1") });
    await deploy({ time: hour(1) });
    retire({});
    await retireNow({ time: hour(2) });
    expect(deletions()).toEqual([A]);
    keepsB();
  });

  it("stays exact over several processes that disappear, one after the other", async () => {
    await expect(retireNow(vanishing(stops["after the deletion, before the cache clear"]))).rejects.toThrow();
    retire({ marketing: [A, B] });
    build("marketing", marketing("BBBBBBB2", "two"));
    const page = (name) => ({ command }) => command?.[1] === "put-object" && command.includes(name);
    await expect(deploy({ ...vanishing(page("index.html")), time: hour(1) })).rejects.toThrow();
    await expect(rollback(first, "marketing", { ...vanishing(page("llms.txt")), time: hour(2) }, "--retired", "skip")).rejects.toThrow();
    retire({ marketing: [A] });
    await expect(retireNow({ ...vanishing(stops["during the public check"]), time: hour(3) })).rejects.toThrow();
    retire({ marketing: [A, B] });
    await deploy({ time: hour(4) });
    expect(recorded()).toEqual([A]);
    retire({ marketing: [A] });
    await retireNow({ time: hour(5) });
    keepsB();
  });

  it("records the files of both websites before the first deletion, and keeps each list exact", async () => {
    build("web", { ...web("AAAAAAA1"), ...pictures, [C]: "picture c" });
    retire({ marketing: [A] });
    await deploy();
    build("web", { ...web("AAAAAAA1"), [B]: pictures[B] });
    retire({ web: [A, C], marketing: [A] });
    await deploy();
    forgetCalls();
    await expect(retireNow(vanishing(stops["before the first deletion"]))).rejects.toThrow();
    retire({ web: [A, B, C], marketing: [A, B] });
    build("web", web("AAAAAAA1"));
    build("marketing", marketing("AAAAAAA1"));
    await deploy({ time: hour(1) });
    expect([recorded("web"), recorded()]).toEqual([[A, C], [A]]);
    retire({});
    await retireNow({ time: hour(2) });
    expect(calls(dir).filter(({ action }) => action === "delete-object").map(({ bucket: name, key }) => `${name === bucket("web") ? "web" : "marketing"} ${key}`).sort()).toEqual([`marketing ${A}`, `web ${A}`, `web ${C}`]);
    expect(contents("web")[B].text).toBe("picture b");
    keepsB();
  });

  describe("when the lock does not say which files a removal had", () => {
    const OLD_ID = "20261226T230000Z-0123abcd";
    const last = { release: OLD_ID, commit: COMMIT, result: "published" };
    const store = (state) => putObject(dir, bucket("marketing"), LOCK_KEY, typeof state === "string" ? state : JSON.stringify(state), {});
    const held = { state: "held", action: "retire", release: OLD_ID, expiresAt: Date.parse("2026-12-26T23:59:00Z") };
    beforeEach(() => { retire({ marketing: [A, B] }); build("marketing", marketing("AAAAAAA1")); });

    it.each([
      ["a lock of an older version", { ...held, last }],
      ["a stopped removal with an empty list", { ...held, changed: true, last }],
      ["a stopped removal with a damaged list", { ...held, changed: true, last: { ...last, result: "incomplete", unfinished: "retire", was: "published", retiring: [A, 7] } }],
      ["a freed lock of an older version", { state: "free", last: { ...last, result: "incomplete", unfinished: "retire", was: "published" } }],
    ])("%s: stops, guesses nothing and says what to do", async (_name, state) => {
      store(state);
      for (const step of [() => deploy(), () => release(["deploy", "PapaDevStack"]), () => rollback(first, "marketing")]) {
        await expect(step()).rejects.toThrow(new RegExp(`${OLD_ID}.*does not say which files.*Nothing was changed.*journal\\.jsonl`));
      }
      expect(puts()).toEqual([]);
      // An emergency rollback stays possible, with a clear choice. It does not close the removal.
      await rollback(first, "marketing", {}, "--retired", "skip");
      expect(logs.join("\n")).toContain("WARNING: this rollback cannot know");
      expect(lockState("marketing").last.noList).toBe(OLD_ID);
      expect(deletions()).toEqual([]);
      retire({});
      await expect(retireNow()).rejects.toThrow("list exactly those files");
      // A person looked it up: the removal had only A.
      retire({ marketing: [A] });
      await retireNow();
      expect(deletions()).toEqual([A]);
      keepsB();
      expect(lockState("marketing").last).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
    });

    it.each([["text that is not JSON", "{"], ["an empty object", {}], ["a held lock with no end", { state: "held", release: OLD_ID }]])("a damaged lock (%s): every command stops", async (_name, state) => {
      store(state);
      for (const step of [() => deploy(), () => rollback(first, "marketing", {}, "--retired", "skip"), () => retireNow()]) await expect(step()).rejects.toThrow("is damaged");
      expect(puts()).toEqual([]);
      expect(deletions()).toEqual([]);
      expect(lockState("web").state).toBe("free");
    });

    it("no lock at all: a publish works and removes nothing", async () => {
      rmSync(objectFile(dir, bucket("marketing"), LOCK_KEY));
      rmSync(`${objectFile(dir, bucket("marketing"), LOCK_KEY)}.headers`);
      await deploy();
      expect(recorded()).toBeUndefined();
      keepsB();
    });
  });
});

describe("a damaged list of a removal never allows a deletion (fifth review)", () => {
  const A = "samples/a.webp";
  const B = "samples/b.webp";
  const OLD_ID = "20261226T230000Z-0123abcd";
  const pages = { web, marketing };
  const url = { web: "https://app.example.com", marketing: "https://site.example.com" };
  const publicText = (site, key) => serve(dir, stack, `${url[site]}/${key}`).bytes.toString();
  const retireNow = (given, ...more) => release(["retire", "PapaDevStack", "--apply", ...more], given);
  const clears = () => calls(dir).filter(({ action }) => action === "create-invalidation");
  const last = (site) => lockState(site).last;
  const open = { release: OLD_ID, commit: COMMIT, result: "incomplete", unfinished: "retire", was: "published" };
  const states = {
    "a held lock that ran out": (list) => ({ state: "held", changed: true, action: "retire", release: OLD_ID, expiresAt: Date.parse("2026-12-26T23:59:00Z"), last: { ...open, retiring: list } }),
    "a freed lock": (list) => ({ state: "free", last: { ...open, retiring: list } }),
  };
  const store = (site, state) => putObject(dir, bucket(site), LOCK_KEY, JSON.stringify(state), {});
  let first;
  /** A and B are live in storage and nothing links to them. The lock holds a list that somebody or something damaged. */
  async function damaged(site, list, state = "a freed lock") {
    build(site, { ...pages[site]("AAAAAAA1"), [A]: "picture a", [B]: "picture b" });
    await deploy();
    const { releaseId } = await deploy();
    first = releaseId;
    build(site, pages[site]("AAAAAAA1"));
    store(site, states[state](list));
    logs = [];
    forgetCalls();
  }
  /** Nothing was deleted, no cache was cleared, B is public, and the removal is still open with every entry it had. */
  function untouched(site, list) {
    expect(deletions()).toEqual([]);
    expect(clears()).toEqual([]);
    expect(puts()).toEqual([]);
    for (const [key, text] of [[A, "picture a"], [B, "picture b"]]) {
      expect(contents(site)[key].text).toBe(text);
      expect(publicText(site, key)).toBe(text);
    }
    expect(last(site)).toMatchObject({ release: OLD_ID, result: "incomplete", unfinished: "retire" });
    expect(new Set(last(site).retiring)).toEqual(new Set(list));
  }
  const both = ["marketing", "web"].flatMap((site) => Object.keys(states).map((state) => [site, state]));

  describe.each(both)("%s, %s", (site, state) => {
    it.each([["[B, 7]", [B, 7]], ["[A, B, 7]", [A, B, 7]]])("damaged %s, list [A]: stops before any change, each time, and names B", async (_name, list) => {
      await damaged(site, list, state);
      retire({ [site]: [A] });
      for (const more of [0, 1, 2]) {
        await expect(retireNow({ time: hour(more) })).rejects.toThrow(new RegExp(`${site}: .*${OLD_ID}.*still names .*${B}.*Nothing was changed\\. ${B} is not in scripts/retired-pages.json.*--keep ${site}/${B}$`));
        untouched(site, list);
      }
      await expect(release(["retire", "PapaDevStack"])).rejects.toThrow(`${B} is not in scripts/retired-pages.json`);
      expect(logs.join("\n")).not.toContain("removes only the files on the list");
    });

    it("damaged [A, 7], list [A]: removes A alone and closes the removal", async () => {
      await damaged(site, [A, 7], state);
      retire({ [site]: [A] });
      await retireNow();
      expect(deletions()).toEqual([A]);
      expect(publicText(site, A)).not.toBe("picture a");
      expect(publicText(site, B)).toBe("picture b");
      expect(logs.join("\n")).toContain("1 entry that cannot be read: 7");
      expect(last(site)).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
    });

    it("damaged [B, 7], empty list: stops", async () => {
      await damaged(site, [B, 7], state);
      retire({});
      await expect(retireNow()).rejects.toThrow(`still names ${B}`);
      untouched(site, [B, 7]);
    });

    it("damaged [B, 7]: an emergency rollback works, and the removal still stops after it", async () => {
      await damaged(site, [B, 7], state);
      retire({ [site]: [A] });
      await rollback(first, site, {}, "--retired", "skip");
      expect(logs.join("\n")).toContain(`WARNING: this rollback cannot know`);
      expect(logs.join("\n")).not.toContain("To finish it, run:");
      expect(deletions()).toEqual([]);
      expect(last(site)).toMatchObject({ noList: OLD_ID, was: "published" });
      expect(new Set(last(site).retiring)).toEqual(new Set([B, 7]));
      forgetCalls();
      await expect(retireNow()).rejects.toThrow(`still names ${B}`);
      expect([...deletions(), ...clears(), ...puts()]).toEqual([]);
      expect(publicText(site, B)).toBe("picture b");
      expect(new Set(last(site).retiring)).toEqual(new Set([B, 7]));
    });

    it("control: a complete record [B] still removes B, also when it left the list", async () => {
      await damaged(site, [B], state);
      retire({});
      await retireNow();
      expect(deletions()).toEqual([B]);
      expect(publicText(site, B)).not.toBe("picture b");
      expect(last(site).result).toBe("published");
      expect(last(site).retiring).toBeUndefined();
    });

    it("control: a complete record [B] and a new reviewed file A: both go", async () => {
      await damaged(site, [B], state);
      retire({ [site]: [A] });
      await retireNow();
      expect(deletions().sort()).toEqual([A, B]);
    });
  });

  it("the difference is solved when B goes on the reviewed list", async () => {
    await damaged("marketing", [B, 7]);
    retire({ marketing: [A] });
    await expect(retireNow()).rejects.toThrow("still names");
    retire({ marketing: [A, B] });
    await retireNow();
    expect(deletions().sort()).toEqual([A, B]);
    expect(last("marketing").retiring).toBeUndefined();
  });

  it("the difference is solved when a person says to keep B", async () => {
    await damaged("marketing", [B, 7]);
    retire({ marketing: [A] });
    await release(["retire", "PapaDevStack", "--keep", `marketing/${B}`]);
    untouched("marketing", [B, 7]);
    await retireNow({}, "--keep", `marketing/${B}`);
    expect(deletions()).toEqual([A]);
    expect(publicText("marketing", B)).toBe("picture b");
    expect(logs.join("\n")).toContain(`keeps ${B}`);
    expect(last("marketing")).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
  });

  it("a recovery that fails keeps B and the damage on record, so the next run asks again", async () => {
    await damaged("marketing", [B, 7]);
    retire({ marketing: [A] });
    setFaults([{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }]);
    await expect(retireNow({}, "--keep", `marketing/${B}`)).rejects.toThrow("ServiceUnavailable");
    setFaults([]);
    expect(last("marketing").noList).toBe(OLD_ID);
    expect(new Set(last("marketing").retiring)).toEqual(new Set([7, A, B]));
    await expect(retireNow()).rejects.toThrow(`${B} is not in`);
    await retireNow({}, "--keep", `marketing/${B}`);
    expect(deletions()).toEqual([A]);
    expect(publicText("marketing", B)).toBe("picture b");
    expect(last("marketing").retiring).toBeUndefined();
  });

  it("a recovery that disappears keeps B on record too", async () => {
    await damaged("marketing", [B, 7]);
    retire({ marketing: [A] });
    await expect(retireNow(vanishing(({ command }) => command?.[1] === "create-invalidation"), "--keep", `marketing/${B}`)).rejects.toThrow();
    await expect(retireNow({ time: hour(1) })).rejects.toThrow(`${B} is not in`);
    expect(deletions()).toEqual([A]);
    expect(publicText("marketing", B)).toBe("picture b");
  });

  it.each([
    ["a file that the record does not name", `marketing/${A}`, "does not need a decision"],
    ["the same file on the other website", `web/${B}`, "does not need a decision"],
    ["a name without its website", B, "--keep"],
  ])("--keep refuses %s", async (_name, value, reason) => {
    await damaged("marketing", [B, 7]);
    retire({ marketing: [A] });
    await expect(retireNow({}, "--keep", value)).rejects.toThrow(reason);
    untouched("marketing", [B, 7]);
  });

  it("--keep refuses a file that is not in storage any more: the old removal probably deleted it", async () => {
    await damaged("marketing", ["samples/gone.webp", 7]);
    retire({ marketing: [A] });
    await expect(retireNow({}, "--keep", "marketing/samples/gone.webp")).rejects.toThrow("not in storage");
    untouched("marketing", ["samples/gone.webp", 7]);
  });

  it("--keep does not work on a complete record", async () => {
    await damaged("marketing", [B]);
    retire({ marketing: [A] });
    await expect(retireNow({}, "--keep", `marketing/${B}`)).rejects.toThrow("does not need a decision");
    expect(deletions()).toEqual([]);
  });

  it("a damaged record on one website stops the removal on both", async () => {
    build("web", { ...web("AAAAAAA1"), [A]: "picture a" });
    await deploy();
    build("web", web("AAAAAAA1"));
    retire({ web: [A] });
    await damaged("marketing", [B, 7]);
    retire({ web: [A], marketing: [A] });
    await expect(retireNow()).rejects.toThrow(`still names ${B}`);
    untouched("marketing", [B, 7]);
    expect(contents("web")[A].text).toBe("picture a");
  });

  it.each(["held", "free"])("the message names the run that has the approved list in its journal, not the last publish (%s)", async (state) => {
    await damaged("marketing", [B]);
    store("marketing", { state: "free", last: { release: OLD_ID, commit: COMMIT, result: "published" } });
    retire({ marketing: [A, B] });
    if (state === "held") await expect(retireNow(vanishing(({ command }) => command?.[1] === "delete-object"))).rejects.toThrow();
    else {
      setFaults([{ command: "s3api delete-object", code: "ServiceUnavailable" }]);
      await expect(retireNow()).rejects.toThrow("ServiceUnavailable");
      setFaults([]);
    }
    const lock = lockState("marketing");
    // The list loses A, and its id is lost too in the held lock.
    store("marketing", { ...lock, last: { ...lock.last, retiring: [B, 7], ...(state === "held" ? { removal: undefined } : {}) } });
    retire({ marketing: [A] });
    const error = await retireNow({ time: hour(1) }).catch((reason) => reason);
    const named = error.message.match(/removal \((\S+)\)/)[1];
    expect(named).not.toBe(OLD_ID);
    const lines = readFileSync(path.join(releases(), named, "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(lines).toContainEqual(expect.objectContaining({ event: "approved", site: "marketing", keys: [A, B] }));
    // The person follows it.
    retire({ marketing: [A, B] });
    await retireNow({ time: hour(2) });
    expect(last("marketing").retiring).toBeUndefined();
    expect([...new Set(deletions())].sort()).toEqual([A, B]);
  });

  it.each([
    ["no mark that it is unfinished", { result: "published", retiring: [B] }],
    ["another mark", { ...open, unfinished: "other", retiring: [B] }],
    ["a main page in the list", { ...open, retiring: [B, "index.html"] }],
    ["text in place of a list", { ...open, retiring: B }],
    ["an empty release id for the damage", { ...open, retiring: [B], noList: "" }],
  ])("a record with %s allows no deletion", async (_name, record) => {
    await damaged("marketing", [B]);
    store("marketing", { state: "free", last: { release: OLD_ID, commit: COMMIT, ...record } });
    retire({ marketing: [A] });
    await expect(retireNow()).rejects.toThrow("Nothing was changed");
    expect(deletions()).toEqual([]);
    expect(clears()).toEqual([]);
    expect(publicText("marketing", B)).toBe("picture b");
  });
});

describe("only a whole record of a removal allows a deletion (sixth review, finding 1)", () => {
  const A = "samples/a.webp";
  const B = "samples/b.webp";
  const OLD_ID = "20261226T230000Z-0123abcd";
  const OTHER_ID = "20261226T220000Z-0123abcd";
  const pages = { web, marketing };
  const url = { web: "https://app.example.com", marketing: "https://site.example.com" };
  const publicText = (site, key) => serve(dir, stack, `${url[site]}/${key}`).bytes.toString();
  const retireNow = (given, ...more) => release(["retire", "PapaDevStack", "--apply", ...more], given);
  const clears = () => calls(dir).filter(({ action }) => action === "create-invalidation");
  const last = (site) => lockState(site).last;
  /** The record of a removal of B, exactly as the tool writes it. */
  const whole = { release: OLD_ID, commit: COMMIT, result: "incomplete", unfinished: "retire", was: "published", retiring: [B], removal: OLD_ID, goBack: OLD_ID };
  const states = {
    "a held lock that ran out": (record) => ({ state: "held", action: "retire", release: OLD_ID, expiresAt: Date.parse("2026-12-26T23:59:00Z"), changed: true, last: record }),
    "a freed lock": (record) => ({ state: "free", last: record }),
  };
  const store = (site, state) => putObject(dir, bucket(site), LOCK_KEY, JSON.stringify(state), {});
  const without = (...names) => Object.fromEntries(Object.entries(whole).filter(([name]) => !names.includes(name)));
  let first;
  /** A and B are live and nothing links to them. The reviewed list has only A. */
  async function start(site, state) {
    build(site, { ...pages[site]("AAAAAAA1"), [A]: "picture a", [B]: "picture b" });
    await deploy();
    first = (await deploy()).releaseId;
    build(site, pages[site]("AAAAAAA1"));
    store(site, state);
    retire({ [site]: [A] });
    logs = [];
    forgetCalls();
  }
  function untouched(site) {
    expect([...deletions(), ...clears(), ...puts()]).toEqual([]);
    for (const [key, text] of [[A, "picture a"], [B, "picture b"]]) {
      expect(contents(site)[key].text).toBe(text);
      expect(publicText(site, key)).toBe(text);
    }
    expect(last(site)).toMatchObject({ result: "incomplete", unfinished: "retire", noList: expect.any(String), damage: expect.any(String) });
    expect(last(site).retiring).toContain(B);
  }
  const damages = [
    ['"was" is missing', without("was"), '"was" is missing'],
    ['"was" is a number', { ...whole, was: 7 }, '"was" is not a known result'],
    ['"was" is true', { ...whole, was: true }, '"was" is not a known result'],
    ['"was" is false', { ...whole, was: false }, '"was" is not a known result'],
    ['"was" is an object', { ...whole, was: {} }, '"was" is not a known result'],
    ['"was" is a list', { ...whole, was: ["published"] }, '"was" is not a known result'],
    ['"was" is empty text', { ...whole, was: "" }, '"was" is not a known result'],
    ['"was" is another text', { ...whole, was: "Published" }, '"was" is not a known result'],
    ["B is there twice", { ...whole, retiring: [B, B] }, "names a file twice"],
    ["the list has a number", { ...whole, retiring: [B, 7] }, "not a file name"],
    ["the list has null", { ...whole, retiring: [B, null] }, "not a file name"],
    ["the list has a list", { ...whole, retiring: [B, [B]] }, "not a file name"],
    ["the list has a path out of the site", { ...whole, retiring: [B, "../x.webp"] }, "not a file name"],
    ["the list is text", { ...whole, retiring: B }, "not a list"],
    ['"result" is missing', without("result"), '"result" is not "incomplete"'],
    ['"result" says published', { ...whole, result: "published" }, '"result" is not "incomplete"'],
    ['"unfinished" is missing', without("unfinished"), '"unfinished" is not "retire"'],
    ['"unfinished" is true', { ...whole, unfinished: true }, '"unfinished" is not "retire"'],
    ['"release" is missing', without("release"), '"release" is missing'],
    ['"release" and "commit" are missing, but the site was published', without("release", "commit"), '"published" with no release'],
    ['"release" is not an id', { ...whole, release: "latest" }, "not a release id"],
    ['"release" is a list with an id', { ...whole, release: [OLD_ID] }, "not a release id"],
    ['"commit" is missing', without("commit"), '"commit" is missing'],
    ['"commit" is a number', { ...whole, commit: 7 }, "not a commit id"],
    ['"was" is null, but there is a release', { ...whole, was: null }, '"was" is empty'],
    ['"removal" is null', { ...whole, removal: null }, '"removal" is not a release id'],
    ['"goBack" is text', { ...whole, goBack: "x" }, '"goBack" is not a release id'],
    ['"before" is a number', { ...whole, before: 7 }, '"before" is not a release id'],
    ["a field is not known", { ...whole, extra: 1 }, "does not know"],
  ];

  describe.each(["marketing", "web"].flatMap((site) => Object.keys(states).map((state) => [site, state])))("%s, %s", (site, state) => {
    it.each(damages)("%s: stops each time, changes nothing and says why", async (_name, record, reason) => {
      await start(site, states[state](record));
      for (const more of [0, 1, 2]) {
        const attempt = retireNow({ time: hour(more) });
        await expect(attempt).rejects.toThrow("Nothing was changed");
        const { message } = await attempt.catch((error) => error);
        expect(message).toContain(reason);
        expect(message).toContain(`still names ${B}`);
        expect(message).toContain(`--keep ${site}/${B}`);
        untouched(site);
      }
    });

    it.each([
      ["with every field", whole],
      ["from before the \"removal\" field", without("removal")],
      ["with no way back", without("goBack")],
      ["after a rollback to a copy with no commit", { ...whole, commit: null }],
      ["with a way back for both websites", { ...whole, before: OTHER_ID }],
      ["on a site that was half published", { ...whole, was: "incomplete" }],
      ["on a site with no release yet", { ...without("release", "commit"), was: null }],
    ])("control: a whole record %s still removes B", async (_name, record) => {
      await start(site, states[state](record));
      retire({});
      await retireNow();
      expect(deletions()).toEqual([B]);
      expect(publicText(site, B)).not.toBe("picture b");
      expect(contents(site)[A].text).toBe("picture a");
      // A site with no release yet has no record at all when nothing is open.
      expect(last(site)?.retiring).toBeUndefined();
      expect(last(site)?.result ?? null).toBe(record.was);
    });

    it("no \"was\": rollback in an emergency, a recovery that stops, then --keep", async () => {
      await start(site, states[state](without("was")));
      await rollback(first, site, {}, "--retired", "skip");
      expect(deletions()).toEqual([]);
      expect(last(site)).toMatchObject({ unfinished: "retire", noList: OLD_ID, retiring: [B], damage: '"was" is missing' });
      forgetCalls();
      await expect(retireNow()).rejects.toThrow(`still names ${B}`);
      untouched(site);
      await expect(retireNow(vanishing(({ command }) => command?.[1] === "create-invalidation"), "--keep", `${site}/${B}`)).rejects.toThrow();
      await expect(retireNow({ time: hour(1) })).rejects.toThrow(`${B} is not in`);
      expect(last(site).retiring).toContain(B);
      await retireNow({ time: hour(2) }, "--keep", `${site}/${B}`);
      expect(deletions()).toEqual([A]);
      expect(publicText(site, B)).toBe("picture b");
      expect(last(site)).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
    });
  });

  it.each([
    ["another run than its \"removal\"", { release: OTHER_ID }, "is not the run that held the lock"],
    ["no action", { action: undefined }, "the lock around it is damaged"],
    ["an unknown action", { action: "remove" }, "the lock around it is damaged"],
    ["no release id", { release: 7 }, "the lock around it is damaged"],
    ["text for \"changed\"", { changed: "yes" }, "the lock around it is damaged"],
    ["a publish that would have written \"incomplete\"", { action: "deploy" }, "does not agree with the publish"],
  ])("a held lock with %s does not agree with its record: stops", async (_name, more, reason) => {
    await start("marketing", { ...states["a held lock that ran out"](whole), ...more });
    await expect(retireNow()).rejects.toThrow(reason);
    untouched("marketing");
  });

  it.each([
    ["a held lock with an unknown action and no open removal", { ...states["a held lock that ran out"]({ release: OLD_ID, commit: COMMIT, result: "published" }), action: 7 }],
    ["a freed lock that lost its record", { state: "free" }],
    ["a record that is a list", { state: "free", last: [whole] }],
    ["a record that is text", { state: "free", last: "published" }],
  ])("%s: a publish stops, because a removal could be open", async (_name, state) => {
    await start("marketing", state);
    retire({ marketing: [A, B] });
    await expect(deploy()).rejects.toThrow("Nothing was changed");
    expect([...deletions(), ...clears(), ...puts()]).toEqual([]);
    expect(last("marketing").noList).toEqual(expect.any(String));
  });

  it("a record that is only a list still warns about its names", async () => {
    await start("marketing", { state: "free", last: [B, 7] });
    for (const more of [0, 1]) await expect(retireNow({ time: hour(more) })).rejects.toThrow(`still names ${B} and has 1 entry that cannot be read: 7`);
    untouched("marketing");
  });

  it("every record that the tool itself writes is whole: a removal that disappears at any point can go on", async () => {
    await start("marketing", { state: "free", last: { release: OLD_ID, commit: COMMIT, result: "published" } });
    retire({ marketing: [A, B] });
    for (const [n, action] of ["delete-object", "create-invalidation", "wait"].entries()) {
      await expect(retireNow({ ...vanishing(({ command }) => command?.[1] === action), time: hour(n) })).rejects.toThrow();
      expect(last("marketing")).toMatchObject({ unfinished: "retire", retiring: [A, B] });
      expect(last("marketing").noList).toBeUndefined();
    }
    await deploy({ time: hour(3) });
    expect(last("marketing").noList).toBeUndefined();
    retire({});
    await retireNow({ time: hour(4) });
    expect([...new Set(deletions())].sort()).toEqual([A, B]);
    expect(last("marketing").retiring).toBeUndefined();
  });
});

describe("a removed page is gone at every public address (sixth review, finding 2)", () => {
  const PAGE = "<h1>Old page</h1>";
  const retireNow = (given) => release(["retire", "PapaDevStack", "--apply"], given);
  const site = "https://site.example.com";
  const answer = (name, on = site) => serve(dir, stack, `${on}${name}`);
  const last = () => lockState("marketing").last;
  const denied = { command: "cloudfront wait", code: "AccessDenied" };
  /** The page is live, and nothing links to it any more. */
  async function live(key, more = {}) {
    build("marketing", { ...marketing("AAAAAAA1"), ...more });
    await deploy();
    putObject(dir, bucket("marketing"), key, PAGE, { ContentType: "text/html" });
    clearCache(dir, bucket("marketing"));
    retire({ marketing: [key] });
    logs = [];
    forgetCalls();
  }

  it.each([
    ["/about", "/about/index.html"], ["/about/", "/about/index.html"], ["/about/index.html", "/about/index.html"],
    ["/v1.2", "/v1.2"], ["/v1.2/", "/v1.2/index.html"], ["/v1.2/index.html", "/v1.2/index.html"],
    ["/v1.2/notes", "/v1.2/notes"], ["/v1.2/notes/", "/v1.2/notes/index.html"], ["/", "/index.html"], ["/old.html", "/old.html"],
  ])("the real CloudFront function reads %s as %s, and the tool agrees", (name, file) => {
    expect(rewrite(name)).toBe(file);
    expect(`/${servedFile("marketing", name)}`).toBe(file);
  });

  it.each([
    ["index.html", ["/", "/index.html"]],
    ["about/index.html", ["/about", "/about/", "/about/index.html"]],
    ["help/start/index.html", ["/help/start", "/help/start/", "/help/start/index.html"]],
    ["v1.2/index.html", ["/v1.2/", "/v1.2/index.html"]],
    ["v1.2/notes/index.html", ["/v1.2/notes/", "/v1.2/notes/index.html"]],
    ["docs/v1.2/index.html", ["/docs/v1.2/", "/docs/v1.2/index.html"]],
    ["old.html", ["/old.html"]],
    ["samples/ad.webp", ["/samples/ad.webp"]],
    ["LICENSE", []],
  ])("the public paths of %s are all the short and full forms that the real function sends to it", (key, names) => {
    expect(publicPaths("marketing", key)).toEqual(names);
    const forms = new Set([`/${key}`, `/${key}/`, ...(key.endsWith("index.html") ? [`/${key.slice(0, -"index.html".length)}`, `/${key.slice(0, -"/index.html".length)}`] : [])]);
    expect([...forms].filter((name) => rewrite(name) === `/${key}`).sort()).toEqual([...names].sort());
  });

  it("the workspace app has no short form, only its home page", () => {
    expect(publicPaths("web", "index.html")).toEqual(["/", "/index.html"]);
    expect(publicPaths("web", "help/index.html")).toEqual(["/help/index.html"]);
  });

  it.each([
    ["about2/index.html", ["/about2", "/about2/", "/about2/index.html"]],
    ["v1.2/index.html", ["/v1.2/", "/v1.2/index.html"]],
    ["v1.2/notes/index.html", ["/v1.2/notes/", "/v1.2/notes/index.html"]],
    ["docs/v1.2/index.html", ["/docs/v1.2/", "/docs/v1.2/index.html"]],
    ["old.html", ["/old.html"]],
  ])("%s: stays open while CloudFront serves it, and closes when it is gone", async (key, names) => {
    await live(key);
    // The a11-dev role: the cache clear is accepted, not finished, and nobody can see that.
    setFaults([denied], { staleCache: true });
    for (const more of [0, 1]) {
      await expect(retireNow({ time: hour(more) })).rejects.toThrow(`${key} is still served`);
      expect(last()).toMatchObject({ unfinished: "retire", retiring: [key] });
      for (const name of names) expect(answer(name).bytes.toString()).toBe(PAGE);
      expect(logs.join("\n")).not.toContain("gone from the public site");
    }
    setFaults([denied]);
    forgetCalls();
    await retireNow({ time: hour(2) });
    expect(deletions()).toEqual([]);
    for (const name of names) expect(answer(name).status).toBe(404);
    expect(last()).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
  });

  it.each(["/v1.2/", "/v1.2/index.html"])("one stale address is enough to keep it open: %s", async (bad) => {
    await live("v1.2/index.html");
    const fetch = (faulty) => async (url) => {
      if (url === `${site}${faulty}`) return new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
      const { status, bytes, headers } = answer(new URL(url).pathname, new URL(url).origin);
      return new Response(bytes, { status, headers });
    };
    await expect(retireNow({ fetch: fetch(bad) })).rejects.toThrow(`v1.2/index.html is still served (at ${bad})`);
    expect(last().retiring).toEqual(["v1.2/index.html"]);
    await retireNow({ fetch: fetch("/none") });
    expect(last().retiring).toBeUndefined();
  });

  it.each([["a server error", 500], ["a redirect", 301]])("one address with %s keeps it open", async (_name, status) => {
    await live("about2/index.html");
    await expect(retireNow({ fetch: async (url) => {
      if (url === `${site}/about2/index.html`) return new Response("", { status });
      const found = answer(new URL(url).pathname, new URL(url).origin);
      return new Response(found.bytes, { status: found.status, headers: found.headers });
    } })).rejects.toThrow(`answered ${status}, not 404 (at /about2/index.html)`);
    expect(last().retiring).toEqual(["about2/index.html"]);
  });

  it("does not ask for another file to disappear: the file v1.2 stays public at /v1.2", async () => {
    await live("v1.2/index.html");
    putObject(dir, bucket("marketing"), "v1.2", "another file", { ContentType: "text/plain" });
    clearCache(dir, bucket("marketing"));
    await retireNow();
    expect(deletions()).toEqual(["v1.2/index.html"]);
    expect(answer("/v1.2")).toMatchObject({ status: 200 });
    expect(answer("/v1.2").bytes.toString()).toBe("another file");
    expect(last().retiring).toBeUndefined();
  });

  it("old.html goes and old/index.html stays", async () => {
    await live("old.html", { "old/index.html": "<h1>Another page</h1>" });
    await retireNow();
    expect(answer("/old").bytes.toString()).toBe("<h1>Another page</h1>");
    expect(answer("/old.html").status).toBe(404);
  });

  it("asks for a name with a plus in its coded form too", async () => {
    await live("samples/a+b.webp");
    const asked = [];
    await retireNow({ fetch: async (url) => {
      asked.push(url);
      const found = answer(new URL(url).pathname, new URL(url).origin);
      return new Response(found.bytes, { status: found.status, headers: found.headers });
    } });
    expect(asked).toEqual(expect.arrayContaining([`${site}/samples/a+b.webp`, `${site}/samples/a%2Bb.webp`]));
  });

  it("the workspace app: a page in a folder is checked at its one address against the app's own answer", async () => {
    build("web", { ...web("AAAAAAA1"), "help/index.html": PAGE });
    await deploy();
    build("web", web("AAAAAAA1"));
    retire({ web: ["help/index.html"] });
    await deploy();
    setFaults([denied], { staleCache: true });
    await expect(retireNow()).rejects.toThrow("help/index.html is still served");
    setFaults([denied]);
    await retireNow();
    expect(answer("/help/index.html", "https://app.example.com")).toMatchObject({ status: 200 });
    expect(lockState("web").last.retiring).toBeUndefined();
  });

  it("publishes a page in a folder with a dot, and goes back to it", async () => {
    build("marketing", { ...marketing("AAAAAAA1"), "v1.2/index.html": PAGE, "sitemap.xml": sitemap("/", "/about", "/contact", "/v1.2/") });
    await deploy();
    build("marketing", { ...marketing("AAAAAAA1"), "v1.2/index.html": "<h1>New page</h1>", "sitemap.xml": sitemap("/", "/about", "/contact", "/v1.2/") });
    const { releaseId } = await deploy();
    expect(answer("/v1.2/").bytes.toString()).toBe("<h1>New page</h1>");
    await rollback(releaseId, "marketing");
    expect(answer("/v1.2/").bytes.toString()).toBe(PAGE);
  });

  it("a publish fails when only one address of a page has the old content", async () => {
    await deploy();
    await expect(deploy({ fetch: async (url) => {
      const found = answer(new URL(url).pathname, new URL(url).origin);
      return new Response(url === `${site}/about/` ? "old" : found.bytes, { status: found.status, headers: found.headers });
    } })).rejects.toThrow("about/index.html has other content (at /about/)");
  });

  it.each([
    ["a link", { "about/index.html": '<a href="/v1.2/">Old</a>' }],
    ["a relative link", { "contact/index.html": '<a href="../v1.2/">Old</a><form data-url="https://api.example.com/public"></form>' }],
    ["the sitemap", { "sitemap.xml": sitemap("/", "/about", "/contact", "/v1.2/") }],
    ["a script", { "about/index.html": '<script>location.href = "/v1.2/"</script>' }],
  ])("%s to /v1.2/ protects the page from removal", async (_name, more) => {
    await live("v1.2/index.html");
    for (const [key, text] of Object.entries(more)) putObject(dir, bucket("marketing"), key, text, { ContentType: key.endsWith(".xml") ? "application/xml" : "text/html" });
    clearCache(dir, bucket("marketing"));
    await expect(retireNow()).rejects.toThrow("a file on the list can still be in use");
    expect(deletions()).toEqual([]);
    expect(answer("/v1.2/").bytes.toString()).toBe(PAGE);
  });

  it("refuses a build that links to /v1.2: CloudFront does not find the page there", async () => {
    build("marketing", { ...marketing("AAAAAAA1"), "about/index.html": '<a href="/v1.2">Old</a>', "v1.2/index.html": PAGE });
    await expect(deploy()).rejects.toThrow("needs v1.2, which is not there");
  });
});

describe("the text of a damage never decides about a deletion (seventh review)", () => {
  const A = "samples/a.webp";
  const B = "samples/b.webp";
  const OLD_ID = "20261226T230000Z-0123abcd";
  const pages = { web, marketing };
  const url = { web: "https://app.example.com", marketing: "https://site.example.com" };
  const FALLBACK = "its list of files is missing or damaged";
  const publicText = (site, key) => serve(dir, stack, `${url[site]}/${key}`).bytes.toString();
  const retireNow = (given, ...more) => release(["retire", "PapaDevStack", "--apply", ...more], given);
  const clears = () => calls(dir).filter(({ action }) => action === "create-invalidation");
  const last = (site) => lockState(site).last;
  const open = { release: OLD_ID, commit: COMMIT, result: "incomplete", unfinished: "retire", was: "published", removal: OLD_ID, goBack: OLD_ID };
  const states = {
    "a freed lock": (site, record) => ({ ...lockState(site), last: record }),
    "a held lock that ran out": (site, record) => ({ state: "held", action: "retire", release: OLD_ID, expiresAt: Date.parse("2026-12-26T23:59:00Z"), changed: true, last: record }),
  };
  const store = (site, state) => putObject(dir, bucket(site), LOCK_KEY, JSON.stringify(state), {});
  const cases = ["marketing", "web"].flatMap((site) => Object.keys(states).map((state) => [site, state]));
  let first;
  /** A and B are live, the reviewed list has only A, and the tool itself has refused [B, 7] and saved what it found. */
  async function refusedOnce(site, retiring = [B, 7]) {
    build(site, { ...pages[site]("AAAAAAA1"), [A]: "picture a", [B]: "picture b" });
    await deploy();
    first = (await deploy()).releaseId;
    build(site, pages[site]("AAAAAAA1"));
    store(site, { state: "free", last: { ...open, retiring } });
    retire({ [site]: [A] });
    await expect(retireNow()).rejects.toThrow("Nothing was changed");
    expect(last(site)).toMatchObject({ noList: OLD_ID, damage: expect.stringMatching(/\S/), retiring });
    logs = [];
    forgetCalls();
  }
  /** Changes the record that the tool saved, as a second fault would. */
  function change(site, state, edit) {
    const record = JSON.parse(JSON.stringify(last(site)));
    edit(record);
    store(site, states[state](site, record));
    forgetCalls();
  }
  async function refuses(site, given, ...more) {
    const { message } = await retireNow(given, ...more).then(() => ({ message: "it did not stop" }), (error) => error);
    expect([...deletions(), ...clears(), ...puts()]).toEqual([]);
    for (const [key, text] of [[A, "picture a"], [B, "picture b"]]) {
      expect(contents(site)[key].text).toBe(text);
      expect(publicText(site, key)).toBe(text);
    }
    expect(message).toContain("Nothing was changed");
    expect(message).toContain(`still names ${B}`);
    expect(message).toContain("That does not allow a deletion");
    expect(message).toContain(`--keep ${site}/${B}`);
    expect(message).toMatch(/Its record cannot be used: [^\s.,]/);
    expect(last(site)).toMatchObject({ result: "incomplete", unfinished: "retire", noList: expect.stringMatching(/^(\d{8}T\d{6}Z-[0-9a-f]{8}|unknown)$/), damage: expect.stringMatching(/\S/) });
    expect(last(site).retiring).toContain(B);
    return message;
  }
  const set = (fields) => (record) => Object.assign(record, fields);
  const drop = (...names) => (record) => { for (const name of names) delete record[name]; };
  const texts = [
    ["empty", set({ damage: "" })],
    ["one space", set({ damage: " " })],
    ["tabs and new lines", set({ damage: "\t\r\n \n" })],
    ["only invisible characters", set({ damage: "\u200b\u0000\ufeff" })],
    ["missing", drop("damage")],
    ["null", set({ damage: null })],
    ["true", set({ damage: true })],
    ["false", set({ damage: false })],
    ["0", set({ damage: 0 })],
    ["7", set({ damage: 7 })],
    ["an object", set({ damage: {} })],
    ["an empty list", set({ damage: [] })],
    ["a list with text", set({ damage: ["none"] })],
  ];
  const markers = [
    ["noList is empty text, and so is the damage", set({ noList: "", damage: "" })],
    ["noList is null, and the damage is empty", set({ noList: null, damage: "" })],
    ["noList is false, and the damage is false", set({ noList: false, damage: false })],
    ["noList is 0, and the damage is missing", (record) => { record.noList = 0; delete record.damage; }],
    ["noList is a list, and the damage is empty", set({ noList: [], damage: "" })],
    ["noList is not a release id, and the damage is empty", set({ noList: "latest", damage: "" })],
    ["noList is missing, and the damage is empty", (record) => { record.damage = ""; delete record.noList; }],
    ["noList is missing, and the damage is null", (record) => { record.damage = null; delete record.noList; }],
    ["the entry that cannot be read is gone too", set({ damage: "", retiring: [B] })],
    ["the list has the same file twice now", set({ damage: "", retiring: [B, B] })],
    ["the list is text now", set({ damage: "", retiring: B })],
    ["\"unfinished\" is gone too", (record) => { record.damage = ""; delete record.unfinished; }],
    ["\"was\" is gone too", (record) => { record.damage = ""; delete record.was; }],
    ["the state says published", set({ damage: "", result: "published", unfinished: null })],
    ["every other id is gone", (record) => { record.damage = ""; for (const name of ["release", "commit", "removal", "goBack"]) delete record[name]; }],
    ["both marks are gone, but the entry that cannot be read is still there", drop("noList", "damage")],
  ];

  describe.each(cases)("%s, %s", (site, state) => {
    it.each(texts)("the text is %s: stops each time and says why in other words", async (_name, edit) => {
      await refusedOnce(site);
      change(site, state, edit);
      for (const more of [0, 1, 2]) expect(await refuses(site, { time: hour(more) })).toContain(`cannot be used: ${FALLBACK}`);
      // What the tool saved is as safe as before: the same fault again gives the same answer.
      expect(last(site).damage).toContain(FALLBACK);
      change(site, state, edit);
      await refuses(site, { time: hour(3) });
    });

    it.each(markers)("%s: stops each time", async (_name, edit) => {
      await refusedOnce(site);
      change(site, state, edit);
      for (const more of [0, 1, 2]) await refuses(site, { time: hour(more) });
    });

    it("control: a normal text stays as it is", async () => {
      await refusedOnce(site);
      change(site, state, set({ damage: "a person wrote this" }));
      for (const more of [0, 1, 2]) expect(await refuses(site, { time: hour(more) })).toContain("cannot be used: a person wrote this");
      expect(last(site).damage).toBe("a person wrote this");
    });

    it("a preview gives the same answer and changes nothing, then --apply stops too", async () => {
      await refusedOnce(site);
      change(site, state, set({ damage: "" }));
      const before = lockState(site);
      await expect(release(["retire", "PapaDevStack"], { time: hour(0) })).rejects.toThrow(`still names ${B}`);
      expect(lockState(site)).toEqual(before);
      await refuses(site, { time: hour(0) });
    });

    it("a rollback in an emergency keeps the mark, also when the text is emptied again after it", async () => {
      await refusedOnce(site);
      change(site, state, set({ damage: "" }));
      await rollback(first, site, { time: hour(0) }, "--retired", "skip");
      expect(deletions()).toEqual([]);
      expect(last(site)).toMatchObject({ unfinished: "retire", noList: OLD_ID, damage: FALLBACK, retiring: [B, 7] });
      forgetCalls();
      await refuses(site, { time: hour(1) });
      change(site, state, set({ damage: "" }));
      await refuses(site, { time: hour(2) });
    });

    it("a publish stops and does not lose the mark", async () => {
      await refusedOnce(site);
      change(site, state, set({ damage: "" }));
      await expect(deploy({ time: hour(0) })).rejects.toThrow(FALLBACK);
      expect(last(site)).toMatchObject({ noList: OLD_ID, damage: FALLBACK });
      forgetCalls();
      await refuses(site, { time: hour(1) });
    });

    it("a recovery that is killed, an empty text in its lock, then --keep", async () => {
      await refusedOnce(site);
      change(site, state, set({ damage: "" }));
      await expect(retireNow({ ...vanishing(({ command }) => command?.[1] === "create-invalidation"), time: hour(0) }, "--keep", `${site}/${B}`)).rejects.toThrow();
      expect(deletions()).toEqual([A]);
      expect(lockState(site)).toMatchObject({ state: "held", changed: true, last: { noList: OLD_ID, damage: FALLBACK } });
      // The lock of the killed run, as it wrote it, with a second fault in it.
      store(site, { ...lockState(site), last: { ...last(site), damage: "" } });
      forgetCalls();
      await expect(retireNow({ time: hour(1) })).rejects.toThrow(`${B} is not in`);
      expect([...deletions(), ...clears()]).toEqual([]);
      expect(last(site).retiring).toContain(B);
      await retireNow({ time: hour(2) }, "--keep", `${site}/${B}`);
      expect(deletions()).toEqual([]);
      expect(publicText(site, B)).toBe("picture b");
      expect(last(site)).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
    });

    it("--keep solves it: only A goes, and the record closes", async () => {
      await refusedOnce(site);
      change(site, state, set({ damage: "" }));
      await retireNow({ time: hour(0) }, "--keep", `${site}/${B}`);
      expect(deletions()).toEqual([A]);
      expect(publicText(site, A)).not.toBe("picture a");
      expect(publicText(site, B)).toBe("picture b");
      expect(last(site)).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
    });

    it("the reviewed list solves it: B goes only when a person lists it", async () => {
      await refusedOnce(site);
      change(site, state, set({ damage: "" }));
      await refuses(site, { time: hour(0) });
      retire({ [site]: [A, B] });
      await retireNow({ time: hour(1) });
      expect(deletions().sort()).toEqual([A, B]);
      expect(last(site)).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
    });

    it("control: a whole record still finishes its own removal", async () => {
      await refusedOnce(site);
      store(site, states[state](site, { ...open, retiring: [B] }));
      retire({});
      forgetCalls();
      await retireNow({ time: hour(0) });
      expect(deletions()).toEqual([B]);
      expect(contents(site)[A].text).toBe("picture a");
      expect(last(site)).toMatchObject({ result: "published" });
    });
  });
});

describe("the way back after a release that finished on one website only (fourth review, finding 2)", () => {
  const change = (version, title) => { build("web", web(version)); build("marketing", marketing(version, title)); };
  const run2 = async (work) => { logs = []; await work(); const lines = logs; logs = []; return lines; };
  const origin = (site) => stack.outputs[site === "web" ? "WebPublicUrl" : "MarketingPublicUrl"];
  /** The public address of one website answers 500. */
  const down = (site) => ({ fetch: async (url) => {
    const { status, bytes, headers } = serve(dir, stack, url);
    return url.startsWith(origin(site)) ? new Response("fault", { status: 500 }) : new Response(bytes, { status, headers });
  } });
  const fails = (given, reason) => expect(deploy(given)).rejects.toThrow(reason);
  /** Contents and headers in storage, and what the public address answers. */
  const isFirst = (...sites) => { for (const site of sites) {
    expect(contents(site)).toMatchObject(first[site]);
    expect(serve(dir, stack, `${origin(site)}/`).bytes.toString()).toBe(first[site]["index.html"].text);
  } };
  const only = (lines, site) => lines.join("\n").match(new RegExp(`Only ${site}, the other website stays as it is now: (.*)`))?.[1];
  const runPrinted = (command) => followAdvice([`preview this: ${command}`]);
  let first;
  beforeEach(async () => {
    await deploy();
    putObject(dir, bucket("marketing"), "robots.txt", "User-agent: *", { ContentType: "text/plain", CacheControl: "max-age=60", ContentLanguage: "en", Metadata: { note: "kept" } });
    putObject(dir, bucket("web"), "robots.txt", "User-agent: app", { ContentType: "text/plain", Metadata: { note: "web" } });
    first = { web: contents("web"), marketing: contents("marketing") };
    const extra = { "robots.txt": "User-agent: app" };
    build("web", { ...web("BBBBBBB2"), ...extra });
    build("marketing", marketing("BBBBBBB2", "two"));
  });
  const next = (version, title) => { change(version, title); build("web", { ...web(version), "robots.txt": "User-agent: app" }); };

  it.each(["marketing", "web"])("the public check of %s fails, and the second run changes nothing", async (site) => {
    const failed = await run2(() => fails(down(site), `${site}: the public site is not as expected`));
    forgetCalls();
    const lines = await run2(deploy);
    expect(puts()).toEqual([]);
    const id = (text) => text.join("\n").match(/--release (\S+) --site all/)?.[1];
    expect(id(lines)).toBe(id(failed));
    const commands = await followAdvice(lines);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("--site all");
    isFirst("web", "marketing");
  });

  it.each([
    ["the storage of web", [{ command: "s3api put-object", key: "assets/index-BBBBBBB2.js", code: "InternalError" }]],
    ["the storage of marketing", [{ command: "s3api put-object", key: "llms.txt", code: "InternalError" }]],
    ["the cache clear", [{ command: "cloudfront create-invalidation", code: "InternalError" }]],
  ])("a fault in %s, then a good second run", async (_name, faults) => {
    setFaults(faults);
    await fails({}, "InternalError");
    setFaults([]);
    expect(await followAdvice(await run2(deploy))).not.toHaveLength(0);
    isFirst("web", "marketing");
  });

  it.each([["web", "marketing"], ["marketing", "web"]])("each website can also go back alone: %s", async (site, other) => {
    await fails(down("marketing"), "public site");
    const lines = await run2(() => deploy({ git: (...command) => (command[0] === "rev-parse" ? "b".repeat(40) : "") }));
    const newer = contents(other);
    expect(lines.join("\n")).toContain(`${site} then has commit ${COMMIT.slice(0, 7)}, as it was live at 2026-12-27T00:00:00.000Z.`);
    await runPrinted(only(lines, site));
    isFirst(site);
    expect(contents(other)).toEqual(newer);
    // Alone and then the other one gives the same as both together.
    await runPrinted(only(lines, other));
    isFirst("web", "marketing");
  });

  it.each(["web", "marketing"])("the second run changes only %s", async (site) => {
    await fails(down("marketing"), "public site");
    build(site, site === "web" ? { ...web("CCCCCCC3"), "robots.txt": "User-agent: app" } : marketing("CCCCCCC3", "three"));
    expect(await followAdvice(await run2(deploy))).toHaveLength(1);
    isFirst("web", "marketing");
  });

  it("several failed runs before a good one, also with a newer build", async () => {
    await fails(down("marketing"), "public site");
    // A failed run that changes nothing still names the way back.
    const again = await run2(() => fails(down("marketing"), "public site"));
    expect(again.join("\n")).toContain("--site all");
    next("CCCCCCC3", "three");
    await fails(down("web"), "public site");
    await fails(down("marketing"), "public site");
    expect(await followAdvice(await run2(deploy))).toHaveLength(1);
    isFirst("web", "marketing");
  });

  it.each([
    ["during the public check of marketing", ({ url }) => url?.startsWith("https://site.example.com")],
    ["before it frees the lock of marketing", ({ command }) => command?.[1] === "put-object" && command.includes(LOCK_KEY) && command.includes(bucket("marketing")) && JSON.parse(readFileSync(command[command.indexOf("--body") + 1])).state === "free"],
  ])("a process that disappears %s", async (_name, matches) => {
    await deploy(vanishing(matches)).catch(() => {});
    expect(lockState("marketing").state).toBe("held");
    expect(await followAdvice(await run2(() => deploy({ time: hour(1) })), { time: hour(2) })).toHaveLength(1);
    isFirst("web", "marketing");
  });

  it("in a new process without the copies: names them for both websites and prints no command", async () => {
    await fails(down("marketing"), "public site");
    const lines = await run2(() => deploy({ env: { PAPA_RELEASE_DIR: path.join(dir, "other releases") } }));
    expect(await followAdvice(lines)).toEqual([]);
    const ids = ["web", "marketing"].map((site) => lines.join("\n").match(new RegExp(`${site}: the last complete copy is (\\S+), but it cannot be used`))?.[1]);
    expect(ids[0]).toBe(ids[1]);
    await rollback(ids[0], "all");
    isFirst("web", "marketing");
  });

  it("in the a11-dev workflow: says for both websites that the copy ends with the job", async () => {
    await fails(down("marketing"), "public site");
    const lines = await run2(() => deploy({ env: { PAPA_RELEASE_DIR: path.join(dir, "releases"), GITHUB_ACTIONS: "true" } }));
    expect(await followAdvice(lines)).toEqual([]);
    for (const site of ["web", "marketing"]) expect(lines.join("\n")).toMatch(new RegExp(`${site}: the saved copy \\S+ is not kept after this job`));
  });

  it("another valid copy for each website: prints both and says to run both", async () => {
    build("marketing", marketing("AAAAAAA1"));
    putObject(dir, bucket("marketing"), "robots.txt", "User-agent: *", { ContentType: "text/plain", Metadata: {} });
    first.marketing = contents("marketing");
    await fails(down("web"), "public site");
    next("CCCCCCC3", "three");
    await fails(down("marketing"), "public site");
    const lines = await run2(deploy);
    expect(lines.join("\n")).toContain("To restore both, run both.");
    const commands = await followAdvice(lines);
    expect(commands.map((command) => command.match(/--site (\S+)/)[1])).toEqual(["web", "marketing"]);
    isFirst("web", "marketing");
  });

  it("says so when only one website can go back", async () => {
    putObject(dir, bucket("marketing"), "robots.txt", "packed", { ContentType: "text/plain", ContentEncoding: "zstd", Metadata: {} });
    await fails(down("marketing"), "public site");
    const lines = await run2(deploy);
    expect(lines.join("\n")).toContain("WARNING: this does not restore both websites");
    expect((await followAdvice(lines)).map((command) => command.match(/--site (\S+)/)[1])).toEqual(["web"]);
    isFirst("web");
  });

  it("with an open removal: goes back on both websites and keeps the retired file away", async () => {
    const OLD = "samples/old.webp";
    build("marketing", { ...marketing("BBBBBBB2", "two"), [OLD]: "old picture" });
    await deploy();
    build("marketing", marketing("BBBBBBB2", "two"));
    retire({ marketing: [OLD] });
    await deploy();
    const before = { web: contents("web"), marketing: contents("marketing") };
    delete before.marketing[OLD];
    next("CCCCCCC3", "three");
    await fails(down("marketing"), "public site");
    setFaults([{ command: "cloudfront create-invalidation", code: "ServiceUnavailable" }]);
    await expect(release(["retire", "PapaDevStack", "--apply"])).rejects.toThrow("ServiceUnavailable");
    setFaults([]);
    const [command] = await followAdvice(await run2(deploy));
    expect(command).toContain("--site all --retired skip");
    for (const site of ["web", "marketing"]) expect(contents(site)).toMatchObject(before[site]);
    expect(contents("marketing")[OLD]).toBeUndefined();
    expect(lockState("marketing").last.retiring).toEqual([OLD]);
  });

  it("control: a good release, then an unchanged one, prints no way back and keeps no old id", async () => {
    await deploy();
    const lines = await run2(deploy);
    expect(await followAdvice(lines)).toEqual([]);
    for (const site of ["web", "marketing"]) expect(lockState(site).last).toEqual({ release: expect.any(String), commit: COMMIT, result: "published" });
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
  expect(references("marketing", "x.html", `<a href="/contact?topic=a&#38;open=1"><img srcset="/a.webp 1x, /b.webp 2x"><a href="//cdn.example.com/x.js">`).needs).toEqual(["contact/index.html", "a.webp", "b.webp"]);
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

  it("prints a way back that works as it is, in a shell, after a stop and a good second run", async () => {
    await script(["PapaDevStack", "--apply"]);
    const before = contents("marketing");
    build("marketing", { ...marketing("BBBBBBB2", "two"), "pricing/index.html": stack.outputs.WebPublicUrl });
    setFaults([{ command: "s3api put-object", key: "index.html", code: "InternalError" }]);
    await expect(script(["PapaDevStack", "--apply"])).rejects.toMatchObject({ code: 1 });
    setFaults([]);
    const { stdout } = await script(["PapaDevStack", "--apply"], { GITHUB_ACTIONS: "" });
    const command = stdout.match(/preview this: (.*)/)?.[1] ?? `node scripts/static-release.mjs rollback PapaDevStack --release ${stdout.match(/saved release (\S+)\./)[1]} --site marketing`;
    const shell = (line) => promisify(execFile)("bash", ["-c", line], { cwd: root(), env: { ...process.env, NODE_USE_ENV_PROXY: "", PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, FAKE_AWS_DIR: dir, PAPA_RELEASE_DIR: path.join(dir, "releases") } });
    expect((await shell(command)).stdout).toContain("Preview only");
    await shell(`${command} --apply`);
    expect(contents("marketing")).toMatchObject(before);
  }, 60_000);

  // This folder has no installed packages, as a checkout before "npm ci".
  it("without npm ci, refuses a removal before any request to AWS, and still goes back", async () => {
    await script(["PapaDevStack", "--apply"]);
    const before = contents("marketing");
    const [id] = readdirSync(releases());
    build("marketing", { ...marketing("BBBBBBB2", "two"), "pricing/index.html": stack.outputs.WebPublicUrl });
    await script(["PapaDevStack", "--apply"]);
    const back = readdirSync(releases()).find((name) => name !== id);
    retire({ marketing: ["samples/ad.webp"] });
    const tool = (...args) => promisify(execFile)(process.execPath, ["scripts/static-release.mjs", ...args], { cwd: root(), env: { ...process.env, NODE_USE_ENV_PROXY: "", PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, FAKE_AWS_DIR: dir, PAPA_RELEASE_DIR: path.join(dir, "releases") } });
    forgetCalls();
    await expect(tool("retire", "PapaDevStack", "--apply")).rejects.toMatchObject({ stderr: expect.stringContaining("Nothing was changed. Run npm ci") });
    expect(calls(dir)).toEqual([]);
    await tool("rollback", "PapaDevStack", "--release", back, "--site", "marketing", "--retired", "restore", "--apply");
    expect(contents("marketing")).toMatchObject(before);
  }, 60_000);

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
