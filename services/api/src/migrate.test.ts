import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyMigrations, BASELINE, readMigrationFiles, type MigrationDb } from "./migrate.js";

/** A stand-in for Postgres that knows only the statements the runner sends. */
function fakeDb(existing: string[] | null) {
  let table: Set<string> | null = existing ? new Set(existing) : null;
  const ran: string[] = [];
  const db: MigrationDb = {
    async query(sql, params) {
      if (sql.startsWith("SELECT to_regclass")) return { rows: [{ missing: table === null }] };
      if (sql.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations")) {
        table ??= new Set();
        return { rows: [] };
      }
      if (sql.startsWith("INSERT INTO schema_migrations")) {
        table!.add(String(params![0]));
        return { rows: [] };
      }
      if (sql.startsWith("SELECT name FROM schema_migrations")) return { rows: [...table!].map((name) => ({ name })) };
      ran.push(sql);
      return { rows: [] };
    },
  };
  return { db, ran, recorded: () => [...(table ?? [])].sort() };
}

const files = [
  { name: "0006_batch_look.sql", sql: "-- six" },
  { name: "0002_phase3_creatives.sql", sql: "-- two" },
  { name: "0005_share_view_only.sql", sql: "-- five" },
];

describe("migration runner", () => {
  it("records the hand-applied files on the first run and applies only the newer ones", async () => {
    const { db, ran, recorded } = fakeDb(null);
    expect(await applyMigrations(db, files)).toEqual(["0006_batch_look.sql"]);
    expect(ran).toEqual(["-- six"]);
    expect(recorded()).toEqual(["0002_phase3_creatives.sql", "0005_share_view_only.sql", "0006_batch_look.sql"]);
  });

  it("applies nothing twice", async () => {
    const { db, ran } = fakeDb(["0002_phase3_creatives.sql", "0005_share_view_only.sql", "0006_batch_look.sql"]);
    expect(await applyMigrations(db, files)).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("applies new files in name order once the table exists", async () => {
    const { db, ran } = fakeDb(["0005_share_view_only.sql"]);
    expect(await applyMigrations(db, files)).toEqual(["0002_phase3_creatives.sql", "0006_batch_look.sql"]);
    expect(ran).toEqual(["-- two", "-- six"]);
  });

  it("reads the repository's migration files and the baseline is one of them", () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "db/migrations");
    const names = readMigrationFiles(dir).map((f) => f.name);
    expect(names).toContain(BASELINE);
    expect(names.every((n) => /^\d{4}_/.test(n))).toBe(true);
  });
});
