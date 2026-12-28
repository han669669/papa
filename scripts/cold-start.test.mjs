import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { ENGINES, EXIT_CODES, RECOVERY_MS, judge, reader, sleepNow, targetFrom, waitForPause, waitForWake } from "./cold-start.mjs";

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
const recordedRun = async (name, change = {}) => ({ target: DEV, ...recorded.runs[name], ...(await records(Date.parse(recorded.runs[name].firstRequestAt) + 90_000)), ...change });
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

/** Changes the answers of every browser, or of one. */
const reads = (run, to, only) => run.browsers.map((b) => (only && b.engine !== only ? b : { ...b, reads: b.reads.map((r) => ({ ...r, ...to })) }));
const without = ({ at: _at, ...rest }) => rest;
const untimed = (run, only) => run.browsers.map((b) => (only && b.engine !== only ? b : { ...b, reads: b.reads.map(without) }));
const wakeAt = (run, at) => run.events.map((e) => (e.kind === "resuming" && e.at.startsWith("2026-12-27T04:34") ? { ...e, at } : e));
const capacityAt = (at) => ({ at, arn: DEV.arn, min: 1, max: 2 });
const beforeWake = (run) => run.capacity.filter((p) => p.at < "2026-12-27T04:34");
const twin = (run, to = {}) => [...run.browsers, { ...run.browsers.find((b) => b.engine === "chromium"), ...to }];

// Every changed record of the 04:34 run, with the outcome it must get. None may pass.
const CHANGED = [
  // Times
  ["no time on any answer", (r) => ({ browsers: untimed(r) })],
  ["no readable time on any answer", (r) => ({ browsers: reads(r, { at: "not-a-time" }) })],
  ["no answer times, and only a wake seven minutes later", (r) => ({ browsers: untimed(r), events: wakeAt(r, "2026-12-27T04:41:20.000Z") })],
  ["capacity only seven minutes after the recovery", (r) => ({ capacity: [...beforeWake(r), capacityAt("2026-12-27T04:41:00.000Z")] })],
  ...ENGINES.map((name) => [`no answer time in ${name} alone`, (r) => ({ browsers: untimed(r, name) })]),
  ...[null, "", "Infinity", "2026-12-27", "2026-12-27T04:34:32", "2026-13-45T04:34:32Z", 1798346072695, Number.POSITIVE_INFINITY].map((at) =>
    [`the answer time ${JSON.stringify(at)} (${typeof at})`, (r) => ({ browsers: reads(r, { at }) })]),
  ["a second answer with no readable time", (r) => ({ browsers: r.browsers.map((b) => ({ ...b, reads: [...b.reads, { status: 200, at: "later" }] })) })],
  ["answers from before the first request", (r) => ({ browsers: reads(r, { at: "2026-12-27T04:34:05.000Z" }) })],
  ["answers from before the wake", (r) => ({ browsers: reads(r, { at: "2026-12-27T04:34:15.000Z" }) })],
  ["one browser answered before the wake", (r) => ({ browsers: reads(r, { at: "2026-12-27T04:34:15.000Z" }, "webkit") })],
  ["answers from after the workspace was open", (r) => ({ browsers: reads(r, { at: "2026-12-27T04:36:00.000Z" }) })],
  ["a wake after the workspace was open", (r) => ({ events: wakeAt(r, "2026-12-27T04:35:00.000Z") })],
  ["a later wake and a later capacity rise, with good answers", (r) => ({ events: wakeAt(r, "2026-12-27T04:41:20.000Z"), capacity: [...beforeWake(r), capacityAt("2026-12-27T04:41:00.000Z")] })],
  ["everything seven minutes after the first request", (r) => ({ events: wakeAt(r, "2026-12-27T04:41:20.000Z"), browsers: reads(r, { at: "2026-12-27T04:41:40.000Z" }).map((b) => ({ ...b, openedAfterMs: 460_000 })), capacity: [...beforeWake(r), capacityAt("2026-12-27T04:41:00.000Z")] })],
  ["the capacity missing in the minute of the recovery", (r) => ({ capacity: r.capacity.filter((p) => !p.at.includes("T04:34")) })],
  ["the capacity still 0 in the minute of the recovery", (r) => ({ capacity: r.capacity.map((p) => (p.at.includes("T04:34") ? { ...p, max: 0 } : p)) })],
  ["no time for the open workspace", (r) => ({ browsers: change(r, "firefox", { openedAfterMs: null }) })],
  ["an unreadable time for the open workspace", (r) => ({ browsers: change(r, "firefox", { openedAt: "soon" }) })],
  // Browsers
  ["WebKit alone, with an expected list that says so", (r) => ({ expected: ["webkit"], browsers: r.browsers.filter((b) => b.engine === "webkit") })],
  ...ENGINES.map((name) => [`${name} missing`, (r) => ({ browsers: r.browsers.filter((b) => b.engine !== name) })]),
  ["one browser missing and an empty expected list", (r) => ({ expected: [], browsers: r.browsers.slice(1) })],
  ["one browser twice", (r) => ({ browsers: twin(r) })],
  ["two different records of one browser", (r) => ({ browsers: twin(r, { opened: null }) })],
  ["an unknown browser in place of Firefox", (r) => ({ browsers: change(r, "firefox", { engine: "opera" }) })],
  ["an unknown browser beside the three", (r) => ({ browsers: [...r.browsers, { ...r.browsers[0], engine: "opera" }] })],
  ["a browser that opened and has a fault", (r) => ({ browsers: change(r, "webkit", { fault: "Timeout" }) })],
  ["a browser with no answers", (r) => ({ browsers: change(r, "webkit", { reads: [] }) })],
  ["answers that are not a list", (r) => ({ browsers: change(r, "webkit", { reads: "200" }) })],
  ["an answer with no status", (r) => ({ browsers: change(r, "webkit", { reads: [...r.browsers[0].reads, { at: "2026-12-27T04:34:33Z" }] }) })],
  ["browsers that are not a list", () => ({ browsers: { webkit: true } })],
  ["empty browser records", () => ({ browsers: [null, null, null] })],
  // Faults of the app stay faults
  ["a browser that never opened", (r) => ({ browsers: change(r, "firefox", { opened: false }) }), "failed"],
  ["a browser that lost the sign-in", (r) => ({ browsers: change(r, "firefox", { signedIn: false }) }), "failed"],
  ["a refused answer beside a good one", (r) => ({ browsers: change(r, "webkit", { reads: [...r.browsers[0].reads, { status: 403, at: "2026-12-27T04:34:36Z" }] }) }), "failed"],
  ["two records of one browser, one with a lost sign-in", (r) => ({ browsers: twin(r, { signedIn: false }) }), "failed"],
];

