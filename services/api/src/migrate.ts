// Database migration runner for a11-dev (docs/deploy.md, Database changes).
// The a11-dev cluster uses Aurora express configuration: no VPC, IAM sign-in only, so the owner user cannot sign in
// through the Data API. This function signs in as the owner with an IAM token and applies each new file in
// db/migrations, in name order, once. A CDK trigger runs it during each deploy, before the new app code goes live.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import pg from "pg";

/** Files up to this one were applied by hand before the runner existed. The first run records them and does not run them. */
export const BASELINE = "0005_share_view_only.sql";

export interface MigrationDb {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

/** Applies every file that is not recorded yet. Each file is its own transaction (BEGIN ... COMMIT in the file). */
export async function applyMigrations(db: MigrationDb, files: Array<{ name: string; sql: string }>): Promise<string[]> {
  const created = await db.query(
    "SELECT to_regclass('public.schema_migrations') IS NULL AS missing",
  );
  await db.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
  if (created.rows[0]?.missing === true) {
    for (const file of sorted.filter((f) => f.name <= BASELINE)) {
      await db.query("INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT DO NOTHING", [file.name]);
    }
  }
  const done = new Set((await db.query("SELECT name FROM schema_migrations")).rows.map((r) => String(r.name)));
  const applied: string[] = [];
  for (const file of sorted) {
    if (done.has(file.name)) continue;
    await db.query(file.sql);
    await db.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file.name]);
    applied.push(file.name);
  }
  return applied;
}

/** The migration files bundled next to the handler (see infra: afterBundling copies db/migrations). */
export function readMigrationFiles(dir: string): Array<{ name: string; sql: string }> {
  return readdirSync(dir)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .map((name) => ({ name, sql: readFileSync(path.join(dir, name), "utf8") }));
}

/** An RDS IAM sign-in token: a presigned "connect" request, valid for 15 minutes. */
async function iamToken(host: string, port: number, user: string, region: string): Promise<string> {
  const signer = new SignatureV4({ service: "rds-db", region, credentials: defaultProvider(), sha256: Sha256 });
  const signed = await signer.presign(
    {
      method: "GET",
      protocol: "https:",
      hostname: host,
      port,
      path: "/",
      query: { Action: "connect", DBUser: user },
      headers: { host: `${host}:${port}` },
    },
    { expiresIn: 900 },
  );
  const query = Object.entries(signed.query ?? {})
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
  return `${host}:${port}/?${query}`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function handler(): Promise<{ applied: string[] }> {
  const host = process.env.DB_HOST;
  const user = process.env.DB_OWNER_USER ?? "postgres";
  const region = process.env.AWS_REGION ?? "ap-southeast-2";
  if (!host) throw new Error("DB_HOST is not set.");
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");
  const files = readMigrationFiles(dir);

  // The cluster pauses when idle. The first sign-in can fail while it resumes, so try for about a minute.
  let client: pg.Client | undefined;
  for (let attempt = 1; ; attempt += 1) {
    client = new pg.Client({
      host,
      port: 5432,
      user,
      database: process.env.DB_NAME ?? "papa",
      password: await iamToken(host, 5432, user, region),
      ssl: { rejectUnauthorized: true },
      connectionTimeoutMillis: 15_000,
    });
    try {
      await client.connect();
      break;
    } catch (err) {
      await client.end().catch(() => {});
      if (attempt >= 5) throw err;
      await sleep(10_000);
    }
  }
  try {
    const applied = await applyMigrations(client, files);
    // Names only. A file never holds a secret, but the log needs no SQL.
    console.log(JSON.stringify({ event: "migrations", applied, total: files.length }));
    return { applied };
  } finally {
    await client.end();
  }
}
