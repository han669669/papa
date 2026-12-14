import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { expect, it } from "vitest";
import { readMigrationFiles } from "../migrate.js";
import * as schema from "./schema.js";
import { withStore } from "./test-store.js";

const migration = "0042_tenant_composite_fks.sql";

it("validates old rows atomically, handles renamed keys and reuses existing unique indexes on retry", async () => {
  const pg = new PGlite();
  try {
    await pg.exec("CREATE ROLE papa_app");
    await pg.exec(readFileSync(new URL("./rls-init.sql", import.meta.url), "utf8"));
    const files = readMigrationFiles(fileURLToPath(new URL("./migrations", import.meta.url)))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const file of files.filter((f) => f.name < migration)) await pg.exec(file.sql);
    const sql = files.find((f) => f.name === migration)!.sql;
    await pg.exec(`
      ALTER TABLE brand_products RENAME CONSTRAINT brand_products_brand_id_fkey TO "old Brand ref";
      ALTER TABLE brand_products ADD CONSTRAINT existing_pair UNIQUE (org_id, id);
      INSERT INTO organisations (name, slug) VALUES ('One', 'one'), ('Two', 'two');
      INSERT INTO brands (org_id, name, slug) SELECT id, name, slug FROM organisations;
      INSERT INTO brand_products (org_id, brand_id, name, slug)
        SELECT o.id, b.id, 'Tea', 'tea' FROM organisations o CROSS JOIN brands b
        WHERE o.slug = 'one' AND b.slug = 'two';
    `);
    await expect(pg.exec(sql)).rejects.toMatchObject({ code: "23503" });
    await pg.exec("ROLLBACK");
    expect((await pg.query("SELECT conname FROM pg_constraint WHERE conname = 'old Brand ref'")).rows).toHaveLength(1);
    await pg.exec("UPDATE brand_products SET brand_id = (SELECT id FROM brands WHERE slug = 'one')");
    await pg.exec(sql);
    await pg.exec('ALTER TABLE brand_products RENAME CONSTRAINT brand_products_org_brand_id_fk TO "tenant Brand ref"');
    await pg.exec(sql);
    expect((await pg.query("SELECT conname FROM pg_constraint WHERE conrelid='brand_products'::regclass AND confrelid='brands'::regclass")).rows)
      .toEqual([{ conname: "tenant Brand ref" }]);
    expect((await pg.query("SELECT to_regclass('uq_brand_products_org_id_id') AS duplicate")).rows).toEqual([{ duplicate: null }]);
    expect((await pg.query("SELECT conname FROM pg_constraint WHERE conname = 'old Brand ref'")).rows).toHaveLength(0);
    expect((await pg.query("SELECT name FROM brand_products")).rows).toEqual([{ name: "Tea" }]);
  } finally {
    await pg.close();
  }
});

it("matches every tenant FK in pg_constraint and Drizzle, including the longer campaign keys", () =>
  withStore(async (_, pg) => {
    const { rows } = await pg.query<{
      child: string; parent: string; cols: string[]; refs: string[]; action: string; validated: boolean;
    }>(`
      SELECT f.conrelid::regclass::text AS child, f.confrelid::regclass::text AS parent,
        ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid = f.conrelid AND attnum = ANY(f.conkey)
          ORDER BY array_position(f.conkey, attnum)) AS cols,
        ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid = f.confrelid AND attnum = ANY(f.confkey)
          ORDER BY array_position(f.confkey, attnum)) AS refs,
        f.confdeltype AS action, f.convalidated AS validated
      FROM pg_constraint f
      JOIN pg_attribute src ON src.attrelid = f.conrelid AND src.attname = 'org_id'
      JOIN pg_attribute dst ON dst.attrelid = f.confrelid AND dst.attname = 'org_id'
      WHERE f.contype = 'f'
    `);
    expect(rows).toHaveLength(16);
    for (const row of rows) {
      expect(row, row.child).toMatchObject({ validated: true });
      expect(row.cols.length, row.child).toBeGreaterThan(1);
      expect([row.cols[0], row.refs[0]], row.child).toEqual(["org_id", "org_id"]);
    }
    const declared = Object.values(schema).flatMap((table) => getTableConfig(table).foreignKeys.flatMap((fk) => {
      const { columns, foreignColumns, foreignTable } = fk.reference();
      if (foreignTable === schema.organisations) return [];
      return [{
        child: getTableName(table), parent: getTableName(foreignTable),
        cols: columns.map((c) => c.name), refs: foreignColumns.map((c) => c.name),
        action: { cascade: "c", "set null": "n", "no action": "a", restrict: "r", "set default": "d" }[fk.onDelete ?? "no action"],
        validated: true,
      }];
    }));
    expect(declared).toHaveLength(rows.length);
    expect(rows).toEqual(expect.arrayContaining(declared));
  }));

