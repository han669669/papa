// Shared by the operator CLI (production Data API) and the IAM owner function (dev).
import { AdminGetUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";

type Row = Record<string, unknown>;
export type Query = (sql: string, value?: string) => Promise<Row[]>;
export type Transaction = <T>(work: (query: Query) => Promise<T>) => Promise<T>;
export interface ScanRequest {
  apply: boolean;
  after: string | null;
}
export interface Orphan {
  org_id: string;
  created: string;
  members: number;
  brands: number;
  briefs: number;
}

const pageSize = 20;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function identifier(value: unknown) {
  if (typeof value !== "string" || !uuid.test(value)) throw new Error("Invalid identifier.");
  return value;
}

export function checkPool(pool: string, client = new CognitoIdentityProviderClient({ region: "ap-southeast-2" })) {
  if (!pool) throw new Error("Missing Cognito pool.");
  return async (sub: string) => {
    // AdminGetUser is a direct lookup by immutable sub. A disabled account still exists.
    try {
      await client.send(new AdminGetUserCommand({ UserPoolId: pool, Username: identifier(sub) }));
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === "UserNotFoundException") return false;
      throw error;
    }
  };
}

async function inspect(query: Query, orgId: string, apply: boolean, exists: (sub: string) => Promise<boolean>) {
  await query("SELECT set_config('app.org_id', $1, true), set_config('app.show_binned', 'on', true)", orgId);
  // The parent lock blocks new membership foreign keys. Lock inactive rows too, in case of reactivation.
  const [org] = await query(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created
       FROM organisations WHERE id = CAST($1 AS uuid) AND status = 'active'${apply ? " FOR UPDATE" : ""}`, orgId);
  if (!org) return null;
  const members = await query(
    `SELECT user_sub, status FROM org_memberships WHERE org_id = CAST($1 AS uuid) ORDER BY id${apply ? " FOR UPDATE" : ""}`, orgId);
  const active = members.filter((member) => member.status === "active");
  // No active membership means there is no Cognito identity to confirm.
  if (!active.length) return null;
  for (const member of active) {
    if (await exists(identifier(member.user_sub))) return null;
  }

  const [counts] = await query(
    `SELECT (SELECT count(*)::int FROM brands WHERE org_id = CAST($1 AS uuid)) AS brands,
            (SELECT count(*)::int FROM creative_batches WHERE org_id = CAST($1 AS uuid)) AS briefs`, orgId);
  if (!counts) throw new Error("Missing workspace counts.");
  if (apply) {
    // Persist the existing irreversible removal state first. A failed storage or Stripe
    // call can then retry from the daily schedule without losing the file references.
    const changed = await query(
      "UPDATE organisations SET status = 'removing', closed_at = now() WHERE id = CAST($1 AS uuid) AND status = 'active' RETURNING id::text", orgId);
    if (changed.length !== 1) throw new Error("Workspace changed during removal.");
  }
  return { org_id: orgId, created: String(org.created), members: active.length, brands: Number(counts.brands), briefs: Number(counts.briefs) };
}

export async function scanPage(request: ScanRequest, transaction: Transaction, exists: (sub: string) => Promise<boolean>) {
  if (typeof request.apply !== "boolean") throw new Error("Invalid scan mode.");
  const after = request.after === null ? null : identifier(request.after);
  const ids = await transaction(async (query) => {
    const [policy] = await query("SELECT 1 AS ready FROM pg_policies WHERE schemaname = 'public' AND tablename = 'organisations' AND policyname = 'organisations_owner_scan'");
    if (!policy) throw new Error("Missing owner scan migration.");
    await query("SELECT set_config('app.orphan_scan', 'on', true)");
    const rows = await query(
      `SELECT id::text FROM organisations WHERE status = 'active'${after ? " AND id > CAST($1 AS uuid)" : ""} ORDER BY organisations.id LIMIT ${pageSize}`,
      after ?? undefined);
    return rows.map((row) => identifier(row.id));
  });
  const orphans: Orphan[] = [];
  for (const id of ids) {
    const orphan = await transaction((query) => inspect(query, id, request.apply, exists));
    if (orphan) orphans.push(orphan);
  }
  return { orphans, after: ids.length === pageSize ? ids.at(-1)! : null };
}
