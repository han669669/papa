#!/usr/bin/env node
/* global Buffer, setTimeout */
// A small stand-in for the AWS CLI, for the release tests. Buckets are folders, with a header file beside each object.
// It also keeps what CloudFront would serve: a copy that changes only when the cache is cleared.
// Used in process by static-release.test.mjs, and as the "aws" command by the shell script tests.
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

const refuse = (code, message = code) => {
  throw Object.assign(new Error(message), { stderr: `An error occurred (${code}) when calling the operation: ${message}` });
};
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const FLAGS = {
  "--content-type": "ContentType", "--cache-control": "CacheControl", "--content-encoding": "ContentEncoding",
  "--content-disposition": "ContentDisposition", "--content-language": "ContentLanguage", "--website-redirect-location": "WebsiteRedirectLocation",
};
const TYPES = { html: "text/html", js: "text/javascript", css: "text/css", txt: "text/plain", xml: "application/xml", webp: "image/webp" };

export const objectFile = (dir, bucket, key) => path.join(dir, "s3", bucket, encodeURIComponent(key));

export function putObject(dir, bucket, key, bytes, headers) {
  const file = objectFile(dir, bucket, key);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  writeFileSync(`${file}.headers`, JSON.stringify({ Metadata: {}, ...headers }));
}

export function readObject(dir, bucket, key) {
  const file = objectFile(dir, bucket, key);
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file);
  // S3 gives an object a new date for every write, also when only its headers change.
  return { bytes, headers: read(`${file}.headers`), modified: statSync(file).mtime.toISOString(), etag: `"${createHash("md5").update(bytes).digest("hex")}"` };
}

export function keysOf(dir, bucket) {
  const folder = path.join(dir, "s3", bucket);
  return existsSync(folder) ? readdirSync(folder).filter((name) => !name.endsWith(".headers")).map(decodeURIComponent).sort() : [];
}

export const calls = (dir) => (existsSync(path.join(dir, "calls.jsonl")) ? readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);

export function clearCache(dir, bucket) {
  const cdn = path.join(dir, "cdn", bucket);
  rmSync(cdn, { recursive: true, force: true });
  if (existsSync(path.join(dir, "s3", bucket))) cpSync(path.join(dir, "s3", bucket), cdn, { recursive: true });
}