it("forces tenant policies and checks the app grants from the migrations on every org_id table", () =>
  withStore(async (_, pg) => {
    const { rows } = await pg.query<{
      name: string; enabled: boolean; forced: boolean; qual: string; with_check: string; grants: string[];
    }>(`
      SELECT t.relname::text AS name, t.relrowsecurity AS enabled, t.relforcerowsecurity AS forced,
        p.qual, p.with_check,
        ARRAY(SELECT privilege_type::text FROM information_schema.table_privileges
          WHERE grantee = 'papa_app' AND table_schema = 'public' AND table_name = t.relname
          ORDER BY privilege_type) AS grants
      FROM pg_class t
      LEFT JOIN pg_policies p ON p.tablename = t.relname AND p.schemaname = 'public'
        AND p.cmd = 'ALL'
        AND NOT (p.tablename = 'audit_events' AND p.policyname = 'audit_events_retention_limit'
          AND p.roles = ARRAY['papa_audit_prune']::name[] AND p.permissive = 'RESTRICTIVE')
      WHERE t.relnamespace = 'public'::regnamespace AND t.relkind IN ('r', 'p')
        AND (t.relname = 'organisations' OR EXISTS (
          SELECT 1 FROM pg_attribute WHERE attrelid = t.oid AND attname = 'org_id'
        ))
      ORDER BY t.relname
    `);
    const tables = Object.values(schema).filter((t) => "orgId" in t || t === schema.organisations);
    expect(rows.map((r) => r.name)).toEqual(tables.map((t) => getTableName(t)).sort());
    const limited: Record<string, string[]> = {
      org_house_plan: ["SELECT"], trial_cards: ["INSERT", "SELECT"], audit_events: ["INSERT", "SELECT"],
      org_billing: ["INSERT", "SELECT", "UPDATE"], org_billing_setup: ["INSERT", "SELECT", "UPDATE"],
      plan_mail: ["INSERT", "SELECT", "UPDATE"],
    };
    for (const row of rows) {
      const key = row.name === "organisations" ? "id" : "org_id";
      const policy = row.name === "trial_cards"
        ? "(current_setting('app.stripe_webhook'::text, true) = 'on'::text)"
        : `(${key} = (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid)`;
      expect(row, row.name).toMatchObject({
        enabled: true, forced: true, qual: policy, with_check: policy,
        grants: limited[row.name] ?? ["DELETE", "INSERT", "SELECT", "UPDATE"],
      });
    }
  }));

