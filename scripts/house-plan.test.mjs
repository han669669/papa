import { describe, expect, it } from "vitest";
import { decide, parseArgs } from "./house-plan.mjs";

const ORG = "3f1c2a9e-0b1d-4c7e-9a55-0d6f2b8e4c11";
const org = { name: "a11 Studio", status: "active" };
const give = (over = {}) => ({ apply: true, remove: false, list: false, org: ORG, plan: "team", brands: null, name: "a11 Studio", ...over });
const state = (over = {}) => ({ org, billing: null, checkoutExpiresAt: null, house: null, ...over });

describe("the house plan script reads its command line", () => {
  it("takes a workspace, a plan and a number of brands", () => {
    expect(parseArgs(["--org", ORG, "--plan", "agency", "--brands", "40"])).toEqual({
      ok: true,
      args: { apply: false, remove: false, list: false, org: ORG, plan: "agency", brands: 40, name: null },
    });
  });

  it.each([
    [["--org", ORG, "--plan", "scale"]],
    [["--org", ORG]],
    [["--org", "not-an-id", "--plan", "team"]],
    [["--org", `${ORG}' OR '1'='1`, "--plan", "team"]],
    [["--plan", "team"]],
    [["--org", ORG, "--plan", "team", "--brands", "0"]],
    [["--org", ORG, "--plan", "team", "--brands", "-3"]],
    [["--org", ORG, "--plan", "team", "--brands", "1e3"]],
    [["--org", ORG, "--plan", "team", "--org", ORG]],
    [["--org", ORG, "--plan", "team", "--all"]],
    [["--org", ORG, "--plan"]],
    [["--org", ORG, "--remove", "--plan", "team"]],
    [["--list", "--apply"]],
  ])("refuses %j", (argv) => {
    expect(parseArgs(argv).ok).toBe(false);
  });

  it("writes only with --apply and the name of the workspace", () => {
    expect(parseArgs(["--org", ORG, "--plan", "team", "--apply"]).ok).toBe(false);
    expect(parseArgs(["--org", ORG, "--remove", "--apply"]).ok).toBe(false);
    expect(parseArgs(["--org", ORG, "--plan", "team", "--apply", "--name", "a11 Studio"]).ok).toBe(true);
  });
});

describe("the house plan script decides", () => {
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
