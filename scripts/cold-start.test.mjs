import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ENGINES, EXIT_CODES, judge, reader, sleepNow, targetFrom, waitForPause, waitForWake } from "./cold-start.mjs";

const recorded = JSON.parse(readFileSync(new URL("fixtures/cold-start-2026-12-27.json", import.meta.url), "utf8"));
const arn = (cluster, account = "ACCOUNT", region = "ap-southeast-2") => `arn:aws:rds:${region}:${account}:cluster:${cluster}`;
const DEV = targetFrom(arn("papa-dev-db"), "ACCOUNT");
const t = (time) => Date.parse(`2026-12-27T${time}Z`);

/** Answers like AWS did: by source type, by cluster and by time. `lateBy` holds a record back for that long. */
function fakeAws({ now = () => Infinity, lateBy = 0, answers = recorded } = {}) {
  const asked = [];
  const aws = async (...args) => {
    asked.push(args);
    const of = (flag) => args[args.indexOf(flag) + 1];
    const inTime = (at) => Date.parse(at) >= Date.parse(of("--start-time")) && Date.parse(at) <= Date.parse(of("--end-time")) && Date.parse(at) + lateBy <= now();
    if (args[1] === "describe-events") {
      const id = args.includes("--source-identifier") ? of("--source-identifier") : null;
      return { Events: answers.events[of("--source-type")].filter((e) => (!id || e.SourceIdentifier === id) && inTime(e.Date)) };
    }
    return { Datapoints: answers.capacity[of("--dimensions").split("Value=")[1]].filter((p) => inTime(p.Timestamp)).reverse() };
  };
  return { aws, asked };
}
const records = (to) => reader(fakeAws().aws, DEV)(t("02:30:00"), to);
const recordedRun = async (name, change = {}) => ({ target: DEV, expected: ENGINES, ...recorded.runs[name], ...(await records(Date.parse(recorded.runs[name].firstRequestAt) + 90_000)), ...change });
/** A clock that moves only when something waits. */
function fakeClock(start) {
  let at = start;
  return { now: () => at, sleep: async (time) => { at += time; } };
}
const change = (run, engine, to) => run.browsers.map((b) => (b.engine === engine ? { ...b, ...to } : b));

describe("the recorded runs of 27-12-2026", () => {
  it("passes the run that slept: capacity 0 before, a wake message after, three browsers open and signed in", async () => {
    const result = judge(await recordedRun("asleep"));
    expect(result).toMatchObject({ outcome: "passed", database: "asleep" });
    expect(result.reasons.join(" ")).toContain("2026-12-27T04:34:17.697Z");
  });
  it("does not pass the run with an awake database, although every browser opened", async () => {
    expect(judge(await recordedRun("awake"))).toMatchObject({ outcome: "not_cold", database: "awake" });
  });
  it("asks AWS for the messages of the cluster: the question for the instance gets an empty list and no error", async () => {
    const { aws, asked } = fakeAws();
    const seen = await reader(aws, DEV)(t("04:20:00"), t("04:40:00"));
    expect(seen.events.map((e) => e.kind)).toEqual(["pausing", "paused", "resuming", "resumed"]);
    const question = asked.find((args) => args[1] === "describe-events");
    expect(question[question.indexOf("--source-type") + 1]).toBe("db-cluster");
    // The question of the old test, word for word.
    const old = await aws("rds", "describe-events", "--source-type", "db-instance", "--start-time", "2026-12-27T04:20:00Z", "--end-time", "2026-12-27T04:40:00Z");
    expect(old.Events).toEqual([]);
  });
});

