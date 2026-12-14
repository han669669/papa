import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { handler, pruneAuditEvents } from "./activity-retention.js";
import { connectWithIam } from "./db/owner.js";
import { withStore } from "./db/test-store.js";

vi.mock("./db/owner.js", () => ({ connectWithIam: vi.fn() }));

const org = "00000000-0000-4000-8000-000000000001";
const migration = readFileSync(new URL("./db/migrations/0043_activity_retention_role.sql", import.meta.url), "utf8");
const seed = `
  RESET ROLE;
  INSERT INTO organisations (id, name, slug) VALUES
    ('${org}', 'First', 'first'), (gen_random_uuid(), 'Second', 'second');
  INSERT INTO audit_events (org_id, action, target_type, target_id, outcome, created_at)
    SELECT id, 'test', 'event', '1', 'ok', now() - make_interval(months => age)
    FROM organisations CROSS JOIN generate_series(11, 13) AS age;
`;

it("runs the scheduled query across workspaces in batches and keeps recent Activity on retry", () =>
  withStore(async (_, pg) => {
    await pg.exec(`
      BEGIN;
      ${seed}
      INSERT INTO audit_events (org_id, action, target_type, target_id, outcome, created_at)
        SELECT '${org}', 'test', 'event', '1', 'ok', now() - interval '2 years'
        FROM generate_series(1, 500);
      SET LOCAL ROLE papa_audit_prune;
    `);
    expect(await pruneAuditEvents(pg)).toBe(502);
    expect(await pruneAuditEvents(pg)).toBe(0);
    await pg.exec("RESET ROLE");
    expect((await pg.query(`
      SELECT count(*)::int AS kept, min(created_at) = now() - interval '12 months' AS boundary
      FROM audit_events GROUP BY org_id
    `)).rows).toEqual([{ kept: 2, boundary: true }, { kept: 2, boundary: true }]);
    await pg.exec("COMMIT");
  }));

it("enforces the age limit on unfiltered reads and deletes even with a matching workspace", () =>
  withStore(async (_, pg) => {
    // Fix now() so rows exactly 12 months old remain on the boundary.
    await pg.exec(`
      BEGIN;
      ${seed}
      SET LOCAL ROLE papa_audit_prune;
      SET LOCAL app.org_id = '${org}';
      SET LOCAL app.audit_retention = 'on';
    `);
    const visible = await pg.query<{ expired: boolean }>(
      "SELECT created_at < now() - interval '12 months' AS expired FROM audit_events",
    );
    expect(visible.rows).toEqual([{ expired: true }, { expired: true }]);
    expect((await pg.query("DELETE FROM audit_events")).affectedRows).toBe(2);
    expect((await pg.query("DELETE FROM audit_events")).affectedRows).toBe(0);
    await pg.exec("RESET ROLE");
    expect((await pg.query("SELECT id FROM audit_events WHERE created_at >= now() - interval '12 months'")).rows).toHaveLength(4);
    await pg.exec("COMMIT");
  }));

it("grants only the IAM login, two Activity columns and deletion after a migration retry", () =>
  withStore(async (_, pg) => {
    await pg.exec("RESET ROLE");
    await pg.exec(migration);
    await pg.exec("SET ROLE papa_audit_prune");
    expect((await pg.query(`
      SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication,
        pg_has_role(current_user, 'rds_iam', 'MEMBER') AS iam
      FROM pg_roles WHERE rolname = current_user
    `)).rows).toEqual([{
      rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreaterole: false,
      rolcreatedb: false, rolreplication: false, iam: true,
    }]);
    expect((await pg.query(`
      SELECT table_name, privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND grantee = current_user
    `)).rows).toEqual([{ table_name: "audit_events", privilege_type: "DELETE" }]);
    expect((await pg.query(`
      SELECT column_name FROM information_schema.column_privileges
      WHERE table_schema = 'public' AND grantee = current_user AND privilege_type = 'SELECT'
      ORDER BY column_name
    `)).rows).toEqual([{ column_name: "created_at" }, { column_name: "id" }]);
    for (const table of ["organisations", "org_memberships", "brands", "provider_credentials", "trial_cards", "org_house_plan"]) {
      await expect(pg.query(`SELECT * FROM ${table}`)).rejects.toThrow("permission denied");
      await expect(pg.query(`DELETE FROM ${table}`)).rejects.toThrow("permission denied");
    }
    await expect(pg.query("SELECT metadata FROM audit_events")).rejects.toThrow("permission denied");
    await expect(pg.query("UPDATE audit_events SET created_at = now()")).rejects.toThrow("permission denied");
    await expect(pg.query("TRUNCATE audit_events")).rejects.toThrow("permission denied");
  }));

it("refuses to reuse a login with wider permissions", () =>
  withStore(async (_, pg) => {
    await pg.exec("RESET ROLE; GRANT SELECT ON brands TO papa_audit_prune");
    await expect(pg.exec(migration)).rejects.toThrow("Unexpected grants");
    await pg.exec("ROLLBACK; REVOKE SELECT ON brands FROM papa_audit_prune; GRANT papa_app TO papa_audit_prune");
    await expect(pg.exec(migration)).rejects.toThrow("Unexpected grants");
    await pg.exec("ROLLBACK");
  }));

it("denies app deletion and cross-workspace retention reads but preserves workspace removal", () =>
  withStore(async (_, pg) => {
    await pg.exec(`${seed}
      SET ROLE papa_app;
      SET app.audit_retention = 'on';
    `);
    expect((await pg.query("SELECT id FROM audit_events")).rows).toEqual([]);
    await pg.exec(`SET app.org_id = '${org}'`);
    expect((await pg.query("SELECT id FROM audit_events")).rows).toHaveLength(3);
    await expect(pg.query("DELETE FROM audit_events")).rejects.toThrow("permission denied");
    expect((await pg.query("DELETE FROM organisations")).affectedRows).toBe(1);
    await pg.exec("RESET ROLE");
    expect((await pg.query("SELECT id FROM audit_events")).rows).toHaveLength(3);
  }));

it("stops after 40 full batches even when more expired entries remain", async () => {
  const query = vi.fn().mockResolvedValue({ rows: Array(500).fill({}) });
  expect(await pruneAuditEvents({ query })).toBe(20_000);
  expect(query).toHaveBeenCalledTimes(40);
});

it("only connects for the schedule, uses the dedicated login and closes on failure", async () => {
  await expect(handler({})).rejects.toThrow("Expected an Activity clean-up request");
  expect(connectWithIam).not.toHaveBeenCalled();
  const end = vi.fn();
  const query = vi.fn().mockRejectedValue(new Error("query failed"));
  vi.mocked(connectWithIam).mockResolvedValueOnce({ query, end } as unknown as Awaited<ReturnType<typeof connectWithIam>>);
  await expect(handler({ prune: true })).rejects.toThrow("query failed");
  expect(connectWithIam).toHaveBeenCalledWith("papa_audit_prune");
  expect(end).toHaveBeenCalledOnce();
});
