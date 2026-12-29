#!/usr/bin/env node
// Initialises and migrates the PapaProdStack Aurora PostgreSQL cluster via RDS Data API.
// Creates the NOBYPASSRLS `papa_app` login using ProdAppDbSecret, applies rls-init.sql on a fresh DB,
// applies every unrecorded file in services/api/src/db/migrations/ in order, and verifies papa_app has NOBYPASSRLS.
//
// The production workflow runs it after the owner's approval (docs/production-releases.md). Never run --apply by hand.
//   node scripts/prod-db-init.mjs            (dry run: shows pending work)
//   node scripts/prod-db-init.mjs --apply    (applies role, base schema, and pending migrations)
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REGION = "ap-southeast-2";
const STACK = process.env.PAPA_PROD_STACK ?? "PapaProdStack";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DB_DIR = path.join(REPO_ROOT, "services/api/src/db");
const MIGRATIONS_DIR = path.join(DB_DIR, "migrations");

function awsJson(args) {
  const out = execFileSync("aws", [...args, "--region", REGION, "--output", "json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

function splitSqlStatements(sql) {
  const statements = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag = null;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1] ?? "";

    if (inLineComment) {
      current += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === "*" && next === "/") {
        current += next;
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        current += dollarTag;
        i += dollarTag.length - 1;
        dollarTag = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (inSingle) {
      current += ch;
      if (ch === "'" && next === "'") {
        current += next;
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"' && next === '"') {
        current += next;
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      current += "--";
      i += 1;
      inLineComment = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      current += "/*";
      i += 1;
      inBlockComment = true;
      continue;
    }
    if (ch === "'") {
      current += ch;
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      current += ch;
      inDouble = true;
      continue;
    }
    if (ch === "$") {
      const match = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (match) {
        dollarTag = match[0];
        current += dollarTag;
        i += dollarTag.length - 1;
        continue;
      }
    }
    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  const stripLeadingComments = (s) =>
    s.replace(/^(?:\s*(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/))+/g, "").trim();
  return statements.filter((s) => {
    const bare = stripLeadingComments(s);
    return bare.length > 0 && !/^(?:BEGIN|COMMIT)$/i.test(bare);
  });
}

function executeSql({ clusterArn, secretArn, sql, parameters, transactionId }) {
  const args = [
    "rds-data",
    "execute-statement",
    "--resource-arn",
    clusterArn,
    "--secret-arn",
    secretArn,
    "--database",
    "papa",
    "--sql",
    sql,
  ];
  if (transactionId) args.push("--transaction-id", transactionId);
  if (parameters?.length) args.push("--parameters", JSON.stringify(parameters));
  return awsJson(args);
}

function runInTransaction({ clusterArn, secretArn, statements, migrationName }) {
  const { transactionId } = awsJson([
    "rds-data",
    "begin-transaction",
    "--resource-arn",
    clusterArn,
    "--secret-arn",
    secretArn,
    "--database",
    "papa",
  ]);
  try {
    let apply = true;
    if (migrationName) {
      // A concurrent run can finish after our pending scan. The unique key
      // serialises each file, and rollback releases the claim with its DDL.
      const result = executeSql({
        clusterArn, secretArn, transactionId,
        sql: `WITH inserted AS (
                INSERT INTO schema_migrations (name) VALUES (:name) ON CONFLICT DO NOTHING RETURNING name
              ) SELECT EXISTS (SELECT 1 FROM inserted)`,
        parameters: [{ name: "name", value: { stringValue: migrationName } }],
      });
      apply = result.records?.[0]?.[0]?.booleanValue;
      if (typeof apply !== "boolean") throw new Error(`Could not confirm migration record for ${migrationName}`);
    }
    if (apply) {
      for (const stmt of statements) {
        executeSql({ clusterArn, secretArn, sql: stmt, transactionId });
      }
    }
    awsJson([
      "rds-data",
      "commit-transaction",
      "--resource-arn",
      clusterArn,
      "--secret-arn",
      secretArn,
      "--transaction-id",
      transactionId,
    ]);
    return apply;
  } catch (err) {
    try {
      awsJson([
        "rds-data",
        "rollback-transaction",
        "--resource-arn",
        clusterArn,
        "--secret-arn",
        secretArn,
        "--transaction-id",
        transactionId,
      ]);
    } catch {
      // Ignore rollback errors if transaction already aborted.
    }
    throw err;
  }
}

function stackOutputs() {
  const data = awsJson(["cloudformation", "describe-stacks", "--stack-name", STACK]);
  const outputs = data.Stacks?.[0]?.Outputs ?? [];
  const map = Object.fromEntries(outputs.map((o) => [o.OutputKey, o.OutputValue]));
  for (const key of ["DbClusterArn", "DbSecretArn", "DbAdminSecretArn"]) {
    if (!map[key]) throw new Error(`Stack ${STACK} is missing output ${key}`);
  }
  return map;
}

async function ensureAppRole(clusterArn, adminSecretArn, appSecretArn) {
  const exists = executeSql({
    clusterArn,
    secretArn: adminSecretArn,
    sql: "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'papa_app')",
  }).records?.[0]?.[0]?.booleanValue;
  // Existing logins belong to the role administrator. Migrations must not
  // reset their password or require permission to change role attributes.
  if (exists === true) return;
  if (exists !== false) throw new Error("Could not determine whether papa_app exists");

  const { password } = JSON.parse(
    awsJson(["secretsmanager", "get-secret-value", "--secret-id", appSecretArn]).SecretString,
  );
  if (typeof password !== "string" || password.length < 16) {
    throw new Error("ProdAppDbSecret is missing a valid password");
  }
  // Keep the bootstrap password out of command-line arguments and CLI errors.
  const { RDSDataClient, ExecuteStatementCommand } = await import("@aws-sdk/client-rds-data");
  const client = new RDSDataClient({ region: REGION });
  try {
    await client.send(new ExecuteStatementCommand({
      resourceArn: clusterArn,
      secretArn: adminSecretArn,
      database: "papa",
      sql: `CREATE ROLE papa_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password.replaceAll("'", "''")}'`,
    }));
  } catch {
    throw new Error("Could not create the papa_app login. Check the database administrator's role permissions.");
  } finally {
    client.destroy();
  }
}

function verifyAppRole(clusterArn, secretArn) {
  const verified = executeSql({
    clusterArn,
    secretArn,
    sql: `SELECT rolname = 'papa_app' AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls
            AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolreplication
            AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = pg_roles.oid)
          FROM pg_roles WHERE rolname = current_user`,
  }).records?.[0]?.[0]?.booleanValue;
  if (verified !== true) throw new Error("Expected the restricted papa_app login with NOBYPASSRLS and no memberships");
}

export async function main(argv) {
  const args = new Set(argv);
  const unknown = [...args].filter((a) => a !== "--apply");
  if (unknown.length) {
    console.error(`Unknown argument: ${unknown.join(", ")}. Allowed flag: --apply.`);
    process.exit(1);
  }
  const apply = args.has("--apply");
  const { DbClusterArn: clusterArn, DbSecretArn: appSecretArn, DbAdminSecretArn: adminSecretArn } = stackOutputs();

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();

  const hasBase =
    executeSql({
      clusterArn,
      secretArn: adminSecretArn,
      sql: "SELECT to_regclass('public.organisations') IS NOT NULL",
    }).records?.[0]?.[0]?.booleanValue === true;

  const hasMigrationsTable =
    executeSql({
      clusterArn,
      secretArn: adminSecretArn,
      sql: "SELECT to_regclass('public.schema_migrations') IS NOT NULL",
    }).records?.[0]?.[0]?.booleanValue === true;

  const done = new Set(
    hasMigrationsTable
      ? (
          executeSql({
            clusterArn,
            secretArn: adminSecretArn,
            sql: "SELECT name FROM schema_migrations",
          }).records ?? []
        ).map((r) => r[0]?.stringValue ?? "")
      : [],
  );
  const pending = files.filter((f) => !done.has(f));

  console.log(`Stack: ${STACK} (${apply ? "apply" : "dry run"})`);
  console.log(`Base schema (rls-init.sql): ${hasBase ? "present" : "pending"}`);
  console.log(`Pending migrations: ${pending.length} of ${files.length}`);
  for (const name of pending) console.log(`  - ${name}`);

  if (!apply) {
    console.log("Dry run complete. Re-run with --apply to initialise/migrate production.");
    return;
  }

  await ensureAppRole(clusterArn, adminSecretArn, appSecretArn);
  verifyAppRole(clusterArn, appSecretArn);

  if (!hasBase) {
    const baseSql = readFileSync(path.join(DB_DIR, "rls-init.sql"), "utf8");
    runInTransaction({
      clusterArn,
      secretArn: adminSecretArn,
      statements: splitSqlStatements(baseSql),
    });
    console.log("Applied rls-init.sql.");
  }

  executeSql({
    clusterArn,
    secretArn: adminSecretArn,
    sql: "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  });

  for (const name of pending) {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, name), "utf8");
    const applied = runInTransaction({
      clusterArn,
      secretArn: adminSecretArn,
      statements: splitSqlStatements(sql),
      migrationName: name,
    });
    console.log(`${applied ? "Applied" : "Already applied"} ${name}.`);
  }

  verifyAppRole(clusterArn, appSecretArn);
  console.log("Verified runtime Data API connection as papa_app (rolsuper=false, rolbypassrls=false, memberships=0).");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv.slice(2));