describe("a database that is not asleep", () => {
  it("is not a cold start when a wake message came just before the first request", async () => {
    const run = await recordedRun("asleep");
    // Capacity still shows 0 for the whole minutes before. The message alone must be enough.
    run.events = run.events.map((e) => (e.kind === "resuming" ? { ...e, at: "2026-12-27T04:34:05.000Z" } : e));
    expect(judge(run)).toMatchObject({ outcome: "not_cold", database: "awake" });
  });
  it("is not a cold start when the capacity stayed above 0, also when the pause was begun or cancelled", async () => {
    for (const kind of ["pausing", "pause_cancelled", "paused"]) {
      const run = await recordedRun("asleep");
      run.events = run.events.map((e) => (e.kind === "paused" ? { ...e, kind } : e));
      run.capacity = run.capacity.map((p) => ({ ...p, min: Math.max(p.min, 0.5), max: Math.max(p.max, 0.5) }));
      expect(judge(run)).toMatchObject({ outcome: "not_cold", database: "awake" });
    }
  });
  it("never pauses: the wait ends, no browser opens, and the result is not_cold", async () => {
    const clock = fakeClock(t("03:00:00"));
    const awake = { read: async (from, to) => ({ events: [{ at: "2026-12-27T02:52:37.300Z", arn: DEV.arn, kind: "resumed" }], capacity: [{ at: new Date(to - 90_000).toISOString(), arn: DEV.arn, min: 0.5, max: 1.5 }] }) };
    const quiet = await waitForPause({ target: DEV, ...awake, ...clock, limitMs: 20 * 60_000 });
    expect(quiet.state).toBe("awake");
    expect(clock.now()).toBe(t("03:20:00"));
    expect(judge({ target: DEV, waitedForPause: quiet.state, firstRequestAt: null, browsers: [], ...quiet })).toMatchObject({ outcome: "not_cold", database: "awake" });
  });
  it("does not start on two capacity points with a minute missing between them", () => {
    const now = t("04:33:30");
    const events = [{ at: "2026-12-27T04:20:00Z", arn: DEV.arn, kind: "paused" }];
    const at = (...minutes) => minutes.map((m) => ({ at: `2026-12-27T04:${m}:00Z`, arn: DEV.arn, min: 0, max: 0 }));
    expect(sleepNow({ target: DEV, events, capacity: at(31, 32) }, now)).toBe("asleep");
    expect(sleepNow({ target: DEV, events, capacity: at(30, 32) }, now)).toBe("unknown");
    expect(sleepNow({ target: DEV, events, capacity: at(32) }, now)).toBe("unknown");
  });
  it("starts only after the pause that AWS recorded", async () => {
    const clock = fakeClock(t("04:22:07"));
    const quiet = await waitForPause({ target: DEV, read: reader(fakeAws(clock).aws, DEV), ...clock });
    expect(quiet.state).toBe("asleep");
    expect(clock.now()).toBeGreaterThan(t("04:32:59"));
    expect(clock.now()).toBeLessThan(t("04:34:17"));
  });
});

