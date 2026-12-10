#!/usr/bin/env node
// Gives one workspace Papa.'s free "house" plan, or takes it away. For the owner of Papa. only: his own
// workspaces, test accounts, and a customer who pays by contact.
// Run (AWS access to the stack is needed; the app has no way to do this):
//   node scripts/house-plan.mjs --list
//   node scripts/house-plan.mjs --org <id> --plan team [--brands 12]                   (dry run: prints what it would do)
//   node scripts/house-plan.mjs --org <id> --plan team --name "<workspace name>" --apply
//   node scripts/house-plan.mjs --org <id> --remove --name "<workspace name>" --apply
// It signs in as the database owner with a short AWS sign-in token. The app's own database user can only read
// the table (migration 0024), so no route, AI app or stolen session can give a plan.
// a11-dev only. The go-live pull request adds production, with the owner's written yes.
/* global setTimeout */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const STACK = "PapaDevStack";
const REGION = "ap-southeast-2";
const PLANS = ["solo", "team", "agency"];
const ENDED = ["canceled", "incomplete_expired"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Reads the command line. Anything it does not know is refused: a typing mistake never becomes a default. */
export function parseArgs(argv) {
  const args = { apply: false, remove: false, list: false, org: null, plan: null, brands: null, name: null };
  const fail = (reason) => ({ ok: false, reason });
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--apply" || flag === "--remove" || flag === "--list") {
      args[flag.slice(2)] = true;
      continue;
    }
    if (!["--org", "--plan", "--brands", "--name"].includes(flag)) return fail(`Unknown option: ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) return fail(`${flag} needs a value.`);
    if (args[flag.slice(2)] !== null) return fail(`${flag} is given twice.`);
    args[flag.slice(2)] = value;
    i += 1;
  }
  if (args.list) {
    if (argv.length !== 1) return fail("--list takes no other option.");
    return { ok: true, args };
  }
  if (!args.org || !UUID.test(args.org)) return fail("--org is the id of one workspace.");
  if (args.remove) {
    if (args.plan || args.brands) return fail("--remove takes no plan and no number of brands.");
  } else {
    if (!PLANS.includes(args.plan)) return fail("--plan is solo, team or agency.");
    if (args.brands !== null) {
      if (!/^[1-9]\d{0,3}$/.test(args.brands)) return fail("--brands is a whole number from 1 to 9999.");
      args.brands = Number(args.brands);
    }
  }
  if (args.apply && !args.name) return fail("--apply needs --name, the exact name of the workspace, so a wrong id changes nothing.");
  return { ok: true, args };
}

/**
 * What to do for one workspace, from what the database holds. It never writes when a rule says no:
 * - the workspace is there, is active, and its name is the one that was typed;
 * - it has no plan that Stripe still charges, and no Checkout that is still open.
 */
export function decide(args, state, now = Date.now()) {
  const refuse = (reason) => ({ ok: false, reason });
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

const aws = (...args) => execFileSync("aws", [...args, "--region", REGION, "--output", "text"], { encoding: "utf8" }).trim();

async function connect() {
  const { default: pg } = await import("pg");
  const arn = aws("cloudformation", "describe-stacks", "--stack-name", STACK, "--query", "Stacks[0].Outputs[?OutputKey=='DbClusterArn'].OutputValue");
  const host = aws("rds", "describe-db-clusters", "--db-cluster-identifier", arn.split(":").pop(), "--query", "DBClusters[0].Endpoint");
  const password = aws("rds", "generate-db-auth-token", "--hostname", host, "--port", "5432", "--username", "postgres");
  // The cluster pauses when idle: the first sign-in can fail while it resumes.
  for (let attempt = 1; ; attempt += 1) {
    const client = new pg.Client({ host, port: 5432, user: "postgres", database: "papa", password, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15_000 });
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (attempt >= 5) throw err;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
  }
}

async function list(db) {
  // The table has row rules for the owner too, so each workspace is read under its own id.
  const { rows: orgs } = await db.query("SELECT id::text, name FROM organisations ORDER BY created_at");
  let found = 0;
  for (const org of orgs) {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.org_id', $1, true)", [org.id]);
    const { rows } = await db.query("SELECT plan, brand_limit, set_at FROM org_house_plan WHERE org_id = $1 AND ended_at IS NULL", [org.id]);
    await db.query("COMMIT");
    if (!rows[0]) continue;
    found += 1;
    console.log(`${org.id}  ${rows[0].plan}  ${rows[0].brand_limit ?? "the plan's own number of"} brands  since ${rows[0].set_at.toISOString().slice(0, 10)}  "${org.name}"`);
  }
  console.log(`${found} of ${orgs.length} workspaces have a free plan.`);
}

/** One transaction: the lock that a purchase and Stripe's messages take, the checks, the plan, the line in Activity. */
async function change(db, args) {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('app.org_id', $1, true)", [args.org]);
    const one = async (sql) => (await db.query(sql, [args.org])).rows[0] ?? null;
    const org = await one("SELECT name, status FROM organisations WHERE id = $1 FOR UPDATE");
    const billing = await one("SELECT plan, status FROM org_billing WHERE org_id = $1");
    const setup = await one("SELECT checkout_expires_at FROM org_billing_setup WHERE org_id = $1 AND checkout_session_id IS NOT NULL");
    const house = await one("SELECT plan, brand_limit FROM org_house_plan WHERE org_id = $1 AND ended_at IS NULL");
    const people = await one("SELECT count(*)::int AS n FROM org_memberships WHERE org_id = $1 AND status = 'active'");
    const decision = decide(args, {
      org,
      billing,
      checkoutExpiresAt: setup?.checkout_expires_at ?? null,
      house: house ? { plan: house.plan, brandLimit: house.brand_limit } : null,
    });
    if (!decision.ok) {
      await db.query("ROLLBACK");
      return decision;
    }
    const words = args.remove ? "loses its free plan" : `gets the free ${args.plan} plan, with ${args.brands ?? "the plan's own number of"} brands`;
    const n = people?.n ?? 0;
    console.log(`"${org.name}" (${n} ${n === 1 ? "person" : "people"}) ${words}.`);
    if (!args.apply) {
      await db.query("ROLLBACK");
      console.log("Dry run: nothing changed. Add --name and --apply to do it.");
      return decision;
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
    console.log("Done. It is on record in the workspace's Activity.");
    return decision;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(parsed.reason);
    process.exit(2);
  }
  const db = await connect();
  try {
    if (parsed.args.list) return await list(db);
    const decision = await change(db, parsed.args);
    if (!decision.ok) {
      console.error(`Refused: ${decision.reason}`);
      process.exitCode = 1;
    }
  } finally {
    await db.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
