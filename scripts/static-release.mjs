#!/usr/bin/env node
// Publishes, restores and retires the files of the two static websites (docs/static-releases.md).
//   scripts/deploy-static.sh PapaDevStack [--apply]                                   (builds, then calls "deploy")
//   node scripts/static-release.mjs rollback PapaDevStack --release <id> --site web|marketing|all [--apply]
//   node scripts/static-release.mjs retire PapaDevStack [--apply]
// Without --apply nothing remote changes. A production stack also needs PAPA_ALLOW_PROD=yes, even for a preview.
// Only "retire" deletes, and only the files named in scripts/retired-pages.json.
/* global AbortController, AbortSignal, Buffer, TextDecoder, fetch, setTimeout */
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

// Only "retire" needs these packages. A rollback in an emergency must also work before "npm ci".
const { fromMarkdown } = await import("mdast-util-from-markdown").catch(() => ({}));
const { decodeHTML, decodeHTMLAttribute, decodeHTMLStrict } = await import("entities/decode").catch(() => ({}));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STACKS = { PapaDevStack: "dev", PapaProdStack: "prod" };
// "fallback" is what CloudFront answers for an address with no file (errorResponses in infra/lib/papa-stack.ts).
const SITES = {
  web: { outputs: { bucket: "WebBucketName", distribution: "WebDistributionId", url: "WebPublicUrl" }, dist: "apps/web/dist", required: ["index.html"], fallback: { file: "index.html", status: 200 } },
  marketing: {
    outputs: { bucket: "MarketingBucketName", distribution: "MarketingDistributionId", url: "MarketingPublicUrl" },
    dist: "apps/marketing/dist",
    required: ["index.html", "404.html", "sitemap.xml", "robots.txt", "llms.txt"],
    fallback: { file: "404.html", status: 404 },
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
const decoded = ({ bytes, headers }) => {
  const steps = (headers.ContentEncoding ?? "").toLowerCase().split(",").map((step) => step.trim()).filter((step) => step && step !== "identity");
  return steps.reduceRight((content, step) => {
    if (!Object.hasOwn(DECODERS, step)) throw new Error(`the compression "${step}" is not known`);
    return DECODERS[step](content, { maxOutputLength: 64 * 1024 * 1024 });
  }, bytes);
};
const DECODERS = { gzip: gunzipSync, "x-gzip": gunzipSync, br: brotliDecompressSync, deflate: inflateSync };
/** The text of a stored file, for reading its links. It throws when the text cannot be known: a link could hide there. */
const textOf = (file) => new TextDecoder("utf-8", { fatal: true }).decode(decoded(file));
const UNREADABLE = "cannot be read, so its links are not known";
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
  const takes = { deploy: ["commit"], rollback: ["release", "site", "retired"], retire: ["keep"] }[command];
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
  if (args.keep !== undefined && !args.keep.split(",").every((entry) => Object.keys(SITES).some((site) => entry.startsWith(`${site}/`) && SAFE_KEY.test(entry.slice(site.length + 1))))) {
    return fail("--keep is a list of website and file with commas, such as marketing/samples/old.webp.");
  }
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

const ASSET = "(?:js|css|webp|png|svg|jpg|ico|woff2)";
// Any file type. It is only used for "may" and "loose", so a wide match cannot stop a publish.
const ANY = "[A-Za-z0-9]{1,12}";
const HERE = "https://here.invalid";
/** Text with its HTML character codes read by the HTML standard. Before "npm ci" only the usual ones are known; "retire" does not run then. */
const plain = (text, decode = decodeHTML) => (decode ? decode(text) : text.replace(/&(?:amp|quot|apos|lt|gt|sol|period|#(\d+)|#x([0-9a-f]+));/gi, (all, ten, hex) => {
  const code = ten ? Number(ten) : hex ? parseInt(hex, 16) : null;
  if (code !== null) return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  return { "&amp;": "&", "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">", "&sol;": "/", "&period;": "." }[all.toLowerCase()];
}));

/** Text with its escapes undone: "\/old.webp" and "\u002fold.webp" in a script or JSON, "old\.webp" in CSS. */
const unescaped = (given, css) => {
  const text = given.replace(/\\(?:\r\n|[\n\r\f])/g, ""); // A string that goes on in the next line.
  const char = (code) => (parseInt(code, 16) <= 0x10ffff ? String.fromCodePoint(parseInt(code, 16)) : "");
  return css
    ? text.replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gi, (_, code, other) => (code ? char(code) : other))
    : text.replace(/\\(?:u([0-9a-f]{4})|x([0-9a-f]{2})|u\{([0-9a-f]{1,6})\}|\/)/gi, (_, a, b, c) => (a ?? b ?? c ? char(a ?? b ?? c) : "/"));
};

/**
 * The file that CloudFront reads for a path. For the marketing site it is the rule of MarketingIndexRewriteFn in
 * infra/lib/papa-stack.ts: a dot anywhere in the path stops the short form, so /v1.2 is not the page v1.2/index.html.
 * A test compares this with that function.
 */
export const servedFile = (site, pathname) => {
  if (pathname === "/") return "index.html";
  if (site !== "marketing") return pathname.slice(1);
  return `${pathname}${pathname.endsWith("/") ? "index.html" : pathname.includes(".") ? "" : "/index.html"}`.slice(1);
};
/** Every public path of a file, the usual one first: /about, /about/ and /about/index.html, but only /v1.2/ and /v1.2/index.html. */
export const publicPaths = (site, key) => {
  const folder = key === "index.html" ? "/" : key.endsWith("/index.html") ? `/${key.slice(0, -"index.html".length)}` : null;
  return [...(folder ? [folder.slice(0, -1) || "/", folder] : []), `/${key}`].filter((name, i, all) => servedFile(site, name) === key && all.indexOf(name) === i);
};

/** The file that a link means when it stands on this address, as CloudFront finds it, or null for another host or a page of the app. */
function linkedFile(site, value, base, hosts) {
  try {
    const url = new URL(value.trim(), base);
    if (!/^https?:$/.test(url.protocol) || (url.origin !== HERE && !hosts.includes(url.host))) return null;
    if (site !== "marketing" && (url.pathname.endsWith("/") || !path.posix.extname(url.pathname))) return null;
    return decodeURIComponent(servedFile(site, url.pathname));
  } catch {
    return null;
  }
}

/** The tags of an HTML text with their attributes: name, value and the value as written. An address in angle brackets, such as <https://…>, is not a tag. */
const tagsOf = (html) => [...html.matchAll(/<\??([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi)].map(({ 1: name, 2: rest, index }) => ({
  name: name.toLowerCase(),
  index,
  attributes: [...rest.matchAll(/([^\s"'=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)].map(([, attribute, a, b, c]) => [attribute.toLowerCase(), plain(a ?? b ?? c, decodeHTMLAttribute), a ?? b ?? c]),
})).filter(({ name }) => !name.endsWith(":"));

/** A Markdown or plain text file where each link to another site has a short address, so that nothing in its query looks like a link here. */
function withoutOtherTargets(text, tree, hosts) {
  const elsewhere = (value) => URL.canParse(value, HERE) && ![HERE, ...hosts.flatMap((host) => [`https://${host}`, `http://${host}`])].includes(new URL(value, HERE).origin);
  const other = "https://other.invalid/";
  const changes = [];
  const visit = (node) => {
    const from = node.position.start.offset;
    const source = text.slice(from, node.position.end.offset);
    if (node.type === "html") {
      let changed = source;
      for (const { attributes } of tagsOf(node.value)) for (const [name, value, written] of attributes) {
        if (!["href", "src"].includes(name) || !elsewhere(value)) continue;
        // In a quote the source has a ">" at the start of each line, also inside a value.
        const pattern = written.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\r?\n/g, "\\r?\\n[ \\t>]*");
        changed = changed.replace(new RegExp(`(=[\\s>]*)(?:"${pattern}"|'${pattern}'|${pattern}(?=[\\s>]))`, "g"), `$1"${other}"`);
      }
      if (changed !== source) changes.push([from, source.length, changed]);
    } else if (node.url && elsewhere(node.url)) {
      if (source.startsWith("<")) changes.push([from, source.length, `<${other}>`]);
      // The address is after the last "](" or "]:" that gives what the parser read. If none does, the text stays as it is.
      else for (const { index } of [...source.matchAll(/\][(:]/g)].reverse()) {
        const [, space, written] = /^([\s>]*)(<(?:\\.|[^<>\n\\])*>|\S+)/.exec(source.slice(index + 2, node.type === "definition" ? undefined : -1)) ?? [];
        if (written === undefined) continue;
        const value = written.replace(/^<(.*)>$/, "$1").replace(/\\([!-/:-@[-`{-~])/g, "$1");
        if (plain(value, decodeHTMLStrict) !== node.url) continue;
        changes.push([from + index + 2 + space.length, written.length, other]);
        break;
      }
    }
    node.children?.forEach(visit);
  };
  visit(tree);
  return changes.sort(([a], [b]) => b - a).reduce((all, [from, length, value]) => all.slice(0, from) + value + all.slice(from + length), text);
}

/**
 * The links in a Markdown or plain text file: Markdown links, pictures and link definitions, "href" and "src" of HTML tags,
 * and full addresses of this site. A Markdown parser finds them where the rules of Markdown decide, for example in a quote
 * over several lines. The patterns after it also find what is no link for Markdown, such as a link in a code block.
 */
function textLinks(text, hosts) {
  const found = new Set();
  // In text whose codes were read already, the value as written is the right one: "&amp;num;" is a plain "&num;".
  const fromTags = (html, read = false) => {
    for (const { attributes } of tagsOf(html)) for (const [name, value, written] of attributes) if (["href", "src"].includes(name)) found.add(read ? written : value);
  };
  const visit = (node) => {
    if (node.url) found.add(node.url);
    // The parser has taken out the ">" of a quote, so a tag over several lines is whole here.
    if (node.type === "html") fromTags(node.value);
    node.children?.forEach(visit);
  };
  if (fromMarkdown) {
    const tree = fromMarkdown(text);
    visit(tree);
    text = withoutOtherTargets(text, tree, hosts);
  }
  // "\_" is a plain "_" in Markdown, and "&amp;" a plain "&".
  for (const source of new Set([text, plain(text.replace(/\\([!-/:-@[-`{-~])/g, "$1"))])) {
    for (const [, value] of source.matchAll(/\]\(\s*<([^<>\n]*)>/g)) found.add(value);
    for (const [, value] of source.matchAll(/\]\(\s*((?:[^\s()<>]|\([^\s()]*\))+)/g)) found.add(value);
    for (const [, value] of source.matchAll(/^[ \t>]*\[[^\]\n]+\]:\s*<?([^\s<>]+)/gm)) found.add(value);
    fromTags(source, source !== text);
    // Full addresses, also without "https://". A sentence can end right after one.
    for (const [word] of withoutOtherSites(source, hosts).matchAll(/[^\s<>()[\]"'`,;|*]+/g)) {
      const start = word.replace(/^[_~]+/, "");
      // "_" and "~" at the end can belong to the address or to the text around it, so both meanings count.
      for (const value of [start.replace(/[.:!?]+$/, ""), start.replace(/[.:!?_~]+$/, "")]) {
        if (/^(?:https?:)?\/\//i.test(value)) found.add(value);
        else if (hosts.some((host) => value.toLowerCase().startsWith(`${host}/`))) found.add(`https://${value}`);
      }
    }
  }
  return found;
}

/** Text without the addresses of other sites: "x,site.example.com/old" in the query of one is not a link here. "https://" after a comma starts a new address. */
const withoutOtherSites = (text, hosts) => text.replace(/https?:\/\/[^\s<>()[\]"'`|*]+/gi, (all) =>
  all.split(/[,;]+(?=https?:\/\/)/i).filter((part) => !URL.canParse(part) || hosts.includes(new URL(part).host)).join(" "));

/**
 * What a file names, as keys. "needs" must exist. "may" has a second possible meaning, so it only stops a removal.
 * "loose" holds addresses in a script or JSON file that count from the page that uses it. An import counts from the script itself,
 * so it is not one of them. "stems" are the relative starts of addresses that a script builds. "bases" is where the links of this file count from.
 */
export function references(site, key, text, hosts = []) {
  const needs = new Set();
  const may = new Set();
  const loose = new Set();
  const stems = new Set();
  const kind = extension(key);
  const markup = kind === "html" || kind === "svg";
  const page = text.replace(/(<(script|style)\b[^>]*>)[\s\S]*?<\/\2>/gi, "$1");
  const comments = [...page.matchAll(/<!--[\s\S]*?-->/g)].map((found) => [found.index, found.index + found[0].length]);
  const tags = markup ? tagsOf(page).map((tag) => ({ ...tag, live: !comments.some(([from, to]) => tag.index > from && tag.index < to) })) : [];
  // The first <base> with an address counts. One in a comment, or with an address that is not http, does not.
  const start = tags.filter(({ name, live }) => name === "base" && live).map(({ attributes }) => attributes.find(([name]) => name === "href")?.[1]).find((value) => value !== undefined);
  const bases = publicPaths(site, key).map((name) => {
    const address = `${HERE}${name}`;
    const base = start !== undefined && URL.canParse(start, address) ? new URL(start, address) : null;
    return base && /^https?:$/.test(base.protocol) ? base.href : address;
  });
  const add = (value, certain = true) => bases.forEach((base, i) => {
    const target = linkedFile(site, value, base, hosts);
    if (target) (certain && i === 0 ? needs : may).add(target);
  });

  for (const { name, attributes } of tags) for (const [attribute, value] of attributes) {
    if (name === "base") continue;
    if (attribute === "srcdoc") {
      // A page inside this page. Its links count from the same address, unless it has its own <base>, which comes first here.
      const inner = references(site, key, start === undefined ? value : `${value}<base href="${start.replaceAll('"', "%22")}">`, hosts);
      for (const target of [...inner.needs, ...inner.may]) may.add(target);
      for (const stem of inner.stems) stems.add(stem);
    }
    if (name === "meta" && attribute === "content" && /^[\d.\s]*[;,]\s*url\s*=/i.test(value)) add(value.replace(/^.*?=\s*["']?|["']\s*$/g, ""));
    if (["href", "xlink:href", "src", "poster"].includes(attribute) || (name === "object" && attribute === "data")) add(value);
    else if (["srcset", "imagesrcset"].includes(attribute)) for (const part of value.split(",")) add(part.trim().split(/\s+/)[0]);
    else if (new RegExp(`^\\S+\\.${ANY}(?:[?#]\\S*)?$`).test(value)) add(value, false);
    // The picture for shared links has a full address, always the production one. It counts on every stage, on purpose:
    // the same pages go to production next, so a11-dev must catch a page that names a removed picture.
    // The app also names the picture of the marketing site, so this is for the marketing pages only.
    if (site === "marketing" && name === "meta" && attribute === "content" && /^https:\/\/[^/]+\/.+\.(?:png|jpg|webp)$/.test(value)) add(new URL(value).pathname);
  }
  if (markup || kind === "css") {
    const inCss = (source) => [...source.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)|@import\s*(["'])(.*?)\3/gi)].map((m) => m[2] ?? m[4]).filter((value) => !value.includes("${"));
    // Only a "url(" that is written as such must have its file. "url&lpar;/old.js&rpar;" is text on a page.
    for (const [written] of text.matchAll(/url\([^)]*\)|@import\s*(["']).*?\1/gi)) for (const value of inCss(plain(written))) {
      add(value, !value.includes("\\") && new RegExp(`\\.${ASSET}(?:[?#]|$)`, "i").test(value.trim()));
    }
    for (const source of new Set([plain(text), unescaped(plain(text), true)])) for (const value of inCss(source)) add(value, false);
  }
  if (kind === "css") for (const [, , value] of text.matchAll(new RegExp(`(["'])([^"'\\s]+\\.${ANY}(?:[?#][^"']*)?)\\1`, "g"))) add(value, false);
  if (kind === "js" || kind === "html") {
    for (const [, value] of text.matchAll(/["'`(]\/?((?:assets|_astro)\/[\w.-]+\.(?:js|css|webp|png|svg|jpg|woff2))["'`)]/g)) needs.add(value);
    for (const [, value] of text.matchAll(new RegExp(`["'\`(,\\s](/[\\w./@+-]+\\.${ASSET})(?=["'\`),\\s?#])`, "g"))) add(value);
  }
  const sources = [...new Set([text, unescaped(text)])];
  if (["js", "html", "json", "webmanifest"].includes(kind)) for (const source of sources) {
    for (const { 1: value, index } of source.matchAll(new RegExp(`["'\`(,\\s}]((?:https?://[^\\s"'\`),]+?|[\\w./@+%-]+)\\.${ANY})(?=["'\`),\\s?#])`, "g"))) {
      add(value, false);
      if (kind !== "js" && kind !== "json") continue;
      const own = /\b(?:from|import\s*\(?)\s*["'`]$/.test(source.slice(Math.max(0, index - 30), index + 1)) ||
        /^[^"'`]*["'`]\s*,\s*import\.meta\.url\b/.test(source.slice(index + 1 + value.length, index + 200 + value.length));
      if (!own) loose.add(value);
    }
  }
  if (kind === "js" || kind === "html") {
    for (const [, value] of text.matchAll(/["'`](\.{1,2}\/[\w./@+-]*)(?:\$\{|["'`]\s*(?:\+|\.concat\())/g)) stems.add(value);
  }
  // A script can also open a page, for example location.href = "/about". Only the marketing site has pages in folders.
  if (site === "marketing" && (kind === "js" || kind === "html")) for (const source of sources) {
    for (const [, value] of source.matchAll(/["'`]((?:https?:\/\/[^\s"'`/]+|\.{0,2})\/[\w./@+%-]*)(?:[?#][^"'`]*)?["'`]/g)) {
      if (path.posix.extname(value) && !value.endsWith("/")) continue; // Found above.
      add(value, false);
      if (kind === "js") loose.add(value);
    }
  }
  // Text for AI readers, such as llms.txt. A link here never stops a publish, only the removal of its page.
  if (kind === "txt") for (const value of textLinks(text, hosts)) add(value, false);
  if (key === "sitemap.xml") for (const [, value] of text.matchAll(/<loc>([^<]+)<\/loc>/g)) add(new URL(value).pathname);
  return { needs: [...needs], may: [...may], loose: [...loose], stems: [...stems], bases };
}

/** True when a script can build this address from parts, for example `/samples/${name}-800.webp` with "serum" in the same site. */
function builtByScript(key, scripts, stems) {
  const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const name = path.posix.basename(key);
  const folder = path.posix.basename(path.posix.dirname(key));
  // The fixed start of the file name after the folder: "" in `/samples/${name}.webp`, "oat-" in `/samples/oat-${size}.webp`.
  const starts = folder === "."
    ? new RegExp(`(?:\\}|\\+\\s*["'\`])[\\w.-]*\\${path.posix.extname(key)}["'\`]`).test(scripts) ? [...scripts.matchAll(/["'`]\.{0,2}\/([\w.@+-]*)(?:\$\{|["']\s*\+)/g)] : []
    : [...scripts.matchAll(new RegExp(`(?<![\\w-])${escaped(folder)}/([\\w.@+-]*)(?=\\$\\{|["'\`])`, "g"))];
  // A relative start, already resolved from a page or a script: "/images/" in `./${name}.webp` on a page with that base address.
  if (new RegExp(`(?:\\}|["'\`])[\\w.-]*\\${path.posix.extname(key)}["'\`?#]`).test(scripts)) {
    const place = key.slice(0, -name.length);
    for (const stem of stems) if (stem.startsWith(place) && !stem.slice(place.length).includes("/")) starts.push(["", stem.slice(place.length)]);
  }
  if (starts.some(([, start]) => start && start !== name && name.startsWith(start))) return true;
  if (!starts.some(([, start]) => !start)) return false;
  const words = path.posix.basename(key, path.posix.extname(key)).split(/(?=[-_.])/);
  return [name, ...words.map((_, i) => words.slice(0, i + 1).join(""))].some((part) =>
    [`"${part}"`, `'${part}'`, `\`${part}\``].some((text) => scripts.includes(text)) || new RegExp(`[{,]\\s*${escaped(part)}\\s*:`).test(scripts));
}

/**
 * What is wrong with a set of files as a website: missing main pages, or a file in use that names one that is not there.
 * "read" gives the stored bytes and headers of a file. For files in "gone", a possible use is a fault too. "address" is the public address of the site.
 */
function siteFaults(site, address, keys, read, gone = []) {
  const faults = SITES[site].required.filter((key) => !keys.has(key)).map((key) => `${key} is missing`);
  const texts = new Map();
  const text = (key) => {
    if (!texts.has(key)) {
      try { texts.set(key, textOf(read(key))); } catch (error) {
        texts.set(key, "");
        faults.push(`${key} ${UNREADABLE} (${error.message})`);
      }
    }
    return texts.get(key);
  };
  // The site's own hosts: this stage, and the one in the sitemap. A link to any other host is not a file here.
  const hosts = [new URL(address).host, ...(keys.has("sitemap.xml") ? [...text("sitemap.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, value]) => new URL(value).host) : [])];
  // CloudFront sends www. of the marketing site to the same path on the site.
  if (site === "marketing") hosts.push(...hosts.map((host) => `www.${host}`));
  const removed = new Set(gone);
  const loose = [];
  const stems = [];
  const pages = [];
  // Older versioned files stay in storage. They count only when something in use still names them.
  const inUse = new Set([...keys].filter((key) => !isVersioned(key)));
  const followed = new Set();
  const follow = (key) => {
    followed.add(key);
    if (!["html", "css", "js", "xml", "svg", "json", "webmanifest", "txt"].includes(extension(key))) return;
    // A text file only matters for a removal, so one that cannot be read does not stop a publish.
    if (extension(key) === "txt" && !removed.size) return;
    const found = references(site, key, text(key), hosts);
    for (const target of found.needs) {
      if (keys.has(target)) inUse.add(target);
      else faults.push(`${key} needs ${target}, which is not there`);
    }
    for (const target of found.may) {
      if (keys.has(target)) inUse.add(target);
      else if (removed.has(target) && !found.needs.includes(target)) faults.push(`${key} can need ${target}`);
    }
    for (const value of found.loose) loose.push([key, value]);
    // Which page runs which script is not known, so a script counts from every page in use.
    if (extension(key) === "html") pages.push(...found.bases);
    for (const value of found.stems) stems.push([found.bases, value]);
  };
  const followAll = () => { for (const key of inUse) if (!followed.has(key)) follow(key); };
  followAll();
  if (!removed.size) return faults;
  const places = [...new Set(pages)];
  for (const [key, value] of loose) {
    const targets = places.map((page) => linkedFile(site, value, page, hosts));
    const lost = targets.find((file) => removed.has(file));
    if (lost) faults.push(`${key} can need ${lost}`);
    // A file that is found here can name more files, so "loose" can still grow.
    for (const file of targets) if (keys.has(file)) inUse.add(file);
    followAll();
  }
  const scripts = [...inUse].filter((key) => ["html", "js"].includes(extension(key))).map(text).join("\n");
  const starts = [...new Set(stems.flatMap(([own, value]) => [...own, ...places].map((base) => new URL(value, base)).filter(({ origin, host }) => origin === HERE || hosts.includes(host)).map(({ pathname }) => pathname.slice(1))))];
  for (const key of removed) if (builtByScript(key, scripts, starts)) faults.push(`a script can build the address of ${key}`);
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
  const faults = siteFaults(site, outputs[SITES[site].outputs.url], new Set(files.keys()), (key) => files.get(key));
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

/**
 * What the lock file keeps about a site between runs. Publishing and removal are two separate facts:
 *   published  the result of the last publish or rollback ("published", "incomplete" or null)
 *   retiring   files whose removal started and is not proved yet. Only an explicit "retire" adds a file, and only
 *              its passed public check takes a file out. scripts/retired-pages.json alone never adds one
 *   removal    the release id of the last "retire" run that worked on them. Its journal has the whole approved list
 *   whole      false: an earlier removal whose record is missing or damaged. Nobody may guess its files. The names that
 *              are left in "retiring" are then only a warning. They never allow a deletion: the reviewed list does.
 *              This alone decides. In the file, "noList" or "damage" being there says it, whatever their values are
 *   noList     the release id of that removal, for the message
 *   damage     what is wrong with that record, for the message
 *   unread     entries of a damaged list that are not file names. They stay in the lock file until the removal is closed
 *   goBack     while something is unfinished: the saved copy of the last complete site
 *   before     this site is complete, but the release that published it did not finish on the other site: the saved
 *              copy from before that release
 * In the file, "result" is the state of the whole site, and "was" keeps "published" while a removal is unfinished.
 */
const isId = (id) => typeof id === "string" && RELEASE_ID.test(id);
const releaseIdOr = (id, other) => (isId(id) ? id : other);
const isCommit = (id) => id === null || (typeof id === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id));
const RESULTS = ["published", "incomplete", null];
const OPEN_FIELDS = ["release", "commit", "result", "unfinished", "was", "retiring", "removal", "goBack", "before"];
const canRetire = (site, key) => typeof key === "string" && SAFE_KEY.test(key) && !SITES[site].required.includes(key);
/** What a damaged record says about itself. Only words for a person: an empty or unreadable text changes nothing else. */
const toldDamage = (text) => (typeof text === "string" && text.replace(/[\s\p{C}]+/gu, " ").trim().slice(0, 300)) || "its list of files is missing or damaged";
/**
 * Why the record of an open removal may not name files to delete. An empty list: it is whole, or no removal is open.
 * Whole means: every field exactly as recordTo writes it. "removal" can be missing: older versions of this tool did not write it.
 * The table in docs/static-releases.md says the same.
 */
function recordFaults(site, last) {
  if (last === undefined || last === null) return [];
  if (typeof last !== "object" || Array.isArray(last)) return ["it is not a record"];
  const has = (name) => Object.hasOwn(last, name);
  // Once damaged, always damaged, until a person has solved it.
  if (has("noList") || has("damage")) return [toldDamage(last.damage)];
  if (!["unfinished", "was", "retiring", "removal"].some(has)) return [];
  const { release, commit, retiring: files } = last;
  const unknown = Object.keys(last).filter((name) => !OPEN_FIELDS.includes(name));
  return [
    [last.unfinished === "retire", '"unfinished" is not "retire"'],
    [last.result === "incomplete", '"result" is not "incomplete"'],
    [has("was"), '"was" is missing'],
    [!has("was") || RESULTS.includes(last.was), '"was" is not a known result'],
    [Array.isArray(files) && files.length > 0, '"retiring" is not a list of files'],
    [!Array.isArray(files) || files.every((key) => canRetire(site, key)), '"retiring" has an entry that is not a file name'],
    [!Array.isArray(files) || new Set(files).size === files.length, '"retiring" names a file twice'],
    [has("release") ? isId(release) : !has("commit"), '"release" is missing or not a release id'],
    [!has("release") || isCommit(commit), '"commit" is missing or not a commit id'],
    // A result comes from a release, and a site with no result yet has none.
    [last.was !== "published" || has("release"), '"was" is "published" with no release'],
    [last.was !== null || !has("release"), '"was" is empty, but there is a release'],
    ...["removal", "goBack", "before"].map((name) => [!has(name) || isId(last[name]), `"${name}" is not a release id`]),
    [!unknown.length, "it has a field that this tool does not know"],
  ].filter(([good]) => !good).map(([, reason]) => reason);
}
/** The same for the lock around it. A holder that disappeared must agree with the record that it wrote. */
function holderFault(state) {
  const last = state.last;
  const known = ["deploy", "rollback", "retire"].includes(state.action);
  // With no open removal in it, the lock names no file. Then only an action that cannot be read could hide one.
  if (last?.unfinished === undefined) return known || state.action === undefined ? null : "the lock around it is damaged";
  if (!known || !isId(state.release) || ![undefined, true, false].includes(state.changed)) return "the lock around it is damaged";
  if (state.changed !== true) return null;
  if (state.action === "retire") return last.removal === undefined || last.removal === state.release ? null : '"removal" is not the run that held the lock';
  return last.was === "incomplete" ? null : '"was" does not agree with the publish that held the lock';
}
function recordFrom(site, last, holder = null) {
  const faults = [...recordFaults(site, last), ...(holder === null ? [] : [holder])];
  const whole = faults.length === 0;
  // What is left of a record that is not one stays visible too.
  const given = last === undefined || last === null ? [] : typeof last !== "object" ? [{ record: last }] : Array.isArray(last) ? last : last.retiring === undefined ? [] : [last.retiring].flat();
  const result = last?.unfinished === undefined && last?.was === undefined ? last?.result : last.was;
  // A result that is not known, or that has no release, is not a good one.
  const known = !whole ? isId(last?.release) && isCommit(last.commit) : typeof last?.release === "string" && ["string", "undefined"].includes(typeof (last.commit ?? undefined));
  const none = last === undefined || last === null || (result === null && last.release === undefined);
  return {
    ...(known ? { release: last.release, commit: last.commit } : {}),
    published: none ? null : known && result === "published" ? result : "incomplete",
    retiring: [...new Set(given.filter((key) => canRetire(site, key)))],
    unread: given.filter((entry) => !canRetire(site, entry)),
    removal: releaseIdOr(last?.removal, null),
    whole,
    noList: whole ? null : [last?.noList, last?.removal, last?.release].find(isId) ?? "unknown",
    damage: whole ? null : faults.join(", "),
    goBack: releaseIdOr(last?.goBack, null),
    before: releaseIdOr(last?.before, null),
  };
}
function recordTo({ release, commit, published, retiring, unread, removal, whole, noList, damage, goBack, before }) {
  const back = { ...(goBack ? { goBack } : {}), ...(before ? { before } : {}) };
  if (retiring.length || !whole) return { release, commit, result: "incomplete", unfinished: "retire", was: published, retiring: [...retiring, ...unread], ...(removal ? { removal } : {}), ...(whole ? {} : { noList, damage }), ...back };
  if (!published && !release) return null;
  return { release, commit, result: published, ...(published === "incomplete" ? back : before ? { before } : {}) };
}
const union = (...lists) => [...new Set(lists.flat())].sort();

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

  if (command === "retire" && !(fromMarkdown && decodeHTML)) throw new Error("The Markdown and HTML readers are not installed, so links in text files cannot be checked. Nothing was changed. Run npm ci, then run the command again.");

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
  let sites = command !== "rollback" || options.site === "all" ? Object.keys(SITES) : [options.site];
  /** Refuses a copy that is not one complete website. A rollback uses it, and so does every message that names a copy. */
  function checkCopy(copy, site) {
    const before = copy.sites[site]?.before;
    if (!before) throw new Error(`This saved release has no ${site} files.`);
    if (recordFrom(site, copy.sites[site].release).published === "incomplete") throw new Error(`This copy of ${site} was taken after a release that did not finish. Use the saved release before it.`);
    const faults = siteFaults(site, outputs[SITES[site].outputs.url], new Set(Object.keys(before)), (key) => ({ bytes: readFileSync(fileOf(path.join(store, copy.releaseId), before[key].sha256)), headers: before[key].headers }));
    const missing = faults.filter((entry) => !entry.includes(UNREADABLE));
    if (missing.length) throw new Error(`The saved ${site} files are not a complete website: ${missing.slice(0, 10).join("; ")}`);
    return faults;
  }
  // Going back deletes nothing and restores exact bytes, so an unknown compression is only a warning here.
  if (saved) for (const site of sites) for (const fault of checkCopy(saved, site)) log(`${site}: WARNING: ${fault}`);

  const releaseId = `${new Date(now()).toISOString().replace(/[-:]|\.\d+/g, "")}-${randomBytes(4).toString("hex")}`;
  const started = now();
  const locks = {};
  /** Files that a person took out of a damaged removal with --keep. */
  const keep = (site) => (options.keep ?? "").split(",").filter((entry) => entry.startsWith(`${site}/`)).map((entry) => entry.slice(site.length + 1));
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
      let state = null;
      try { state = JSON.parse(readFileSync(file, "utf8")); } catch { /* The next line refuses it. */ }
      if (state?.state !== "free" && !(state?.state === "held" && Number.isFinite(state.expiresAt))) {
        throw new Error(`${site}: the release lock (${LOCK_KEY}) is damaged, so an unfinished release or removal cannot be ruled out. Nothing was changed. See "A damaged lock" in docs/static-releases.md.`);
      }
      return { etag: answer.ETag, state };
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
  function recordOf(site, state) {
    const lost = state?.state === "free" && state.last === undefined ? "the lock has no record" : null;
    const record = recordFrom(site, state?.last, state?.state === "held" ? holderFault(state) : lost);
    // "changed" is false until the holder writes down what it is going to change. Until then the site is as it was.
    if (state?.state !== "held" || state.changed === false) return record;
    // A holder that disappeared later left the site in an unknown state.
    if (state.action !== "retire") return { ...record, published: "incomplete" };
    // A removal wrote down its exact files before its first deletion. Today's list can hold other files, so it never fills a gap.
    if (state.changed === true && record.whole && record.retiring.length) return record;
    // An older damage keeps its own id. If not, this holder is the removal, and the last publish is not.
    const known = !record.whole && (isId(state.last?.noList) || record.removal);
    return { ...record, whole: false, noList: known ? record.noList : releaseIdOr(state.release, record.noList ?? "unknown"), damage: record.damage ?? "the removal stopped before its list was on record" };
  }
  /** Writes our own lock. A repeated request after a lost answer finds it already there. */
  async function hold(site, state, etag) {
    const mine = { state: "held", action: command, release: releaseId, expiresAt: started + LEASE, ...state };
    try {
      return await writeLock(site, mine, etag);
    } catch (error) {
      if (!lostRace(error)) throw error;
      const winner = await readLock(site);
      if (winner?.state.release !== releaseId || winner.state.changed !== mine.changed) throw new Error(`Another release is running on ${site}. Nothing was changed.`);
      return winner.etag;
    }
  }
  async function lock(site) {
    const current = await readLock(site);
    const busy = current?.state.state === "held" && current.state.expiresAt > now();
    const previous = recordOf(site, current?.state);
    if (!apply) {
      if (busy) log(`${site}: another release is running now.`);
      return previous;
    }
    if (busy) throw new Error(`Another release is running on ${site}. Nothing was changed.`);
    mayChange();
    const etag = await hold(site, { changed: false, last: recordTo(previous) }, current?.etag);
    // The way back: this run's own copy, unless that copy will hold a site that an earlier run left half finished.
    // A site that finished inside an unfinished release goes back together with the other site.
    const halfway = previous.published === "incomplete" || (command === "retire" && previous.retiring.length && previous.goBack);
    locks[site] = { etag, previous, goBack: halfway ? previous.goBack : (command !== "retire" && previous.before) || releaseId };
    return previous;
  }
  const thisRelease = (site) => ({ release: releaseId, commit: saved ? (saved.sites[site].release?.commit ?? null) : commit });
  /** Before the first change of a site: write down what stays unfinished if this process disappears now. */
  function mark(site, check = []) {
    const own = locks[site];
    own.marked ??= (async () => {
      const { previous, goBack } = own;
      own.pending = command === "retire"
        ? { ...previous, retiring: union(previous.retiring, check), removal: releaseId, goBack }
        : { ...previous, ...thisRelease(site), published: "incomplete", goBack, before: null };
      own.etag = await hold(site, { changed: true, last: recordTo(own.pending) }, own.etag);
      changed.add(site);
    })();
    return own.marked;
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
    const rows = (await aws("s3api", "list-objects-v2", "--bucket", buckets[site], "--query", "Contents[].[Key,Size,ETag,LastModified]")) ?? [];
    return rows.filter(([key]) => key !== LOCK_KEY).sort(([a], [b]) => (a < b ? -1 : 1));
  };
  /**
   * True when a live file is still the one that was copied. The ETag knows only the content, so the date and every header
   * that a rollback restores are compared too: S3 gives a file a new date when only its headers change.
   */
  const sameFile = (answer, { etag, modified, headers }) =>
    answer.ETag === etag && Date.parse(answer.LastModified) === Date.parse(modified) && sameHeaders(headersFrom(answer), headers);
  const headOf = (site, key) => aws("s3api", "head-object", "--bucket", buckets[site], "--key", key);
  /**
   * The last look before a file is replaced or deleted. S3 can make a write depend on the ETag, but not on the headers, so a
   * change of only the headers between this look and the write is not seen.
   */
  async function sameAsCopy(site, key, live) {
    if (!sameFile(await headOf(site, key), live)) throw new Error(`${site}: ${key} or its headers are not as in the copy. Something else changed it, so it was left as it is. Run the command again.`);
  }
  async function snapshot(site, folder) {
    const rows = await list(site);
    const before = {};
    await eachOf(rows, async ([key, size, etag, modified]) => {
      if (!SAFE_KEY.test(key)) throw new Error(`${site}: a live file has a name this tool cannot save: ${JSON.stringify(key)}`);
      const temporary = path.join(folder, "files", `.part-${hash("sha256", `${site}/${key}`)}`);
      const answer = await aws("s3api", "get-object", "--bucket", buckets[site], "--key", key, "--if-match", etag, temporary);
      if (answer.Expires || answer.ExpiresString) throw new Error(`${site}: ${key} has an Expires header, which this tool cannot restore`);
      const bytes = readFileSync(temporary);
      if (bytes.length !== size || (!etag.includes("-") && etagOf(bytes) !== etag)) throw new Error(`${site}: the copy of ${key} is not the same as the live file`);
      const digest = sha256(bytes);
      renameSync(temporary, fileOf(folder, digest));
      before[key] = { sha256: digest, size, etag, modified, headers: headersFrom(answer) };
    });
    return { site, rows, before: Object.fromEntries(Object.entries(before).sort(([a], [b]) => (a < b ? -1 : 1))) };
  }
  /**
   * Looks at every website again after the last copy of all of them, because the first site can change while the second is
   * copied. The headers of a file can change while its content, size and ETag stay the same. The lists come last, together.
   */
  async function confirmCopies(copies) {
    await eachOf(copies.flatMap(({ site, before }) => Object.entries(before).map(([key, file]) => ({ site, key, file }))), async ({ site, key, file }) => {
      if (!sameFile(await headOf(site, key), file)) throw new Error(`${site}: ${key} or its headers changed during the copy. Nothing was published or deleted. Run the command again.`);
    });
    await eachOf(copies, async ({ site, rows }) => {
      if (JSON.stringify(await list(site)) !== JSON.stringify(rows)) throw new Error(`${site}: the live files changed during the copy. Nothing was published or deleted. Run the command again.`);
    });
  }

  // --- Uploads. ---
  async function put(site, key, file, live) {
    mayChange();
    if (live) await sameAsCopy(site, key, live);
    await mark(site);
    const source = path.join(work, `put-${hash("sha256", `${site}/${key}`)}`);
    writeFileSync(source, file.bytes);
    journal({ event: "put", site, key, sha256: file.sha256 });
    try {
      await aws("s3api", "put-object", "--bucket", buckets[site], "--key", key, "--body", source, "--checksum-sha256", hash("sha256", file.bytes, "base64"), ...headerArgs(file.headers), ...(live ? ["--if-match", live.etag] : ["--if-none-match", "*"]));
    } catch (error) {
      // A repeated request after a lost answer finds our own file. The check that follows reads it back.
      if (!lostRace(error)) throw error;
    }
    const answer = await headOf(site, key);
    if (answer.ETag !== etagOf(file.bytes) || answer.ContentLength !== file.bytes.length || !sameHeaders(headersFrom(answer), file.headers)) {
      throw new Error(`${site}: ${key} in storage is not the file that was sent. Something else changed it.`);
    }
  }

  // --- The public address. ---
  const address = (site, name) => `${outputs[SITES[site].outputs.url].replace(/\/+$/, "")}${name}`;
  /**
   * Tests every public path of a file. One good answer proves nothing about another path.
   * A marketing file with no dot in its name has no path at all: CloudFront always reads another file for it.
   */
  async function everyPath(site, key, test) {
    const names = publicPaths(site, key);
    for (const name of names) {
      const fault = await test(address(site, name));
      if (fault) return names.length > 1 ? `${fault} (at ${name})` : fault;
    }
    return null;
  }
  async function publicFault(url, file) {
    try {
      const answer = await get(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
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
  /** Contents that a listed file had, from all saved releases of this stage. It only makes the message about a fault exact. */
  function oldContents(site, key) {
    const found = new Set();
    for (const name of existsSync(store) ? readdirSync(store).filter((entry) => RELEASE_ID.test(entry)) : []) {
      try {
        const folder = path.join(store, name);
        const { before, wanted } = JSON.parse(readFileSync(path.join(folder, "manifest.json"), "utf8")).sites[site];
        if (wanted?.[key]) found.add(wanted[key].sha256);
        if (before[key]) found.add(sha256(decoded({ bytes: readFileSync(fileOf(folder, before[key].sha256)), headers: before[key].headers })));
      } catch { /* A damaged or unfinished copy tells nothing here. */ }
    }
    return found;
  }
  /** Only the site's own answer for an unknown address proves that a file is gone. Every other answer is a fault. */
  async function goneFault(url, old, fallback) {
    try {
      const answer = await get(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
      const digest = sha256(Buffer.from(await answer.arrayBuffer()));
      if (old.has(digest)) return "is still served";
      if (answer.status !== fallback.status) return `answered ${answer.status}, not ${fallback.status}`;
      if (digest !== fallback.sha256 || answer.headers.get("content-type") !== fallback.headers.ContentType) return "answered with content that is not the site's page for an unknown address";
      return null;
    } catch (error) {
      return `could not be read (${error.name})`;
    }
  }
  async function verifyPublic(site, checks, passed = () => {}) {
    const until = now() + 10 * MINUTE;
    let left = checks;
    for (;;) {
      const faults = [];
      await eachOf(left, async (check) => {
        const fault = await check.test();
        if (fault) faults.push({ ...check, fault });
        else passed(check.key);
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

  // --- What to do next. Every command that is printed here has passed the checks of a rollback. ---
  const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  const tool = `${stage === "prod" ? "PAPA_ALLOW_PROD=yes " : ""}node scripts/static-release.mjs`;
  const forward = stage === "dev" ? "To go back on a11-dev, revert the change on main." : "Run the same command again, or publish the last approved commit.";
  function sayUnfinished(site, { retiring, whole }) {
    // Without a complete list, checkNoList has already said what is known and what to do.
    if (retiring.length && whole) log(`${site}: WARNING: a removal is not finished. These files can still be public: ${retiring.join(", ")}. To finish it, run: ${tool} retire ${stack} --apply`);
  }
  /**
   * An earlier removal without a complete list of its files. Only a person can say which files it had. Names that are
   * left in a damaged list are a warning: "retire" stops until each one is on the reviewed list or in --keep.
   */
  function checkNoList(site, { whole, noList, damage, retiring, unread }) {
    const kept = keep(site);
    const needless = kept.filter((key) => whole || !retiring.includes(key) || retired[site].includes(key));
    if (needless.length) throw new Error(`${site}: ${needless.join(", ")} does not need a decision with --keep: it is on the reviewed list, or no damaged removal names it. Nothing was changed.`);
    if (whole) return;
    const parts = [
      ...(retiring.length ? [`still names ${retiring.join(", ")}`] : []),
      ...(unread.length ? [`has ${unread.length} ${unread.length === 1 ? "entry" : "entries"} that cannot be read: ${unread.map((entry) => JSON.stringify(entry)).join(", ")}`] : []),
    ];
    const found = `${site}: an earlier removal (${noList}) did not finish, and the release lock does not say which files it had. Its record cannot be used: ${damage}.${parts.length ? ` It ${parts.join(" and ")}. That does not allow a deletion.` : ""}`;
    const how = `To finish it: read the "approved" and "remove" lines in journal.jsonl of that saved release and of any "retire" run after it, list exactly those files in scripts/retired-pages.json, then run: ${tool} retire ${stack}`;
    if (command === "retire") {
      const open = retiring.filter((key) => !retired[site].includes(key) && !kept.includes(key));
      if (open.length) {
        throw new Error(`${found} Nothing was changed. ${open.join(", ")} ${open.length === 1 ? "is" : "are"} not in scripts/retired-pages.json, so the two lists disagree. ${how}. If the journal shows that a file was never part of that removal, leave it off the list and add this to the command: --keep ${[...kept, ...open].map((key) => `${site}/${key}`).join(",")}`);
      }
      if (retired[site].length) {
        if (kept.length) log(`${site}: this run keeps ${kept.join(", ")}, as you said with --keep.`);
        return log(`${found} This run removes only files in scripts/retired-pages.json (${retired[site].join(", ")}) and then closes that removal. Check first that the list has all of its files.`);
      }
    }
    if (command === "rollback" && options.retired) return log(`${found} WARNING: this rollback cannot know if it brings one of them back. ${how}`);
    throw new Error(`${found} Nothing was changed. ${how}${command === "rollback" ? ". In an emergency, add --retired skip or --retired restore. Files that are not on the list can come back" : ""}`);
  }
  const versionIn = (copy, site) => `${site} then has ${copy.sites[site].release?.commit ? `commit ${copy.sites[site].release.commit.slice(0, 7)}` : "a version with no recorded commit"}, as it was live at ${copy.createdAt}`;
  /** A site needs a way back if this run changed it, or if it belongs to a release that did not finish. */
  const needsWayBack = (site) => changed.has(site) || locks[site].previous.published === "incomplete" || (command !== "retire" && Boolean(locks[site].previous.before));
  function sayGoBack(jobs) {
    const commands = new Map();
    const wanted = sites.filter((site) => locks[site] && needsWayBack(site));
    for (const site of wanted) {
      const { goBack: id, previous } = locks[site];
      if (!id) { log(`${site}: no saved copy of a complete site is known, so there is nothing to go back to. ${forward}`); continue; }
      if (saved?.releaseId === id) { log(`${site}: ${id} is the last complete copy. The release before this rollback did not finish, so there is no way back to it.`); continue; }
      if (env.GITHUB_ACTIONS === "true") { log(`${site}: the saved copy ${id} is not kept after this job. ${forward}`); continue; }
      let copy;
      try {
        copy = loadRelease(path.join(store, id), { stack, buckets });
        checkCopy(copy, site);
        // The public check at the end of a rollback must be able to read each file.
        for (const [key, { sha256: digest, headers }] of Object.entries(copy.sites[site].before)) {
          try { decoded({ bytes: readFileSync(fileOf(path.join(store, id), digest)), headers }); } catch { throw new Error(`The public check cannot read ${key} (${headers.ContentEncoding}), so a rollback would restore the files but not finish`); }
        }
      } catch (error) {
        log(`${site}: the last complete copy is ${id}, but it cannot be used from this PAPA_RELEASE_DIR. ${error.message}. If another folder holds it, set PAPA_RELEASE_DIR to that folder and preview a rollback to it. If not: ${forward}`);
        continue;
      }
      const inCopy = (key) => Object.hasOwn(copy.sites[site].before, key);
      const check = jobs?.find((job) => job.site === site)?.check ?? [];
      if (command === "retire" && !check.some(inCopy)) continue;
      const unlisted = check.filter((key) => inCopy(key) && !retired[site].includes(key));
      if (unlisted.length) { log(`${site}: the saved copy ${id} holds ${unlisted.join(", ")}. A rollback would bring that back, because scripts/retired-pages.json does not list it. List it there before you go back.`); continue; }
      const skip = union(retired[site], previous.retiring).some(inCopy);
      commands.set(id, [...(commands.get(id) ?? []), { site, skip, version: versionIn(copy, site) }]);
    }
    const line = (id, parts) => `PAPA_RELEASE_DIR=${quoted(folderSetting)} ${tool} rollback ${stack} --release ${id} --site ${parts.length > 1 ? "all" : parts[0].site}${parts.some(({ skip }) => skip) ? " --retired skip" : ""}`;
    for (const [id, parts] of commands) {
      log(`To go back (${parts.map(({ site }) => site).join(" and ")}), preview this: ${line(id, parts)}`);
      for (const { version } of parts) log(`  ${version}.`);
      if (parts.length > 1) for (const part of parts) log(`  Only ${part.site}, the other website stays as it is now: ${line(id, [part])}`);
      log(`Then add --apply${stage === "prod" ? ", after the owner's yes" : ""}.${parts.some(({ skip }) => skip) ? " It keeps retired files away. Only the owner can choose --retired restore instead." : ""}`);
    }
    const covered = [...commands.values()].flat().length;
    if (commands.size > 1) log("Each command restores one website. To restore both, run both.");
    if (covered && covered < wanted.length) log("WARNING: this does not restore both websites. The message above says why.");
  }

  const outcome = {};
  const gone = {};
  /** What is still unproved: only the public check of a "retire" takes a file out. */
  const left = (site) => (locks[site].pending ?? locks[site].previous).retiring.filter((key) => command !== "retire" || !gone[site]?.has(key));
  let jobs;
  try {
    // An unfinished removal counts even when its files are not on the list any more.
    if (command === "retire") {
      const busy = [];
      for (const site of sites) {
        const { retiring, whole } = recordOf(site, (await readLock(site))?.state);
        if (retired[site].length || retiring.length || !whole || keep(site).length) busy.push(site);
      }
      sites = busy;
      if (!sites.length) { log("Nothing is listed in scripts/retired-pages.json, and no removal is unfinished."); return { applied: false }; }
    }
    const previous = {};
    for (const site of sites) previous[site] = await lock(site);
    for (const site of sites) checkNoList(site, previous[site]);

    const folder = apply ? path.join(store, releaseId) : path.join(work, releaseId);
    mkdirSync(path.join(folder, "files"), { recursive: true, mode: 0o700 });
    if (apply) journal = (entry) => appendFileSync(path.join(folder, "journal.jsonl"), `${JSON.stringify({ at: new Date(now()).toISOString(), ...entry })}\n`, { mode: 0o600 });
    const manifest = {
      format: FORMAT, releaseId, createdAt: new Date(started).toISOString(), stack, stage, action: command,
      commit: saved ? null : commit, restores: saved ? saved.releaseId : null, sites: {},
    };
    const copies = [];
    for (const site of sites) copies.push(await snapshot(site, folder));
    await confirmCopies(copies);
    for (const { site, before } of copies) {
      const wanted = builds[site] ? Object.fromEntries([...builds[site]].map(([key, { sha256: digest, size, headers }]) => [key, { sha256: digest, size, headers }])) : undefined;
      manifest.sites[site] = { bucket: buckets[site], release: recordTo(previous[site]), count: Object.keys(before).length, before, wanted };
    }
    const text = JSON.stringify(manifest, null, 2);
    writeFileSync(path.join(folder, "manifest.json"), text, { mode: 0o600 });
    writeFileSync(path.join(folder, "manifest.sha256"), `${sha256(text)}\n`, { mode: 0o600 });
    given.afterBackup?.(folder);
    // The same reader that a rollback uses. A copy that it refuses stops the release here.
    const backup = loadRelease(folder, { stack, buckets });
    for (const site of sites) log(`${site}: ${backup.sites[site].count} live files copied and checked.`);

    if (saved) for (const site of sites) log(`After this rollback, ${versionIn(saved, site)}.`);
    jobs = sites.map((site) => {
      const live = new Map(Object.entries(backup.sites[site].before));
      const wanted = builds[site] ?? new Map();
      const { retiring, whole } = previous[site];
      // A rollback keeps every named file away. A deletion needs the reviewed list or a complete record.
      const listed = new Set(command === "retire" && !whole ? retired[site] : union(retired[site], retiring));
      if (command !== "retire") sayUnfinished(site, previous[site]);
      const undone = retiring.filter((key) => builds[site]?.has(key));
      if (undone.length) throw new Error(`${site}: the build has files whose removal is not finished: ${undone.join(", ")}. Nothing was changed. Finish the removal with "retire" first, or take them out of the build. A rollback is still possible.`);
      if (saved) {
        const back = Object.keys(saved.sites[site].before).filter((key) => listed.has(key));
        if (back.length && !options.retired) throw new Error(`${site}: this would bring back retired files: ${back.join(", ")}. Add --retired skip or --retired restore.`);
        for (const [key, file] of Object.entries(saved.sites[site].before)) {
          if (options.retired === "skip" && listed.has(key)) continue;
          wanted.set(key, { ...file, bytes: readFileSync(fileOf(path.join(store, options.release), file.sha256)) });
        }
        // The owner chose this with --retired skip. After a takedown a missing picture is better than its return.
        const missing = options.retired === "skip" ? siteFaults(site, outputs[SITES[site].outputs.url], new Set(wanted.keys()), (key) => wanted.get(key), back) : [];
        if (missing.length) log(`${site}: WARNING: these old files will miss a retired file: ${missing.join("; ")}`);
      }
      if (command === "retire") {
        const lost = keep(site).filter((key) => !live.has(key));
        if (lost.length) throw new Error(`${site}: ${lost.join(", ")} is not in storage, so the old removal probably deleted it. Nothing was changed. Put it in scripts/retired-pages.json in place of --keep: the run then checks that it is gone.`);
        const remove = [...listed].filter((key) => live.has(key));
        const absent = [...listed].filter((key) => !live.has(key));
        const read = (key) => ({ bytes: readFileSync(fileOf(folder, live.get(key).sha256)), headers: live.get(key).headers });
        const url = outputs[SITES[site].outputs.url];
        const known = new Set(siteFaults(site, url, new Set(live.keys()), read));
        const faults = siteFaults(site, url, new Set([...live.keys()].filter((key) => !listed.has(key))), read, [...listed]).filter((fault) => !known.has(fault) || fault.includes(UNREADABLE));
        if (faults.length) throw new Error(`${site}: a file on the list can still be in use: ${faults.slice(0, 10).join("; ")}. Nothing was deleted. Publish the site without these links first.`);
        const { file: name, status } = SITES[site].fallback;
        if (!live.has(name)) throw new Error(`${site}: ${name} is not live, so the removal of a file cannot be proved.`);
        const fallback = { status, headers: live.get(name).headers, sha256: sha256(decoded(read(name))) };
        log(`${site}: ${remove.length ? `to delete: ${remove.join(", ")}` : "nothing to delete"}.`);
        if (absent.length) log(`${site}: already out of storage, to check: ${absent.join(", ")}`);
        return { site, live, wanted, remove, check: [...listed], fallback, assets: [], entryTurns: [] };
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
      return { site, live, wanted, ...steps, remove: [], check: [] };
    });
    if (!apply) {
      log("Preview only. Nothing was changed. Add --apply to do it.");
      return { applied: false };
    }

    for (const { site, assets, wanted, live } of jobs) await eachOf(assets, (key) => put(site, key, wanted.get(key), live.get(key)));
    // No page goes out on either site until every file that a page can need is in storage.
    for (const { site, wanted, live, assets } of jobs) {
      const present = new Map((await list(site)).map(([key, , etag, modified]) => [key, { etag, modified }]));
      for (const [key, file] of wanted) {
        if (isEntry(key)) continue;
        const now = present.get(key);
        const same = assets.includes(key) ? now?.etag === etagOf(file.bytes) : now?.etag === live.get(key).etag && now.modified === live.get(key).modified;
        if (!same) throw new Error(`${site}: ${key} is not in storage as expected. No page was published.`);
      }
    }
    for (const { site, entryTurns, wanted, live } of jobs) {
      for (const keys of entryTurns) await eachOf(keys, (key) => put(site, key, wanted.get(key), live.get(key)));
    }
    // The whole approved removal is on record, on both sites, before the first deletion. It stays open until the public
    // check has passed, even when storage did not change.
    if (command === "retire") for (const { site, check } of jobs) {
      mayChange();
      journal({ event: "approved", site, keys: check });
      await mark(site, check);
    }
    for (const { site, remove, live } of jobs) {
      await eachOf(remove, async (key) => {
        mayChange();
        await sameAsCopy(site, key, live.get(key));
        journal({ event: "remove", site, key });
        await aws("s3api", "delete-object", "--bucket", buckets[site], "--key", key, "--if-match", live.get(key).etag);
      });
      const left = remove.length ? (await list(site)).filter(([key]) => remove.includes(key)) : [];
      if (left.length) throw new Error(`${site}: still in storage after the removal: ${left.map(([key]) => key).join(", ")}`);
    }
    // Always, even with no upload: an earlier run can have stopped between the upload and this step.
    for (const { site } of jobs) await clearCache(site);
    for (const { site, wanted, check, fallback } of jobs) {
      gone[site] = new Set();
      await verifyPublic(site, [
        ...[...wanted].map(([key, file]) => ({ key, test: () => everyPath(site, key, (url) => publicFault(url, file)) })),
        // Every listed file, also one that an earlier run already took out of storage.
        ...check.map((key) => { const old = oldContents(site, key); return { key, test: () => everyPath(site, key, async (url) => (await goneFault(url, old, fallback)) ??
          // Storage can read a plain "+" as a space, so the coded form is asked too.
          (url.includes("+") ? goneFault(url.replaceAll("+", "%2B"), old, fallback) : null)) }; }),
      ], (key) => gone[site].add(key));
      outcome[site] = "published";
      log(command === "retire" ? `${site}: ${check.length} listed ${check.length === 1 ? "file is" : "files are"} gone from the public site.` : `${site}: the public site is correct (${wanted.size} files the same).`);
    }
    journal({ event: "done" });
    log("Done.");
    for (const site of sites) if (command !== "retire") sayUnfinished(site, previous[site]);
    if (!changed.size) log("Every file was already there, so this run changed nothing.");
    sayGoBack(jobs);
    return { applied: true, releaseId };
  } catch (error) {
    // Also when this run changed nothing: an earlier run may have left a release half finished.
    if (changed.size || (sites.length && sites.every((site) => locks[site] && locks[site].previous.whole) && sites.some(needsWayBack))) {
      journal({ event: "failed", reason: error.message });
      log("This release did not finish. Older versioned files are still there. Run the same command again, or go back (docs/static-releases.md).");
      for (const site of changed) sayUnfinished(site, { ...locks[site].previous, retiring: left(site) });
      sayGoBack(jobs);
    }
    throw error;
  } finally {
    const held = Object.keys(locks);
    const finished = held.length > 0 && sites.every((site) => outcome[site]);
    const last = {};
    for (const site of held) {
      const { previous, pending, goBack } = locks[site];
      last[site] = changed.has(site) ? { ...pending, retiring: left(site) } : previous;
      if (outcome[site] && command === "retire") last[site] = { ...last[site], goBack: previous.goBack, retiring: last[site].retiring.filter((key) => !keep(site).includes(key)), unread: [], whole: true, noList: null, damage: null };
      // While the other site is unfinished, this one keeps the way back to the state before their common release.
      else if (outcome[site]) last[site] = { ...last[site], ...thisRelease(site), published: "published", goBack: null, before: !finished && needsWayBack(site) ? goBack : null };
    }
    // The two locks cannot be freed at one moment. If this process disappears between them, the first site still knows its way back.
    if (finished && command !== "retire" && held.length > 1 && needsWayBack(held[0])) {
      const [site] = held;
      try { locks[site].etag = await hold(site, { changed: false, last: recordTo({ ...last[site], before: locks[site].goBack }) }, locks[site].etag); } catch { /* Freeing the lock below reports a fault. */ }
    }
    for (const site of held.reverse()) await unlock(site, recordTo(last[site]));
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