describe("late or missing records", () => {
  it("waits for a late wake message, then passes", async () => {
    const clock = fakeClock(t("04:34:40"));
    const { firstRequestAt, browsers } = recorded.runs.asleep;
    const read = reader(fakeAws({ now: clock.now, lateBy: 5 * 60_000 }).aws, DEV);
    const early = await read(t("03:00:00"), clock.now());
    expect(judge({ target: DEV, firstRequestAt, browsers, ...early }).outcome).toBe("insufficient_evidence");
    const seen = await waitForWake({ target: DEV, read, firstRequestAt, ...clock });
    expect(clock.now()).toBeGreaterThanOrEqual(t("04:39:17"));
    expect(judge({ target: DEV, firstRequestAt, browsers, ...seen }).outcome).toBe("passed");
  });
  it("ends the wait when the records never come, and says that the evidence is not enough", async () => {
    const clock = fakeClock(t("04:34:40"));
    const { firstRequestAt, browsers } = recorded.runs.asleep;
    const seen = await waitForWake({ target: DEV, read: async () => { throw new Error("AWS does not answer"); }, firstRequestAt, ...clock });
    expect(clock.now()).toBe(t("04:44:40"));
    expect(judge({ target: DEV, firstRequestAt, browsers, ...seen })).toMatchObject({ outcome: "insufficient_evidence", database: "unknown" });
  });
  it.each([
    ["no wake message", (r) => ({ events: r.events.filter((e) => !e.kind.startsWith("resum")) }), "asleep"],
    ["no pause message, only the wake of an earlier hour", (r) => ({ events: r.events.filter((e) => !e.kind.startsWith("paus") || e.at < "2026-12-27T04") }), "unknown"],
    ["only capacity from an earlier hour", (r) => ({ events: [], capacity: r.capacity.filter((p) => p.at < "2026-12-27T04:20") }), "unknown"],
    ["no messages at all", () => ({ events: [] }), "unknown"],
    ["no capacity", () => ({ capacity: [] }), "unknown"],
    ["no capacity in the last minute before the request", (r) => ({ capacity: r.capacity.filter((p) => !p.at.includes("T04:33")) }), "unknown"],
    ["one minute missing before that", (r) => ({ capacity: r.capacity.filter((p) => !p.at.includes("T04:32")) }), "unknown"],
    ["no capacity after the wake", (r) => ({ capacity: r.capacity.filter((p) => p.at < "2026-12-27T04:34") }), "asleep"],
    ["a wake message later than the first answer", (r) => ({ events: r.events.map((e) => (e.kind === "resuming" ? { ...e, at: "2026-12-27T04:34:40.000Z" } : e)) }), "asleep"],
    ["one browser not recorded", (r) => ({ browsers: r.browsers.slice(1) }), "asleep"],
    ["no browser recorded", () => ({ browsers: [] }), "asleep"],
    ["the sign-in not checked", (r) => ({ browsers: change(r, "firefox", { signedIn: null }) }), "asleep"],
    ["a browser that never started", (r) => ({ browsers: change(r, "webkit", { opened: null, signedIn: null, reads: [] }) }), "asleep"],
    ["a first request with no readable time", () => ({ firstRequestAt: "soon" }), "unknown"],
    ["a record that names no database", () => ({ target: null }), "unknown"],
  ])("never passes with %s", async (_name, to, database) => {
    const run = await recordedRun("asleep");
    expect(judge({ ...run, ...to(run) })).toMatchObject({ outcome: "insufficient_evidence", database });
  });
  it("does not call the database awake when nobody could see it", async () => {
    const clock = fakeClock(t("04:00:00"));
    const quiet = await waitForPause({ target: DEV, read: async () => { throw new Error("denied"); }, ...clock, limitMs: 60_000 });
    expect(quiet.state).toBe("unknown");
    expect(judge({ target: DEV, waitedForPause: quiet.state, firstRequestAt: null }).outcome).toBe("insufficient_evidence");
  });
});

describe("records of another database", () => {
  it("ignores the production messages that AWS gives for the same minutes", async () => {
    const all = await fakeAws().aws("rds", "describe-events", "--source-type", "db-cluster", "--start-time", "2026-12-27T02:30:00Z", "--end-time", "2026-12-27T05:30:00Z");
    expect(new Set(all.Events.map((e) => e.SourceIdentifier))).toEqual(new Set(["papa-dev-db", "papa-prod-db"]));
    const seen = await reader(async (...args) => (args[1] === "describe-events" ? all : fakeAws().aws(...args)), DEV)(t("03:09:00"), t("03:13:00"));
    // Production paused at 03:09:34 and woke at 03:11:58. The dev database was awake the whole time.
    expect(sleepNow({ target: DEV, ...seen }, t("03:11:00"))).not.toBe("asleep");
    const run = await recordedRun("asleep");
    const foreign = run.events.map((e) => ({ ...e, arn: arn("papa-prod-db") }));
    expect(judge({ ...run, events: foreign }).outcome).toBe("insufficient_evidence");
  });
  it.each([
    ["another cluster", arn("papa-prod-db")],
    ["another account", arn("papa-dev-db", "OTHER")],
    ["another region", arn("papa-dev-db", "ACCOUNT", "us-east-1")],
    ["no source", null],
  ])("does not take the wake message or the capacity of %s", async (_name, from) => {
    const run = await recordedRun("asleep");
    expect(judge({ ...run, events: run.events.map((e) => ({ ...e, arn: from })) }).outcome).toBe("insufficient_evidence");
    expect(judge({ ...run, capacity: run.capacity.map((p) => ({ ...p, arn: from })) }).outcome).toBe("insufficient_evidence");
  });
  it("refuses a database outside the signed-in account", () => {
    expect(() => targetFrom(arn("papa-dev-db"), "OTHER")).toThrow("not in the AWS account");
    expect(() => targetFrom(undefined, "ACCOUNT")).toThrow("does not name");
  });
});