/** Runs one command. A fault is thrown with the AWS error code in "stderr", as the CLI prints it. */
export function fakeAws(dir, args) {
  const stack = read(path.join(dir, "stack.json"));
  const [service, action] = args;
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const key = option("--key");
  appendFileSync(path.join(dir, "calls.jsonl"), `${JSON.stringify({ service, action, key, bucket: option("--bucket") })}\n`);
  const command = `${service} ${action}`;
  const rule = stack.faults?.find((fault) => fault.command === command && (!fault.key || fault.key === key));
  if (rule) refuse(rule.code, rule.message);

  if (command === "cloudformation describe-stacks") {
    if (option("--stack-name") !== stack.name) refuse("ValidationError", "no such stack");
    const wanted = option("--query")?.match(/OutputKey=='(\w+)'/)?.[1];
    if (wanted) return `${stack.outputs[wanted] ?? "None"}\n`;
    return JSON.stringify({ Stacks: [{ Outputs: Object.entries(stack.outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] });
  }
  if (command === "cloudfront create-invalidation") {
    // "staleCache" stands for an edge that still holds the old files after the request was accepted.
    if (!stack.staleCache) clearCache(dir, stack.distributions[option("--distribution-id")]);
    return JSON.stringify({ Invalidation: { Id: "I1" } });
  }
  if (command === "cloudfront wait") return "";
  // Only for the test of the old way of publishing. The new tool never calls it.
  if (command === "s3 sync") return sync(dir, args[2], args[3].replace("s3://", ""), args.includes("--delete"));

  const bucket = option("--bucket");
  if (!Object.values(stack.distributions).includes(bucket)) refuse("NoSuchBucket");
  if (command === "s3api list-objects-v2") {
    const rows = keysOf(dir, bucket).map((name) => { const { bytes, etag, modified } = readObject(dir, bucket, name); return { Key: name, Size: bytes.length, ETag: etag, LastModified: modified }; })
      .map((row) => (option("--query")?.match(/\[([\w,]+)\]$/)?.[1].split(",") ?? Object.keys(row)).map((name) => row[name]));
    return JSON.stringify(rows.length ? rows : null);
  }
  const current = readObject(dir, bucket, key);
  const match = option("--if-match");
  if (match && !current) refuse("NoSuchKey");
  if (match && current.etag !== match) refuse("PreconditionFailed");
  if (command === "s3api put-object") {
    if (option("--if-none-match") && current) refuse("PreconditionFailed");
    const bytes = readFileSync(option("--body"));
    const checksum = option("--checksum-sha256");
    if (checksum && createHash("sha256").update(bytes).digest("base64") !== checksum) refuse("BadDigest");
    const headers = Object.fromEntries(Object.entries(FLAGS).filter(([flag]) => option(flag)).map(([flag, name]) => [name, option(flag)]));
    putObject(dir, bucket, key, bytes, { ...headers, Metadata: JSON.parse(option("--metadata") ?? "{}") });
    return JSON.stringify({ ETag: readObject(dir, bucket, key).etag });
  }
  if (!current) refuse(action === "head-object" ? "404" : "NoSuchKey", "Not Found");
  const answer = JSON.stringify({ ContentLength: current.bytes.length, ETag: current.etag, LastModified: current.modified, ...current.headers });
  if (command === "s3api head-object") return answer;
  if (command === "s3api get-object") {
    writeFileSync(args.at(args.findIndex((arg, i) => i > 1 && !arg.startsWith("--") && !args[i - 1].startsWith("--"))), current.bytes);
    return answer;
  }
  if (command === "s3api delete-object") {
    rmSync(objectFile(dir, bucket, key));
    rmSync(`${objectFile(dir, bucket, key)}.headers`);
    return "";
  }
  return refuse("UnknownCommand", command);
}

/** "aws s3 sync": skips a file of the same size that is not newer than the stored one. */
function sync(dir, source, bucket, remove) {
  const local = readdirSync(source, { recursive: true }).map((name) => name.split(path.sep).join("/")).filter((name) => statSync(path.join(source, name)).isFile()).sort();
  for (const key of local) {
    const from = path.join(source, key);
    const to = objectFile(dir, bucket, key);
    if (existsSync(to) && statSync(to).size === statSync(from).size && statSync(from).mtimeMs <= statSync(to).mtimeMs) continue;
    putObject(dir, bucket, key, readFileSync(from), { ContentType: TYPES[path.extname(key).slice(1)] });
    appendFileSync(path.join(dir, "calls.jsonl"), `${JSON.stringify({ service: "s3api", action: "put-object", key, bucket })}\n`);
  }
  if (remove) for (const key of keysOf(dir, bucket)) if (!local.includes(key)) {
    rmSync(objectFile(dir, bucket, key));
    rmSync(`${objectFile(dir, bucket, key)}.headers`);
    appendFileSync(path.join(dir, "calls.jsonl"), `${JSON.stringify({ service: "s3api", action: "delete-object", key, bucket })}\n`);
  }
  return "";
}

/** The real CloudFront function of the marketing site, read from the stack, so a test cannot repeat a wrong idea of the tool. */
const REWRITE = readFileSync(new URL("../../infra/lib/papa-stack.ts", import.meta.url), "utf8").match(/"MarketingIndexRewriteFn"[\s\S]*?fromInline\(`([\s\S]*?)`\)/)[1];
export const rewrite = (uri) => runInNewContext(`${REWRITE}\nhandler(event)`, { event: { request: { uri, headers: {}, querystring: {} } } }).uri;

/** What the public address answers, from the CloudFront copy. */
export function serve(dir, stack, url) {
  const { origin, pathname } = new URL(url);
  const site = origin === stack.outputs.WebPublicUrl ? "web" : "marketing";
  const bucket = stack.outputs[site === "web" ? "WebBucketName" : "MarketingBucketName"];
  // The app has no function, only "index.html" as its root object. S3 undoes the percent codes.
  const key = decodeURIComponent(site === "marketing" ? rewrite(pathname) : pathname === "/" ? "/index.html" : pathname).slice(1);
  const cdn = (name) => {
    const file = path.join(dir, "cdn", bucket, encodeURIComponent(name));
    return existsSync(file) ? { bytes: readFileSync(file), headers: read(`${file}.headers`) } : null;
  };
  const found = cdn(key);
  const shown = found ?? cdn(site === "web" ? "index.html" : "404.html");
  return {
    status: found || site === "web" ? 200 : 404,
    bytes: shown?.bytes ?? Buffer.alloc(0),
    headers: {
      "content-type": shown?.headers.ContentType ?? "text/plain",
      ...(shown?.headers.CacheControl ? { "cache-control": shown.headers.CacheControl } : {}),
      "strict-transport-security": "max-age=31536000",
      "x-content-type-options": "nosniff",
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(fakeAws(process.env.FAKE_AWS_DIR, process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error.stderr ?? error.stack}\n`);
    setTimeout(() => process.exit(254), 0);
  }
}
