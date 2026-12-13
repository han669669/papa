import { describe, expect, it } from "vitest";
import { parseArgs, request } from "./house-plan.mjs";

const ORG = "3f1c2a9e-0b1d-4c7e-9a55-0d6f2b8e4c11";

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

describe("the house plan script asks the function", () => {
  it("sends the options and nothing else", () => {
    expect(request(parseArgs(["--list"]).args)).toEqual({ list: true });
    expect(request(parseArgs(["--org", ORG, "--plan", "team", "--brands", "7", "--name", "a11 Studio", "--apply"]).args)).toEqual({
      apply: true,
      remove: false,
      org: ORG,
      plan: "team",
      brands: 7,
      name: "a11 Studio",
    });
  });
});