describe("the app after the wake", () => {
  it("fails when the database woke but the workspace did not open", async () => {
    const run = await recordedRun("asleep");
    const result = judge({ ...run, browsers: change(run, "chromium", { opened: false, fault: "Timeout 90000ms exceeded" }) });
    expect(result).toMatchObject({ outcome: "failed", database: "asleep" });
    expect(result.reasons[0]).toBe("chromium: the workspace did not open (Timeout 90000ms exceeded)");
  });
  it("fails when the page broke before it asked the API for anything", async () => {
    const run = await recordedRun("asleep");
    const browsers = run.browsers.map((b) => ({ ...b, opened: false, reads: [] }));
    expect(judge({ ...run, browsers, waitedForPause: "asleep", firstRequestAt: null })).toMatchObject({ outcome: "failed", database: "unknown" });
  });
  it("fails when a person lost the sign-in, also when the page opened", async () => {
    const run = await recordedRun("asleep");
    expect(judge({ ...run, browsers: change(run, "firefox", { signedIn: false }) })).toMatchObject({ outcome: "failed", reasons: expect.arrayContaining(["firefox: the sign-in was lost"]) });
    const refused = change(run, "webkit", { opened: false, reads: [{ status: 401, at: "2026-12-27T04:34:30Z" }] });
    expect(judge({ ...run, browsers: refused })).toMatchObject({ outcome: "failed", reasons: expect.arrayContaining(["webkit: the sign-in was lost (401)"]) });
  });
  it("still tells an app fault when the database was awake or not seen", async () => {
    const run = await recordedRun("awake");
    const browsers = change(run, "webkit", { opened: false });
    expect(judge({ ...run, browsers })).toMatchObject({ outcome: "failed", database: "awake" });
    expect(judge({ ...run, browsers, events: [], capacity: [] })).toMatchObject({ outcome: "failed", database: "unknown" });
  });
});

describe("the command", () => {
  const script = new URL("e2e-cold-start.mjs", import.meta.url).pathname;
  it("judges a saved record again and gives each outcome its own exit code", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "papa-cold-"));
    try {
      const file = path.join(folder, "report.json");
      const run = await recordedRun("asleep");
      const cases = { passed: run, failed: { ...run, browsers: change(run, "webkit", { opened: false }) }, not_cold: await recordedRun("awake"), insufficient_evidence: { ...run, events: [] } };
      for (const [outcome, evidence] of Object.entries(cases)) {
        writeFileSync(file, JSON.stringify({ evidence }));
        const done = spawnSync(process.execPath, [script, "--replay", file], { encoding: "utf8" });
        expect(done.stdout).toContain(`${outcome.toUpperCase()}: `);
        expect(done.status).toBe(EXIT_CODES[outcome]);
      }
      expect(new Set(Object.values(EXIT_CODES)).size).toBe(4);
    } finally {
      rmSync(folder, { recursive: true });
    }
  }, 30_000);
  it("does not start a live run by accident, and never on production", () => {
    const start = (env) => spawnSync(process.execPath, [script], { encoding: "utf8", env: { PATH: "/nonexistent", ...env } }).stderr;
    expect(start({ PAPA_E2E_STACK: "PapaProdStack", PAPA_E2E_COLD_START: "yes" })).toContain("PapaDevStack only");
    expect(start({})).toContain("PAPA_E2E_COLD_START=yes");
  });
});
