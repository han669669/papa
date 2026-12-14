import { connectWithIam } from "./db/owner.js";

// Keep the batch size and daily cap small enough for a single invocation.
const BATCH_SIZE = 500;
const MAX_BATCHES = 40;

/** Each statement commits independently. A retry picks up the remaining expired rows.
 * Migration 0043 enforces the same age limit on reads and deletes. */
export async function pruneAuditEvents(db: { query(sql: string): Promise<{ rows: unknown[] }> }): Promise<number> {
  let removed = 0;
  for (let round = 0; round < MAX_BATCHES; round += 1) {
    const { rows } = await db.query(`
      DELETE FROM audit_events
      WHERE id IN (
        SELECT id FROM audit_events
        WHERE created_at < now() - interval '12 months'
        ORDER BY created_at
        LIMIT ${BATCH_SIZE}
      )
      RETURNING id
    `);
    removed += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  return removed;
}

export async function handler(event: { prune?: boolean }) {
  if (event.prune !== true) throw new Error("Expected an Activity clean-up request.");
  const client = await connectWithIam("papa_audit_prune");
  try {
    const removed = await pruneAuditEvents(client);
    console.log(`activity_pruned ${removed}`);
    return { removed };
  } finally {
    await client.end();
  }
}