// One complete set of related rows. Distinct IDs and tokens allow two workspaces in the same database.
async function seed(pg: PGlite) {
  const org = randomUUID();
  const brand = randomUUID();
  const product = randomUUID();
  const campaign = randomUUID();
  const batch = randomUUID();
  const creative = randomUUID();
  await pg.exec(`
    INSERT INTO organisations (id, name, slug) VALUES ('${org}', 'Studio', '${org}');
    INSERT INTO org_memberships (org_id, user_sub, email) VALUES ('${org}', '${org}', 'person@example.test');
    INSERT INTO brands (id, org_id, name, slug) VALUES ('${brand}', '${org}', 'Tea', 'tea');
    INSERT INTO member_brand_access (org_id, user_sub, brand_id) VALUES ('${org}', '${org}', '${brand}');
    INSERT INTO brand_products (id, org_id, brand_id, name, slug) VALUES ('${product}', '${org}', '${brand}', 'Mint', 'mint');
    INSERT INTO brand_facts (org_id, brand_id, product_id, claim) VALUES ('${org}', '${brand}', '${product}', 'Mint');
    INSERT INTO visual_references (org_id, brand_id, product_id, label, media_key)
      VALUES ('${org}', '${brand}', '${product}', 'Box', 'box');
    INSERT INTO campaigns (id, org_id, brand_id, product_id, name, target_market)
      VALUES ('${campaign}', '${org}', '${brand}', '${product}', 'Spring', 'GB');
    INSERT INTO creative_batches (id, org_id, brand_id, product_id, campaign_id, treatment, title, prompt)
      VALUES ('${batch}', '${org}', '${brand}', '${product}', '${campaign}', 'wild', 'Spring', 'Mint');
    INSERT INTO creatives (id, org_id, batch_id, treatment, width, height)
      VALUES ('${creative}', '${org}', '${batch}', 'wild', '1080', '1350');
    INSERT INTO change_requests (org_id, creative_id, category, source, actor)
      VALUES ('${org}', '${creative}', 'lighting', 'workspace', 'reviewer');
    INSERT INTO share_links (org_id, batch_id, token_hash, label, expires_at)
      VALUES ('${org}', '${batch}', '${org}', 'Review', now() + interval '1 hour');
    INSERT INTO export_requests (org_id, batch_id, scope) VALUES ('${org}', '${batch}', 'batch_pack');
  `);
  return { org, brand, product, campaign, batch, creative };
}

it("rejects cross-workspace inserts even as the database owner with RLS bypassed", () =>
  withStore(async (_, pg) => {
    await pg.exec("RESET ROLE");
    const a = await seed(pg);
    const b = await seed(pg);
    expect((await pg.query("SELECT row_security_active('brands') AS active")).rows).toEqual([{ active: false }]);
    const inserts = [
      `brand_products (org_id, brand_id, name, slug) VALUES ($1, '${b.brand}', 'Mint', 'mint')`,
      `brand_facts (org_id, brand_id, claim) VALUES ($1, '${b.brand}', 'Mint')`,
      `brand_facts (org_id, brand_id, product_id, claim) VALUES ($1, '${a.brand}', '${b.product}', 'Mint')`,
      `visual_references (org_id, brand_id, label, media_key) VALUES ($1, '${b.brand}', 'Box', 'box')`,
      `visual_references (org_id, brand_id, product_id, label, media_key) VALUES ($1, '${a.brand}', '${b.product}', 'Box', 'box')`,
      `creative_batches (org_id, brand_id, product_id, treatment, title, prompt) VALUES ($1, '${b.brand}', '${a.product}', 'wild', 'Tea', 'Mint')`,
      `creative_batches (org_id, brand_id, product_id, treatment, title, prompt) VALUES ($1, '${a.brand}', '${b.product}', 'wild', 'Tea', 'Mint')`,
      `creative_batches (org_id, brand_id, product_id, campaign_id, treatment, title, prompt)
        VALUES ($1, '${a.brand}', '${a.product}', '${b.campaign}', 'wild', 'Tea', 'Mint')`,
      `creatives (org_id, batch_id, treatment, width, height) VALUES ($1, '${b.batch}', 'wild', '1080', '1350')`,
      `share_links (org_id, batch_id, token_hash, label, expires_at) VALUES ($1, '${b.batch}', 'new', 'Review', now())`,
      `export_requests (org_id, batch_id, scope) VALUES ($1, '${b.batch}', 'batch_pack')`,
      `campaigns (org_id, brand_id, product_id, name, target_market) VALUES ($1, '${a.brand}', '${b.product}', 'Tea', 'GB')`,
      `campaigns (org_id, brand_id, product_id, name, target_market) VALUES ($1, '${b.brand}', '${b.product}', 'Tea', 'GB')`,
      `change_requests (org_id, creative_id, category, source, actor) VALUES ($1, '${b.creative}', 'lighting', 'workspace', 'me')`,
      `member_brand_access (org_id, user_sub, brand_id) VALUES ($1, '${b.org}', '${a.brand}')`,
      `member_brand_access (org_id, user_sub, brand_id) VALUES ($1, '${a.org}', '${b.brand}')`,
    ];
    for (const insert of inserts) {
      await expect(pg.query("INSERT INTO " + insert, [a.org]), insert).rejects.toMatchObject({ code: "23503" });
    }
  }));

