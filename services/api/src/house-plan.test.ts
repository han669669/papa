import { describe, expect, it } from "vitest";
import { change, decide, list, readRequest, type HousePlanDb, type HousePlanRequest, type HousePlanState } from "./house-plan.js";

const ORG = "3f1c2a9e-0b1d-4c7e-9a55-0d6f2b8e4c11";
const org = { name: "a11 Studio", status: "active" };
const give = (over: Partial<HousePlanRequest> = {}): HousePlanRequest => ({ apply: true, remove: false, org: ORG, plan: "team", brands: null, name: "a11 Studio", ...over });
const state = (over: Partial<HousePlanState> = {}): HousePlanState => ({ org, billing: null, checkoutExpiresAt: null, house: null, ...over });

describe("the house plan function decides", () => {
  it("gives a plan to an active workspace with no plan at Stripe, and names it for Activity", () => {
    expect(decide(give({ brands: 12 }), state())).toEqual({ ok: true, action: "billing.house_plan_set", metadata: { by: "Papa.", plan: "team", brandLimit: 12 } });
  });

  it("refuses a workspace that is not there, is closed, or has another name", () => {
    expect(decide(give(), state({ org: null })).ok).toBe(false);
    expect(decide(give(), state({ org: { ...org, status: "closed" } })).ok).toBe(false);
    expect(decide(give({ name: "a11 studio" }), state()).ok).toBe(false);
  });

  it.each(["trialing", "active", "past_due", "unpaid", "incomplete", "paused"])("refuses a workspace that Stripe still charges (%s)", (status) => {
    expect(decide(give(), state({ billing: { plan: "solo", status } })).ok).toBe(false);
  });

  it.each(["canceled", "incomplete_expired"])("gives a plan after the plan at Stripe ended (%s)", (status) => {
    expect(decide(give(), state({ billing: { plan: "solo", status } })).ok).toBe(true);
  });

  it("refuses while a Checkout is open, and not after it ended", () => {
    const now = Date.parse("2026-12-09T10:00:00Z");
    expect(decide(give(), state({ checkoutExpiresAt: "2026-12-09T11:00:00Z" }), now).ok).toBe(false);
    expect(decide(give(), state({ checkoutExpiresAt: "2026-12-09T09:00:00Z" }), now).ok).toBe(true);
  });

  it("changes a free plan, and refuses the same one again so Activity gets no empty line", () => {
    const house = { plan: "team", brandLimit: null };
    expect(decide(give(), state({ house })).ok).toBe(false);
    expect(decide(give({ plan: "agency" }), state({ house })).ok).toBe(true);
    expect(decide(give({ brands: 20 }), state({ house })).ok).toBe(true);
  });

  it("takes a free plan away only where there is one, and says what it was", () => {
    const remove = give({ remove: true, plan: null });
    expect(decide(remove, state()).ok).toBe(false);
    expect(decide(remove, state({ house: { plan: "agency", brandLimit: 40 } }))).toEqual({
      ok: true,
      action: "billing.house_plan_removed",
      metadata: { by: "Papa.", plan: "agency", brandLimit: 40 },
    });
  });
});

describe("the house plan function reads its request", () => {
  it("takes a list, a plan and a removal", () => {
    expect(readRequest({ list: true })).toEqual({ list: true });
    expect(readRequest({ org: ORG, plan: "agency", brands: 40, name: "a11 Studio", apply: true })).toEqual(give({ plan: "agency", brands: 40 }));
    expect(readRequest({ org: ORG, remove: true })).toEqual({ apply: false, remove: true, org: ORG, plan: null, brands: null, name: null });
  });

  it.each([
    [null],
    ["list"],
    [{ list: true, apply: true }],
    [{ org: "not-an-id", plan: "team" }],
    [{ org: `${ORG}' OR '1'='1`, plan: "team" }],
    [{ org: ORG }],
    [{ org: ORG, plan: "scale" }],
    [{ org: ORG, plan: "team", brands: 0 }],
    [{ org: ORG, plan: "team", brands: 1.5 }],
    [{ org: ORG, plan: "team", brands: "7" }],
    [{ org: ORG, plan: "team", all: true }],
    [{ org: ORG, remove: true, plan: "team" }],
    [{ org: ORG, plan: "team", apply: true }],
    [{ org: ORG, plan: "team", name: "" }],
    [{ org: ORG, plan: "team", apply: "false" }],
    [{ org: ORG, remove: "true" }],
    [{ org: ORG, plan: "team", remove: 1 }],
  ])("refuses %j", (event) => {
    expect("error" in readRequest(event)).toBe(true);
  });
});

const OTHER = "9a2b7c1d-4e5f-4a6b-8c7d-1e2f3a4b5c6d";

/**
 * A database that answers by the first words of a statement and by the workspace the statement names, as the
 * row rules do: a row is seen only under the id that `set_config` gave and that the statement asks for.
 */
