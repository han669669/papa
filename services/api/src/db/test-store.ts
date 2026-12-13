import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { PapaDb } from "./rls.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { PgPapaStore } from "../store/repository.js";

export async function withStore(test: (store: PgPapaStore, pg: PGlite) => Promise<void>) {
  const pg = new PGlite();
  try {
    const db = new URL("./", import.meta.url);
    const read = (file: string) => readFileSync(new URL(file, db), "utf8");
    await pg.exec("CREATE ROLE papa_app");
    await pg.exec(read("rls-init.sql"));
    for (const file of readdirSync(new URL("migrations/", db)).sort()) {
      if (file.endsWith(".sql")) await pg.exec(read("migrations/" + file));
    }
    // A deployment retry must be safe after the first transaction commits.
    await pg.exec(read("migrations/0039_account_deletions.sql"));
    await pg.exec(read("migrations/0040_member_brand_access.sql"));
    await pg.exec(read("migrations/0041_client_reviewers.sql"));
    // Only the bootstrap tables predate migration-owned grants. Later tables keep their exact privileges.
    await pg.exec(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON organisations, org_memberships, brands, brand_products,
        brand_facts, provider_credentials, agent_grants, audit_events, creative_batches, creatives,
        jobs, share_links, export_requests TO papa_app;
      SET ROLE papa_app;
    `);
    const store = new PgPapaStore(drizzle(pg) as unknown as PapaDb, createTestEnvelopeVault());
    await test(store, pg);
  } finally {
    await pg.close();
  }
}
