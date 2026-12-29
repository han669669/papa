// The two production workflows and the rest of the workflows, read as files.
import { readFileSync, readdirSync } from "node:fs";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { PARTS, ROLLBACK_PARTS } from "./guards.mjs";

const folder = new URL("../../.github/workflows/", import.meta.url);
const text = (file) => readFileSync(new URL(file, folder), "utf8");
const FILES = { "production-release-run.yml": "release", "production-rollback-run.yml": "rollback" };
const CALLERS = { "production-release.yml": "production-release-run.yml", "production-rollback.yml": "production-rollback-run.yml", "live-test.yml": "live-test-run.yml" };

describe.each(Object.entries(FILES))("%s", (file, last) => {
  const flow = load(text(file));
  const jobs = Object.entries(flow.jobs);
  const step = (job, id) => flow.jobs[job].steps.find((one) => one.id === id);

  it("cannot start by itself", () => expect(Object.keys(flow.on)).toEqual(["workflow_call"]));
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
    const { options } = load(text(`production-${last}.yml`)).on.workflow_dispatch.inputs.scope;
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

describe.each(Object.entries(CALLERS))("%s", (file, called) => {
  const flow = load(text(file));
  const other = load(text(called));
  it("starts only by hand", () => expect(Object.keys(flow.on)).toEqual(["workflow_dispatch"]));
  // GitHub drops the older of two waiting runs. A release that waits for its approval must never hold or drop a rollback.
  it("puts no production run in a queue", () => { for (const one of [flow, other]) expect(JSON.stringify(one).includes('"concurrency"')).toBe(called === "live-test-run.yml" && one === other); });
  it("has one job, which calls the file that the AWS roles trust and does nothing else", () => {
    expect(Object.keys(flow.jobs)).toEqual(["run"]);
    expect(flow.jobs.run.uses).toBe(`./.github/workflows/${called}`);
    expect(Object.keys(flow.jobs.run).sort()).toEqual(["name", "permissions", "secrets", "uses", "with"]);
  });
  it("passes every input and every secret by name, and no other", () => {
    const same = (kind, given) => {
      const names = Object.keys(other.on.workflow_call[kind]).sort();
      expect(Object.keys(given).sort()).toEqual(names);
      for (const name of names) expect(given[name]).toBe(`\${{ ${kind}.${name} }}`);
    };
    same("inputs", flow.jobs.run.with);
    same("secrets", flow.jobs.run.secrets);
    expect(Object.keys(flow.on.workflow_dispatch.inputs).sort()).toEqual(Object.keys(other.on.workflow_call.inputs).sort());
    for (const [, name] of text(called).matchAll(/secrets\.(\w+)/g)) expect(Object.keys(other.on.workflow_call.secrets)).toContain(name);
  });
  it("allows exactly what the jobs ask for", () => {
    const most = {};
    for (const { permissions } of Object.values(other.jobs)) for (const [right, level] of Object.entries(permissions)) if (most[right] !== "write") most[right] = level;
    expect(flow.jobs.run.permissions).toEqual(most);
    expect(flow.permissions).toEqual({});
  });
});

describe("live-test-run.yml", () => {
  const flow = load(text("live-test-run.yml"));
  const { test: job } = flow.jobs;
  it("cannot start by itself, and waits for its own environment", () => {
    expect(Object.keys(flow.on)).toEqual(["workflow_call"]);
    expect(Object.keys(flow.jobs)).toEqual(["test"]);
    expect(job.environment).toBe("live-test");
  });
  it("signs only after a good test, and never goes on after a fault", () => {
    const order = job.steps.map(({ uses, run }) => (run ?? uses).split("@")[0]);
    expect(order.slice(-3)).toEqual(['node scripts/production/live-test.mjs "$EVIDENCE"', "actions/attest", "actions/upload-artifact"]);
    expect(job.steps.every((one) => one.if === undefined && one["continue-on-error"] === undefined)).toBe(true);
  });
  it("has fixed actions, no input in a command, and no name of production", () => {
    for (const { uses, run } of job.steps) { if (uses) expect(uses).toMatch(/@[0-9a-f]{40}$/); expect(run ?? "").not.toContain("${{"); }
    expect(text("live-test-run.yml")).not.toMatch(/PAPA_PROD_|PapaProdStack|environment: production/);
  });
});

it("nothing starts the live test or a production run by itself", () => {
  for (const file of readdirSync(folder).filter((name) => !Object.hasOwn(CALLERS, name))) expect(text(file), file).not.toMatch(/(?:live-test|production-\w+)(?:-run)?\.yml|PAPA_E2E_IMAGES/);
});
it("no other workflow names a production environment, role or bucket", () => {
  for (const file of readdirSync(folder).filter((name) => !Object.hasOwn(FILES, name) && !Object.hasOwn(CALLERS, name))) expect(text(file), file).not.toMatch(/environment:\s*production|PAPA_PROD_|PapaProdStack|papa-production/);
});
it("a pull request from outside starts nothing with rights", () => {
  for (const file of readdirSync(folder)) expect(text(file), file).not.toMatch(/pull_request_target/);
});
