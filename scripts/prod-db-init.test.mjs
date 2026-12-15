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

function database({ exists = true, verified = true, failRecord = false } = {}) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const create = vi.spyOn(RDSDataClient.prototype, "send").mockResolvedValue({});
  const calls = [];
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
    if (args[1] === "begin-transaction") return JSON.stringify({ transactionId: "fixture" });
    if (!sql) return "{}";
    if (sql.startsWith("SELECT to_regclass")) return flag(true);
    if (sql.startsWith("SELECT name FROM schema_migrations")) {
      return JSON.stringify({ records: migrations.slice(0, -1).map((stringValue) => [{ stringValue }]) });
    }
    if (sql.startsWith("SELECT EXISTS")) return flag(exists);
    if (sql.includes("current_user")) return flag(verified);
    if (sql.startsWith("INSERT INTO schema_migrations")) {
      expect(JSON.parse(option("--parameters"))[0].value.stringValue).toBe(migrations.at(-1));
      if (failRecord) throw new Error("migration record failed");
    }
    return "{}";
  });
  return { calls, create };
}

it("applies only the pending migration without altering the existing role or reading its password", async () => {
  const { calls, create } = database();
  await main(["--apply"]);
  expect(create).not.toHaveBeenCalled();
  expect(calls.some((call) => call.operation === "get-secret-value" || /ALTER ROLE|CREATE ROLE/i.test(call.sql))).toBe(false);
  expect(calls.filter((call) => call.secret === "DbSecretArn")).toHaveLength(2);
  const writes = calls.filter((call) => call.transaction && call.sql);
  expect(writes.length).toBeGreaterThan(1);
  expect(writes.at(-1).sql).toMatch(/^INSERT INTO schema_migrations/);
  expect(writes.every((call) => call.transaction === "fixture")).toBe(true);
  expect(calls.filter((call) => call.operation === "commit-transaction")).toHaveLength(1);
});

it("checks the actual bootstrap and runtime SQL against PostgreSQL, including BYPASSRLS", async () => {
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

it("rolls back the migration when recording it fails", async () => {
  const { calls } = database({ failRecord: true });
  await expect(main(["--apply"])).rejects.toThrow("migration record failed");
  expect(calls.at(-1).operation).toBe("rollback-transaction");
  expect(calls.some((call) => call.operation === "commit-transaction")).toBe(false);
});

it("keeps a dry run read-only even without a role", async () => {
  const { calls, create } = database({ exists: false });
  await main([]);
  expect(create).not.toHaveBeenCalled();
  expect(calls.every((call) => call.operation === "describe-stacks" || call.sql?.startsWith("SELECT"))).toBe(true);
});
