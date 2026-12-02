import { RDSDataClient } from "@aws-sdk/client-rds-data";
import { drizzle } from "drizzle-orm/aws-data-api/pg";
import { sql } from "drizzle-orm";
import * as schema from "./schema.js";

export interface DataApiConfig {
  database: string;
  resourceArn: string;
  secretArn: string;
  region?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createDataApiDb(config: DataApiConfig) {
  const client = new RDSDataClient({ region: config.region ?? "ap-southeast-2" });
  return drizzle(client, {
    database: config.database,
    resourceArn: config.resourceArn,
    secretArn: config.secretArn,
    schema,
  });
}

export type PapaDb = ReturnType<typeof createDataApiDb>;

/**
 * Runs a Drizzle transaction with PostgreSQL session-local `app.org_id` bound
 * to the verified tenant UUID so FORCE ROW LEVEL SECURITY applies to every query.
 */
export async function withTenantTx<T>(
  db: PapaDb,
  orgId: string,
  fn: (tx: Parameters<Parameters<PapaDb["transaction"]>[0]>[0]) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(orgId)) {
    throw new Error("Invalid orgId UUID for tenant transaction.");
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
    return fn(tx);
  });
}
