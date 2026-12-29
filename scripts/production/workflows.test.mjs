// The two production workflows and the rest of the workflows, read as files.
import { readFileSync, readdirSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { PARTS, ROLLBACK_PARTS } from "./guards.mjs";

const folder = new URL("../../.github/workflows/", import.meta.url);
const text = (file) => readFileSync(new URL(file, folder), "utf8");
const FILES = { "production-release.yml": "release", "production-rollback.yml": "rollback" };

describe.each(Object.entries(FILES))("%s", (file, last) => {
  const flow = load(text(file));
  const jobs = Object.entries(flow.jobs);
  const step = (job, id) => flow.jobs[job].steps.find((one) => one.id === id);

  it("starts only by hand", () => expect(Object.keys(flow.on)).toEqual(["workflow_dispatch"]));
  it("never runs beside another production run", () => expect(flow.concurrency).toEqual({ group: "papa-production", "cancel-in-progress": false }));
  it("goes check, preview, approval, in that order", () => {
    expect(jobs.map(([name, { needs, environment }]) => [name, needs, environment])).toEqual([["check", undefined, undefined], ["preview", "check", "production-preview"], [last, "preview", "production"]]);
    // A job that ignores a failed job before it would pass the gate.
    expect(jobs.every(([, job]) => job.if === undefined && job["continue-on-error"] === undefined)).toBe(true);
  });
  it("gives no write right, and no AWS identity to the first job", () => {
    expect(flow.permissions).toEqual({});
    for (const [name, { permissions }] of jobs) {
      expect(Object.entries(permissions).filter(([, right]) => right === "write").map(([right]) => right)).toEqual(name === "check" ? [] : ["id-token"]);
    }
    expect(JSON.stringify(flow.jobs.check)).not.toMatch(/secrets\.|aws-actions/);
  });
  it("puts no input into a command", () => {
    for (const { run } of jobs.flatMap(([, { steps }]) => steps)) expect(run ?? "").not.toContain("${{");
  });
  it("uses only actions at a fixed commit, no cache, and no install scripts", () => {
    for (const { uses, with: given, run } of jobs.flatMap(([, { steps }]) => steps)) {
      if (uses) expect(uses).toMatch(/^(?:actions\/(?:checkout|setup-node)|aws-actions\/configure-aws-credentials)@[0-9a-f]{40}$/);
      if (uses?.startsWith("actions/checkout")) expect(given).toEqual({ "fetch-depth": 0, "persist-credentials": false });
      if (uses?.startsWith("actions/setup-node")) expect(given["package-manager-cache"]).toBe(false);
      if (uses?.startsWith("aws-actions")) expect(given).toMatchObject({ "aws-region": "ap-southeast-2", "mask-aws-account-id": true, "unset-current-credentials": true });
      if (run) expect(run).toMatch(/^(?:npm ci --ignore-scripts|node scripts\/production\/release\.mjs (?:check|preview|begin|database|stack|websites|verify|finish))$/);
    }
  });
  it("holds no long-lived key", () => expect(text(file)).not.toMatch(/AWS_ACCESS_KEY|SECRET_ACCESS|aws-access-key-id|aws-secret-access-key|--delete|s3 sync|cdk deploy/i));
  it("uses the preview role to preview and the deploy role after the approval", () => {
    const roles = (job) => flow.jobs[job].steps.map((one) => one.with?.["role-to-assume"]).filter(Boolean).map((role) => /PAPA_PROD_(\w+)_ROLE/.exec(role)[1]);
    expect(new Set(roles("preview"))).toEqual(new Set(["PREVIEW"]));
    expect(new Set(roles(last))).toEqual(new Set(last === "release" ? ["DEPLOY", "MIGRATE"] : ["DEPLOY"]));
  });
  it("checks the approval first and always writes the result", () => {
    const runs = flow.jobs[last].steps.map(({ run }) => run?.match(/release\.mjs (\w+)/)?.[1]).filter(Boolean);
    expect(runs).toEqual(last === "release" ? ["begin", "database", "stack", "websites", "verify", "finish"] : ["begin", "websites", "stack", "verify", "finish"]);
    expect(flow.jobs[last].steps.at(-1).if).toBe("always() && steps.begin.outcome == 'success'");
    // No other step runs after a failure.
    expect(flow.jobs[last].steps.filter((one) => /always|failure|cancelled/.test(one.if ?? "")).length).toBe(2);
  });
  it("offers the scopes that the command knows, and runs the right parts for each", () => {
    const known = last === "release" ? PARTS : ROLLBACK_PARTS;
    const { options } = flow.on.workflow_dispatch.inputs.scope;
    expect([...options].sort()).toEqual(Object.keys(known).sort());
    const runs = (condition, scope) => condition.split(" || ").some((part) => {
      const [, inside] = /^contains\(inputs\.scope, '(.+)'\)$/.exec(part) ?? [];
      const [, sign, value] = /^inputs\.scope (==|!=) '(.+)'$/.exec(part) ?? [];
      if (!inside && !sign) throw new Error(`unknown condition ${part}`);
      return inside ? scope.includes(inside) : (scope === value) === (sign === "==");
    });
    for (const scope of options) for (const part of ["database", "stack", "websites"]) {
      const one = step(last, part);
      expect(Boolean(one) && runs(one.if, scope), `${scope} ${part}`).toBe(known[scope].includes(part));
    }
  });
});

it("no other workflow names a production environment, role or bucket", () => {
  for (const file of readdirSync(folder).filter((name) => !Object.hasOwn(FILES, name))) expect(text(file), file).not.toMatch(/environment:\s*production|PAPA_PROD_|PapaProdStack|papa-production/);
});
it("a pull request from outside starts nothing with rights", () => {
  for (const file of readdirSync(folder)) expect(text(file), file).not.toMatch(/pull_request_target/);
});