function fake(rows: Record<string, Record<string, Array<Record<string, unknown>>>>) {
  const asked: Array<{ sql: string; params?: unknown[] }> = [];
  let setting: unknown = null;
  const db: HousePlanDb = {
    async query(sql, params) {
      asked.push({ sql, params });
      if (sql === "BEGIN" || sql === "ROLLBACK" || sql === "COMMIT") {
        setting = null;
        return { rows: [] };
      }
      if (sql.startsWith("SELECT set_config")) {
        setting = params?.[0];
        return { rows: [] };
      }
      const key = Object.keys(rows).find((start) => sql.startsWith(start));
      if (!key) return { rows: [] };
      if (rows[key]!["*"]) return { rows: rows[key]!["*"]! };
      const id = String(params?.[0]);
      return { rows: id === setting ? (rows[key]![id] ?? []) : [] };
    },
  };
  return { db, asked, wrote: () => asked.filter((q) => /^(INSERT|UPDATE|DELETE)/.test(q.sql)) };
}
const found = { "SELECT name, status FROM organisations": { [ORG]: [org] }, "SELECT count": { [ORG]: [{ n: 2 }] } };

describe("the house plan function changes one workspace", () => {
  it("gives a plan in one transaction, under the workspace's id, with a line in Activity", async () => {
    const f = fake(found);
    expect(await change(f.db, give({ brands: 7 }))).toEqual({
      ok: true,
      lines: ['"a11 Studio" (2 people) gets the free team plan, with 7 brands.', "Done. It is on record in the workspace's Activity."],
    });
    expect(f.asked[0]!.sql).toBe("BEGIN");
    expect(f.asked[1]).toEqual({ sql: "SELECT set_config('app.org_id', $1, true)", params: [ORG] });
    const wrote = f.wrote();
    expect(wrote.map((q) => q.sql.split(" ").slice(0, 3).join(" "))).toEqual(["INSERT INTO org_house_plan", "UPDATE org_billing SET", "INSERT INTO audit_events"]);
    expect(wrote[0]!.params).toEqual([ORG, "team", 7]);
    expect(wrote[1]!.sql).toMatch(/WHERE org_id = \$1$/);
    expect(wrote[1]!.params).toEqual([ORG]);
    expect(wrote[2]!.params).toEqual([ORG, "billing.house_plan_set", JSON.stringify({ by: "Papa.", plan: "team", brandLimit: 7 })]);
    // Every statement that names a workspace names this one.
    expect(f.asked.filter((q) => q.params).every((q) => q.params![0] === ORG)).toBe(true);
    expect(f.asked.at(-1)!.sql).toBe("COMMIT");
  });

  it("finds no workspace under another id, and writes nothing", async () => {
    const f = fake(found);
    expect(await change(f.db, give({ org: OTHER }))).toEqual({ ok: false, lines: [], reason: "No workspace has this id." });
    expect(f.wrote()).toEqual([]);
  });

  it("writes nothing in a dry run, and nothing when a rule says no", async () => {
    const dry = fake(found);
    expect((await change(dry.db, give({ apply: false }))).lines.at(-1)).toMatch(/^Dry run/);
    expect(dry.wrote()).toEqual([]);
    expect(dry.asked.at(-1)!.sql).toBe("ROLLBACK");
    const other = fake(found);
    expect(await change(other.db, give({ name: "Other" }))).toEqual({ ok: false, lines: [], reason: 'The name does not match. This workspace is "a11 Studio".' });
    expect(other.wrote()).toEqual([]);
    expect(other.asked.at(-1)!.sql).toBe("ROLLBACK");
  });

  it("ends the plan's row of this workspace on a removal and keeps it", async () => {
    const f = fake({ ...found, "SELECT plan, brand_limit FROM org_house_plan": { [ORG]: [{ plan: "team", brand_limit: null }] } });
    expect((await change(f.db, give({ remove: true, plan: null }))).ok).toBe(true);
    const wrote = f.wrote();
    expect(wrote[0]).toEqual({ sql: "UPDATE org_house_plan SET ended_at = now() WHERE org_id = $1", params: [ORG] });
    expect(wrote[1]!.params).toEqual([ORG, "billing.house_plan_removed", JSON.stringify({ by: "Papa.", plan: "team", brandLimit: null })]);
    expect(wrote).toHaveLength(2);
  });

  it("rolls back and throws when the database fails", async () => {
    const f = fake(found);
    const db: HousePlanDb = { query: async (sql, params) => (sql.startsWith("INSERT INTO audit_events") ? Promise.reject(new Error("down")) : f.db.query(sql, params)) };
    await expect(change(db, give())).rejects.toThrow("down");
    expect(f.asked.at(-1)!.sql).toBe("ROLLBACK");
  });
});

describe("the house plan function lists", () => {
  it("reads each workspace under its own id, asks only for a plan that has not ended, and counts", async () => {
    const f = fake({
      "SELECT id::text": { "*": [{ id: ORG, name: "a11 Studio" }, { id: OTHER, name: "Other" }] },
      "SELECT plan, brand_limit, to_char": { [ORG]: [{ plan: "solo", brand_limit: null, since: "2026-12-10" }] },
    });
    const answer = await list(f.db);
    expect(answer.lines).toEqual([`${ORG}  solo  the plan's own number of brands  since 2026-12-10  "a11 Studio"`, "1 of 2 workspaces have a free plan."]);
    const plans = f.asked.filter((q) => q.sql.startsWith("SELECT plan, brand_limit"));
    expect(plans.map((q) => q.params)).toEqual([[ORG], [OTHER]]);
    expect(plans.every((q) => /WHERE org_id = \$1 AND ended_at IS NULL$/.test(q.sql))).toBe(true);
    expect(f.asked.filter((q) => q.sql.startsWith("SELECT set_config")).map((q) => q.params)).toEqual([[ORG], [OTHER]]);
  });
});