it("keeps discovery read-only and isolates the workspace even with a user or share token set", () =>
  withStore(async (_, pg) => {
    await pg.exec("RESET ROLE");
    const a = await seed(pg);
    const b = await seed(pg);
    await pg.exec(`
      SET ROLE papa_app;
      BEGIN;
      SET LOCAL app.user_sub = '${b.org}';
      SET LOCAL app.share_token_hash = '${b.org}';
    `);
    for (const table of ["organisations", "org_memberships", "share_links"]) {
      const key = table === "organisations" ? "id" : "org_id";
      expect((await pg.query(`SELECT ${key} AS org FROM ${table}`)).rows).toEqual([{ org: b.org }]);
      expect((await pg.query(`DELETE FROM ${table} RETURNING ${key}`)).rows).toEqual([]);
    }
    await pg.exec(`SET LOCAL app.org_id = '${a.org}'`);
    for (const table of ["org_memberships", "share_links", "visual_references"]) {
      expect((await pg.query(`SELECT org_id FROM ${table}`)).rows).toEqual([{ org_id: a.org }]);
    }
    await pg.exec("COMMIT");
    // A pooled connection has empty settings after the transaction ends.
    for (const table of ["organisations", "org_memberships", "share_links", "visual_references", "search_outbox"]) {
      expect((await pg.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    }
  }));

it("preserves cascades, campaign protection and column-only SET NULL for every delete path", () =>
  withStore(async (_, pg) => {
    await pg.exec("RESET ROLE");
    const a = await seed(pg);
    const b = await seed(pg);
    const batchTree = ["creative_batches", "creatives", "change_requests", "share_links"];
    const productTree = ["brand_products", "campaigns", ...batchTree];
    const brandTree = ["brands", "brand_facts", "visual_references", "member_brand_access", ...productTree];
    const tables = ["org_memberships", "export_requests", ...brandTree];
    async function remaining(org: string) {
      const sql = tables.map((table) =>
        `SELECT '${table}' AS name FROM ${table} WHERE org_id = $1`).join(" UNION ALL ");
      const { rows } = await pg.query<{ name: string }>(sql, [org]);
      return rows.map((r) => r.name).sort();
    }

    await pg.exec("SET ROLE papa_app");
    await pg.exec(`BEGIN; SET LOCAL app.org_id = '${a.org}'`);
    await expect(pg.query("DELETE FROM campaigns")).rejects.toMatchObject({
      code: "23503", constraint: "creative_batches_campaign_same_product_fk",
    });
    await pg.exec("ROLLBACK");
    const cases: Record<string, string[]> = {
      share_links: ["share_links"],
      creatives: ["creatives", "change_requests"],
      creative_batches: batchTree,
      campaigns: ["campaigns"],
      brand_products: productTree,
      brands: brandTree,
      org_memberships: ["org_memberships", "member_brand_access"],
      organisations: tables,
    };
    for (const [table, removed] of Object.entries(cases)) {
      await pg.exec(`BEGIN; SET LOCAL app.org_id = '${a.org}'`);
      // A campaign is removable once its briefs no longer name it.
      if (table === "campaigns") await pg.exec("UPDATE creative_batches SET campaign_id = NULL");
      expect((await pg.query(`DELETE FROM ${table} RETURNING id`)).rows, table).toHaveLength(1);
      expect(await remaining(a.org), table).toEqual(tables.filter((t) => !removed.includes(t)).sort());
      if (table === "brand_products") {
        for (const child of ["brand_facts", "visual_references"]) {
          expect((await pg.query(`SELECT org_id, product_id FROM ${child}`)).rows).toEqual([{ org_id: a.org, product_id: null }]);
        }
      }
      if (removed.includes("creative_batches") && table !== "organisations") {
        expect((await pg.query("SELECT org_id, batch_id FROM export_requests")).rows).toEqual([{ org_id: a.org, batch_id: null }]);
      }
      await pg.exec(`SET LOCAL app.org_id = '${b.org}'`);
      expect(await remaining(b.org), table).toEqual([...tables].sort());
      await pg.exec("ROLLBACK");
    }
  }));
