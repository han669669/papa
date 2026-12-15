import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { RDSDataClient } from "@aws-sdk/client-rds-data";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "./prod-db-init.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

const migrations = readdirSync(new URL("../services/api/src/db/migrations/", import.meta.url))
  .filter((name) => name.endsWith(".sql")).sort();

function database({ exists = true, verified = true, hasBase = true, hasTable = true, concurrent = false, failDdl = false } = {}) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const create = vi.spyOn(RDSDataClient.prototype, "send").mockResolvedValue({});
  const calls = [];
  const recorded = [];
  let transactions = 0;
  const flag = (booleanValue) => JSON.stringify({ records: [[{ booleanValue }]] });
  execFileSync.mockImplementation((command, args) => {
    expect(command).toBe("aws");
    const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    const sql = option("--sql");
    calls.push({ operation: args[1], sql, secret: option("--secret-arn"), transaction: option("--transaction-id") });
    if (args[0] === "cloudformation") {
      const Outputs = ["DbClusterArn", "DbSecretArn", "DbAdminSecretArn"].map((key) => ({ OutputKey: key, OutputValue: key }));
      return JSON.stringify({ Stacks: [{ Outputs }] });
    }
    if (args[0] === "secretsmanager") return JSON.stringify({ SecretString: JSON.stringify({ password: "test-only'password" }) });
    if (args[1] === "begin-transaction") return JSON.stringify({ transactionId: `tx-${++transactions}` });
    if (!sql) return "{}";
    if (sql.includes("to_regclass('public.organisations')")) return flag(hasBase);
    if (sql.includes("to_regclass('public.schema_migrations')")) return flag(hasTable);
    if (sql.startsWith("SELECT name FROM schema_migrations")) {
      return JSON.stringify({ records: migrations.slice(0, -2).map((stringValue) => [{ stringValue }]) });
    }
    if (sql.startsWith("SELECT EXISTS")) return flag(exists);
    if (sql.includes("current_user")) return flag(verified);
    if (sql.includes("INSERT INTO schema_migrations")) {
      recorded.push(JSON.parse(option("--parameters"))[0].value.stringValue);
      return flag(!concurrent);
    }
    if (failDdl && option("--transaction-id")) throw new Error("migration failed");
    return "{}";
  });
  return { calls, create, recorded };
}

it("applies two pending migrations separately without altering the existing role or reading its password", async () => {
  const { calls, create, recorded } = database();
  await main(["--apply"]);
  expect(create).not.toHaveBeenCalled();
  expect(calls.some((call) => call.operation === "get-secret-value" || /ALTER ROLE|CREATE ROLE/i.test(call.sql))).toBe(false);
  expect(calls.filter((call) => call.secret === "DbSecretArn")).toHaveLength(2);
  expect(recorded).toEqual(migrations.slice(-2));
  expect(calls.filter((call) => call.operation === "begin-transaction")).toHaveLength(2);
  expect(calls.filter((call) => call.operation === "commit-transaction").map((call) => call.transaction)).toEqual(["tx-1", "tx-2"]);
  for (const id of ["tx-1", "tx-2"]) {
    const writes = calls.filter((call) => call.transaction === id && call.sql);
    expect(writes.length).toBeGreaterThan(1);
    expect(writes[0].sql).toContain("INSERT INTO schema_migrations");
  }
});

it("initialises the base schema and migration table before applying all files on a fresh database", async () => {
  const { calls, create, recorded } = database({ exists: false, hasBase: false, hasTable: false });
  await main(["--apply"]);
  expect(create).toHaveBeenCalledTimes(1);
  expect(calls.some((call) => call.sql?.startsWith("SELECT name FROM schema_migrations"))).toBe(false);
  expect(calls.some((call) => call.transaction === "tx-1" && call.sql?.includes("CREATE TABLE IF NOT EXISTS organisations"))).toBe(true);
  const baseCommit = calls.findIndex((call) => call.operation === "commit-transaction" && call.transaction === "tx-1");
  const table = calls.findIndex((call) => call.sql?.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations"));
  expect(baseCommit).toBeGreaterThan(0);
  expect(table).toBeGreaterThan(baseCommit);
  expect(calls.findIndex((call) => call.transaction === "tx-2")).toBeGreaterThan(table);
  expect(recorded).toEqual(migrations);
});

it("checks the role creation and runtime SQL against PostgreSQL, including BYPASSRLS", async () => {
  const { calls, create } = database({ exists: false });
  await main(["--apply"]);
  expect(create).toHaveBeenCalledTimes(1);
  const verify = calls.find((call) => call.secret === "DbSecretArn").sql;
  const pg = new PGlite();
  try {
    await pg.exec(create.mock.calls[0][0].input.sql);
    await pg.exec("SET ROLE papa_app");
    expect((await pg.query(verify, [], { rowMode: "array" })).rows).toEqual([[true]]);
    await pg.exec("RESET ROLE; ALTER ROLE papa_app BYPASSRLS; SET ROLE papa_app");
    expect((await pg.query(verify, [], { rowMode: "array" })).rows).toEqual([[false]]);
  } finally {
    await pg.close();
  }
}, 15000);

it("stops before any schema write if runtime verification fails", async () => {
  const { calls } = database({ verified: false });
  await expect(main(["--apply"])).rejects.toThrow("NOBYPASSRLS");
  expect(calls.filter((call) => call.sql).every((call) => call.sql.startsWith("SELECT"))).toBe(true);
});

it("skips files already committed by another run after the pending scan", async () => {
  const { calls, recorded } = database({ concurrent: true });
  await main(["--apply"]);
  expect(recorded).toEqual(migrations.slice(-2));
  const writes = calls.filter((call) => call.transaction && call.sql);
  expect(writes).toHaveLength(2);
  expect(writes.every((call) => call.sql.includes("ON CONFLICT DO NOTHING"))).toBe(true);
  const pg = new PGlite();
  try {
    await pg.exec(calls.find((call) => call.sql?.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations")).sql);
    const claim = writes[0].sql.replace(":name", "$1");
    const attempt = async () => (await pg.query(claim, [recorded[0]], { rowMode: "array" })).rows;
    await pg.exec("BEGIN");
    expect(await attempt()).toEqual([[true]]);
    await pg.exec("ROLLBACK");
    expect(await attempt()).toEqual([[true]]);
    expect(await attempt()).toEqual([[false]]);
  } finally {
    await pg.close();
  }
}, 15000);

it("rolls back the migration record with a failed schema change", async () => {
  const { calls, recorded } = database({ failDdl: true });
  await expect(main(["--apply"])).rejects.toThrow("migration failed");
  expect(recorded).toEqual([migrations.at(-2)]);
  expect(calls.at(-1).operation).toBe("rollback-transaction");
  expect(calls.some((call) => call.operation === "commit-transaction")).toBe(false);
});

it("keeps a dry run read-only even without a role", async () => {
  const { calls, create } = database({ exists: false });
  await main([]);
  expect(create).not.toHaveBeenCalled();
  expect(calls.every((call) => call.operation === "describe-stacks" || call.sql?.startsWith("SELECT"))).toBe(true);
});
