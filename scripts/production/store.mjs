/* global Buffer */
// Calls to AWS, and the private bucket with the release records. An object there is written once and never changed.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isCopy, isRun, sha256 } from "./guards.mjs";

/** The log of the workflow is public. Names and numbers of the AWS account do not belong in it. */
export const redact = (text) => String(text)
  .replace(/\b\d{12}\b/g, "<account>")
  .replace(/\b[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]{9}\b/g, "<user pool>")
  .replace(/\bpapa(?:prod|dev|githubdeploy)stack-[a-z0-9-]+/g, "<bucket>")
  .replace(/\b[a-z0-9-]+\.(?:cloudfront\.net|execute-api\.[a-z0-9-]+\.amazonaws\.com)\b/g, "<address>")
  .replace(/\b[a-z0-9.-]+\.rds\.amazonaws\.com\b/g, "<database>")
  .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<mail address>");

/** Only what a program needs. A build or a package script never sees the AWS session or the GitHub identity. */
export const withoutAccess = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:AWS_|ACTIONS_ID_TOKEN_|ACTIONS_RUNTIME_|GH_TOKEN$|GITHUB_TOKEN$|PAPA_PROD_)/.test(name)));

export function awsCaller(env, region) {
  return (...args) => {
    try {
      const text = execFileSync("aws", [...args, "--region", region, "--output", "json"], { env: { ...env, AWS_PAGER: "" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: args.includes("wait") ? 0 : 5 * 60_000 });
      return text.trim() ? JSON.parse(text) : null;
    } catch (error) {
      const text = String(error.stderr || error.message);
      throw Object.assign(new Error(redact(`aws ${args[0]} ${args[1]} failed: ${text.trim().slice(0, 600)}`)), { aws: text });
    }
  };
}

const pad = (run) => run.padStart(19, "0");
const missing = (error) => /NoSuchKey|Not Found|\b404\b/.test(error.aws ?? "");

export function recordStore(aws, bucket) {
  if (!/^[a-z0-9][a-z0-9.-]{2,62}$/.test(bucket ?? "")) throw new Error("The release storage is not set.");
  const inFolder = (work) => {
    const folder = mkdtempSync(path.join(tmpdir(), "papa-record-"));
    try { return work(folder); } finally { rmSync(folder, { recursive: true, force: true }); }
  };
  const store = {
    /** Writes once and reads back. A second write with the same content is fine, one with other content is not. */
    putFile(key, file) {
      const digest = sha256(readFileSync(file));
      try {
        aws("s3api", "put-object", "--bucket", bucket, "--key", key, "--body", file, "--if-none-match", "*", "--checksum-sha256", Buffer.from(digest, "hex").toString("base64"));
      } catch (error) {
        if (!/PreconditionFailed|ConditionalRequestConflict|\b412\b|\b409\b/.test(error.aws ?? "")) throw error;
      }
      inFolder((folder) => {
        const back = path.join(folder, "back");
        store.getFile(key, back);
        if (sha256(readFileSync(back)) !== digest) throw new Error(`The record ${key} already exists with other content.`);
      });
      return digest;
    },
    getFile(key, file) { aws("s3api", "get-object", "--bucket", bucket, "--key", key, file); return file; },
    putText(key, text) {
      return inFolder((folder) => { const file = path.join(folder, "text"); writeFileSync(file, text); return store.putFile(key, file); });
    },
    getText(key) {
      return inFolder((folder) => {
        try { return readFileSync(store.getFile(key, path.join(folder, "text")), "utf8"); } catch (error) { if (missing(error)) return null; throw error; }
      });
    },
    keys(prefix) { return aws("s3api", "list-objects-v2", "--bucket", bucket, "--prefix", prefix, "--query", "Contents[].Key") ?? []; },

    put(run, name, value) { return store.putText(`releases/${pad(run)}/${name}.json`, JSON.stringify(value, null, 2)); },
    get(run, name) { const text = store.getText(`releases/${pad(run)}/${name}.json`); return text === null ? null : JSON.parse(text); },
    /** Every production run that was approved, newest first. */
    runs() {
      const rows = store.keys("releases/").map((key) => /^releases\/(\d{19})\/([a-z-]+)\.json$/.exec(key)).filter(Boolean);
      return [...new Set(rows.map(([, run]) => run))].sort().reverse().map((run) => ({ run: run.replace(/^0+/, ""), names: rows.filter(([, other]) => other === run).map(([, , name]) => name) })).filter(({ run }) => isRun(run));
    },

    /**
     * Only one production run at a time may change something. The sign is an object that S3 writes once, so two runs can never both have it.
     * "alive" says if the run that has the sign still works on GitHub. A run that waits for its approval has no sign and stops nobody.
     */
    async take(run, alive) {
      const signs = store.keys("releases/lease-").map((key) => /^releases\/lease-(\d{6})(\.done)?\.json$/.exec(key)).filter(Boolean);
      const newest = signs.map(([, number]) => Number(number)).reduce((a, b) => Math.max(a, b), 0);
      const name = (number) => `releases/lease-${String(number).padStart(6, "0")}`;
      let after = null;
      if (newest && !signs.some(([, number, done]) => done && Number(number) === newest)) {
        const holder = JSON.parse(store.getText(`${name(newest)}.json`)).run;
        if (!isRun(holder)) throw new Error("The sign of the running release is damaged.");
        if (await alive(holder)) throw new Error(`Run ${holder} is changing production now. Wait until it ends. Do not cancel it.`);
        after = holder;
      }
      const key = `${name(newest + 1)}.json`;
      try { store.putText(key, JSON.stringify({ run, after })); } catch (error) { if (/already exists/.test(error.message)) throw new Error("Another run began to change production at the same moment. Start a new run."); throw error; }
      return { key, after };
    },
    free(key, run) { store.putText(key.replace(/\.json$/, ".done.json"), JSON.stringify({ run })); },

    /** One saved copy of both websites, as the release tool wrote it, in one file with its checksum. */
    putCopy(folder) {
      const id = path.basename(folder);
      if (!isCopy(id)) throw new Error("The website copy has no valid id.");
      return inFolder((work) => {
        const file = path.join(work, "copy.tar");
        execFileSync("tar", ["-cf", file, "-C", path.dirname(folder), "--exclude=journal.jsonl", id]);
        const digest = store.putFile(`website-copies/${id}.tar`, file);
        store.putText(`website-copies/${id}.sha256`, digest);
        return { id, sha256: digest };
      });
    },
    copyDigest(id) {
      const digest = store.getText(`website-copies/${id}.sha256`);
      if (digest === null) throw new Error(`The website copy ${id} is not in the release storage.`);
      return digest.trim();
    },
    /** Puts a saved copy into the folder where the release tool looks for it. The tool checks every file again. */
    getCopy(id, parent) {
      if (!isCopy(id)) throw new Error("The website copy has no valid id.");
      const digest = store.copyDigest(id);
      return inFolder((work) => {
        const file = store.getFile(`website-copies/${id}.tar`, path.join(work, "copy.tar"));
        if (sha256(readFileSync(file)) !== digest) throw new Error(`The website copy ${id} is damaged.`);
        const names = execFileSync("tar", ["-tf", file], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\n").filter(Boolean);
        if (names.some((name) => (name !== `${id}/` && !name.startsWith(`${id}/`)) || name.split("/").includes(".."))) throw new Error(`The website copy ${id} holds a file outside its folder.`);
        mkdirSync(parent, { recursive: true, mode: 0o700 });
        execFileSync("tar", ["-xf", file, "--no-same-owner", "-C", parent]);
        return path.join(parent, id);
      });
    },
    copies() { return store.keys("website-copies/").map((key) => /^website-copies\/(.+)\.sha256$/.exec(key)?.[1]).filter(isCopy).sort().reverse(); },
  };
  return store;
}