describe("changed copies of the recorded cold start", () => {
  it.each(CHANGED)("never passes with %s", async (_name, to, outcome = "insufficient_evidence") => {
    const run = await recordedRun("asleep");
    expect(judge({ ...run, ...to(run) })).toMatchObject({ outcome, database: "asleep" });
  });
  it("needs all three browsers and does not read an expected list", async () => {
    const run = await recordedRun("asleep");
    for (const expected of [undefined, null, [], ["webkit"], ENGINES]) expect(judge({ ...run, expected }).outcome).toBe("passed");
    expect(ENGINES).toEqual(["chromium", "webkit", "firefox"]);
  });
  it("takes the measured time of the open workspace, and answers that failed while the database woke", async () => {
    const run = await recordedRun("asleep");
    const browsers = run.browsers.map((b) => ({ ...b, openedAt: "2026-12-27T04:34:39.000Z", reads: [{ status: 503, at: "2026-12-27T04:34:14.000Z" }, ...b.reads] }));
    expect(judge({ ...run, browsers }).outcome).toBe("passed");
  });
  it("finds the right wake among more pauses and wakes, before and after", async () => {
    const run = await recordedRun("asleep");
    const more = [["2026-12-27T04:46:00.000Z", "paused"], ["2026-12-27T04:52:00.000Z", "resuming"], ["2026-12-27T04:52:15.000Z", "resumed"]].map(([at, kind]) => ({ at, kind, arn: DEV.arn }));
    const result = judge({ ...run, events: [...more, ...run.events] });
    expect(run.events.filter((e) => e.kind === "resuming" && e.arn === DEV.arn).length).toBeGreaterThan(1);
    expect(result.outcome).toBe("passed");
    expect(result.reasons.join(" ")).toContain("the wake began at 2026-12-27T04:34:17.697Z");
  });
  it("keeps the window shorter than the 5 minutes that Aurora needs before a pause", () => {
    expect(RECOVERY_MS).toBeLessThan(5 * 60_000);
  });
});

describe("the command", () => {
  const script = new URL("e2e-cold-start.mjs", import.meta.url).pathname;
  it("gives every changed record the same outcome and exit code with --replay", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "papa-cold-"));
    try {
      const run = await recordedRun("asleep");
      const left = CHANGED.map(([name, to, outcome = "insufficient_evidence"], i) => ({ name, outcome, file: path.join(folder, `${i}.json`), evidence: { ...run, ...to(run) } }));
      const wrong = [];
      const work = async () => {
        for (let c = left.pop(); c; c = left.pop()) {
          writeFileSync(c.file, JSON.stringify({ evidence: c.evidence }));
          const done = await promisify(execFile)(process.execPath, [script, "--replay", c.file]).catch((err) => err);
          if ((done.code ?? 0) !== EXIT_CODES[c.outcome] || !done.stdout.includes(`${c.outcome.toUpperCase()}: `)) wrong.push(`${c.name}: exit ${done.code ?? 0}`);
        }
      };
      await Promise.all([work(), work(), work(), work()]);
      expect(wrong).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true });
    }
  }, 120_000);
  it("does not call an unreadable report a fault of the app", () => {
    expect(spawnSync(process.execPath, [script, "--replay", "/nonexistent.json"]).status).toBe(EXIT_CODES.insufficient_evidence);
  });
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
