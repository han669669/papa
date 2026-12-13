// Gives one workspace Papa.'s free "house" plan, or takes it away (a11-dev). `scripts/house-plan.mjs` calls this
// function; nothing else does. The database is private and its owner signs in with IAM only, so the script cannot
// reach it from a computer outside AWS; this function can. Only a person with AWS access to the stack may invoke
// it: no route, AI app or app function has that right, and the app's own database user can only read the table
// (migration 0024).
import { connectAsOwner } from "./db/owner.js";

const PLANS = ["solo", "team", "agency"] as const;
const ENDED = ["canceled", "incomplete_expired"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface HousePlanRequest {
  apply: boolean;
  remove: boolean;
  org: string;
  plan: (typeof PLANS)[number] | null;
  brands: number | null;
  name: string | null;
}

export interface HousePlanState {
  org: { name: string; status: string } | null;
  billing: { plan: string; status: string } | null;
  checkoutExpiresAt: Date | string | null;
  house: { plan: string; brandLimit: number | null } | null;
}

export type HousePlanDecision =
  | { ok: true; action: "billing.house_plan_set" | "billing.house_plan_removed"; metadata: { by: "Papa."; plan: string | null; brandLimit: number | null } }
  | { ok: false; reason: string };

/** The answer to the script: the lines to print, and why not when it was refused. */
export interface HousePlanAnswer {
  ok: boolean;
  lines: string[];
  reason?: string;
}

/** Reads the request again here: the script's own check is not trusted. */
export function readRequest(event: unknown): { list: true } | HousePlanRequest | { error: string } {
  if (typeof event !== "object" || event === null) return { error: "The request is not an object." };
  const e = event as Record<string, unknown>;
  if (e.list === true) return Object.keys(e).length === 1 ? { list: true } : { error: "A list takes no other option." };
  const known = ["apply", "remove", "org", "plan", "brands", "name"];
  if (Object.keys(e).some((key) => !known.includes(key))) return { error: "The request has an option that is not known." };
  if (typeof e.org !== "string" || !UUID.test(e.org)) return { error: "org is the id of one workspace." };
  for (const flag of ["apply", "remove"]) {
    if (e[flag] !== undefined && typeof e[flag] !== "boolean") return { error: `${flag} is true or false.` };
  }
  const remove = e.remove === true;
  const apply = e.apply === true;
  const plan = e.plan ?? null;
  const brands = e.brands ?? null;
  const name = e.name ?? null;
  if (remove) {
    if (plan !== null || brands !== null) return { error: "A removal takes no plan and no number of brands." };
  } else {
    if (typeof plan !== "string" || !(PLANS as readonly string[]).includes(plan)) return { error: "plan is solo, team or agency." };
    if (brands !== null && (typeof brands !== "number" || !Number.isInteger(brands) || brands < 1 || brands > 9999)) return { error: "brands is a whole number from 1 to 9999." };
  }
  if (name !== null && (typeof name !== "string" || name.length === 0 || name.length > 200)) return { error: "name is the name of the workspace." };
  if (apply && name === null) return { error: "A change needs the exact name of the workspace, so a wrong id changes nothing." };
  return { apply, remove, org: e.org, plan: remove ? null : (plan as HousePlanRequest["plan"]), brands: remove ? null : (brands as number | null), name: name as string | null };
}

/**
 * What to do for one workspace, from what the database holds. It never writes when a rule says no:
 * - the workspace is there, is active, and its name is the one that was typed;
 * - it has no plan that Stripe still charges, and no Checkout that is still open.
 */
export function decide(args: HousePlanRequest, state: HousePlanState, now = Date.now()): HousePlanDecision {
  const refuse = (reason: string): HousePlanDecision => ({ ok: false, reason });
  if (!state.org) return refuse("No workspace has this id.");
  if (state.org.status !== "active") return refuse("This workspace is closed.");
  if (args.name !== null && args.name !== state.org.name) return refuse(`The name does not match. This workspace is "${state.org.name}".`);
  if (args.remove) {
    if (!state.house) return refuse("This workspace has no free plan.");
    return { ok: true, action: "billing.house_plan_removed", metadata: { by: "Papa.", plan: state.house.plan, brandLimit: state.house.brandLimit } };
  }
  if (state.billing && !ENDED.includes(state.billing.status)) {
    return refuse(`This workspace has a ${state.billing.plan} plan at Stripe (${state.billing.status}). Cancel it at Stripe first, or it is charged for a free plan.`);
  }
  if (state.checkoutExpiresAt && new Date(state.checkoutExpiresAt).getTime() > now) {
    return refuse("This workspace has a Checkout that is still open. Try again after it ends, at most a day from now.");
  }
  if (state.house && state.house.plan === args.plan && state.house.brandLimit === args.brands) return refuse("This workspace has this free plan already.");
  return { ok: true, action: "billing.house_plan_set", metadata: { by: "Papa.", plan: args.plan, brandLimit: args.brands } };
}

export interface HousePlanDb {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export async function list(db: HousePlanDb): Promise<HousePlanAnswer> {
  // The table has row rules for the owner too, so each workspace is read under its own id.
  const { rows: orgs } = await db.query("SELECT id::text, name FROM organisations ORDER BY created_at");
  const lines: string[] = [];
  for (const org of orgs) {
    await db.query("BEGIN");
    let rows: Array<Record<string, unknown>>;
    try {
      await db.query("SELECT set_config('app.org_id', $1, true)", [org.id]);
      ({ rows } = await db.query("SELECT plan, brand_limit, to_char(set_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS since FROM org_house_plan WHERE org_id = $1 AND ended_at IS NULL", [org.id]));
    } finally {
      await db.query("ROLLBACK");
    }
    const row = rows[0];
    if (!row) continue;
    lines.push(`${String(org.id)}  ${String(row.plan)}  ${row.brand_limit ?? "the plan's own number of"} brands  since ${String(row.since)}  "${String(org.name)}"`);
  }
  return { ok: true, lines: [...lines, `${lines.length} of ${orgs.length} workspaces have a free plan.`] };
}

/** One transaction: the lock that a purchase and Stripe's messages take, the checks, the plan, the line in Activity. */
export async function change(db: HousePlanDb, args: HousePlanRequest, now = Date.now()): Promise<HousePlanAnswer> {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('app.org_id', $1, true)", [args.org]);
    const one = async (sql: string) => (await db.query(sql, [args.org])).rows[0] ?? null;
    const org = (await one("SELECT name, status FROM organisations WHERE id = $1 FOR UPDATE")) as HousePlanState["org"];
    const billing = (await one("SELECT plan, status FROM org_billing WHERE org_id = $1")) as HousePlanState["billing"];
    const setup = await one("SELECT checkout_expires_at FROM org_billing_setup WHERE org_id = $1 AND checkout_session_id IS NOT NULL");
    const house = await one("SELECT plan, brand_limit FROM org_house_plan WHERE org_id = $1 AND ended_at IS NULL");
    const people = await one("SELECT count(*)::int AS n FROM org_memberships WHERE org_id = $1 AND status = 'active'");
    const decision = decide(
      args,
      {
        org,
        billing,
        checkoutExpiresAt: (setup?.checkout_expires_at as Date | null | undefined) ?? null,
        house: house ? { plan: String(house.plan), brandLimit: (house.brand_limit as number | null) ?? null } : null,
      },
      now,
    );
    if (!decision.ok) {
      await db.query("ROLLBACK");
      return { ok: false, lines: [], reason: decision.reason };
    }
    const words = args.remove ? "loses its free plan" : `gets the free ${args.plan} plan, with ${args.brands ?? "the plan's own number of"} brands`;
    const n = Number(people?.n ?? 0);
    const lines = [`"${org!.name}" (${n} ${n === 1 ? "person" : "people"}) ${words}.`];
    if (!args.apply) {
      await db.query("ROLLBACK");
      return { ok: true, lines: [...lines, "Dry run: nothing changed. Add --name and --apply to do it."] };
    }
    // The row stays, ended: a workspace that had a free plan gets no free trial after it.
    if (args.remove) await db.query("UPDATE org_house_plan SET ended_at = now() WHERE org_id = $1", [args.org]);
    else {
      await db.query(
        "INSERT INTO org_house_plan (org_id, plan, brand_limit) VALUES ($1, $2, $3) ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, brand_limit = EXCLUDED.brand_limit, set_at = now(), ended_at = NULL",
        [args.org, args.plan, args.brands],
      );
      // The 90 days of a read-only workspace do not run under a free plan: they start from the top when it ends.
      await db.query(
        "UPDATE org_billing SET read_only_since = NULL, read_only_subscription_id = NULL, read_only_first_mail_at = NULL, read_only_last_mail_at = NULL WHERE org_id = $1",
        [args.org],
      );
    }
    await db.query(
      "INSERT INTO audit_events (org_id, action, target_type, target_id, outcome, metadata) VALUES ($1::uuid, $2, 'organisation', ($1::uuid)::text, 'ok', $3::jsonb)",
      [args.org, decision.action, JSON.stringify(decision.metadata)],
    );
    await db.query("COMMIT");
    return { ok: true, lines: [...lines, "Done. It is on record in the workspace's Activity."] };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

export async function handler(event: unknown): Promise<HousePlanAnswer> {
  const request = readRequest(event);
  if ("error" in request) return { ok: false, lines: [], reason: request.error };
  const client = await connectAsOwner();
  try {
    const answer = "list" in request ? await list(client) : await change(client, request);
    // The workspace's id and what was done; no name of a workspace or a person.
    if (!("list" in request)) console.log(JSON.stringify({ event: "house_plan", org: request.org, remove: request.remove, apply: request.apply, ok: answer.ok }));
    return answer;
  } finally {
    await client.end();
  }
}
