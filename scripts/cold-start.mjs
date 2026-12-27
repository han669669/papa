/* global setTimeout */
// The judge of the cold-start test: was the a11-dev database asleep, did the first request wake it, and did the
// workspace open with the person still signed in? It reads evidence only. scripts/e2e-cold-start.mjs collects it.
//
// A missing record is never read as a fact. "No wake message found" means there is not enough evidence. It does not
// mean that the database was awake, and it does not mean that the test passed.

export const OUTCOMES = {
  passed: "The database was asleep, the first request woke it, and every browser opened the workspace still signed in.",
  failed: "The app did not recover, or a person lost the sign-in.",
  not_cold: "The database was not asleep before the first request, so this was no cold-start test.",
  insufficient_evidence: "The monitoring records do not prove what the database did.",
};
/** 0 only for a pass. The others differ, so a caller cannot mix them up. */
export const EXIT_CODES = { passed: 0, failed: 1, not_cold: 2, insufficient_evidence: 3 };
export const ENGINES = ["chromium", "webkit", "firefox"];

const MINUTE = 60_000;
const ms = (value) => (typeof value === "number" ? value : Date.parse(value));
const iso = (value) => new Date(value).toISOString();

/** The one database a run is about, from the DbClusterArn that its own stack gives. */
export function targetFrom(arn, account) {
  const [, , service, region, owner, kind, cluster] = String(arn ?? "").split(":");
  if (service !== "rds" || kind !== "cluster" || !region || !owner || !cluster) throw new Error("The stack does not name its database cluster");
  if (owner !== account) throw new Error("The database is not in the AWS account that is signed in");
  return { arn, region, cluster };
}

/**
 * AWS files the pause and resume messages of an Aurora Serverless v2 instance under its CLUSTER. The same question
 * with --source-type db-instance gets an empty list with no error (seen on 27-12-2026).
 */
export const eventQuery = (target, from, to) => [
  "rds", "describe-events", "--source-type", "db-cluster", "--source-identifier", target.cluster,
  "--start-time", iso(from), "--end-time", iso(to),
];
export const capacityQuery = (target, from, to) => [
  "cloudwatch", "get-metric-statistics", "--namespace", "AWS/RDS", "--metric-name", "ServerlessDatabaseCapacity",
  "--dimensions", `Name=DBClusterIdentifier,Value=${target.cluster}`,
  "--start-time", iso(from), "--end-time", iso(to), "--period", "60", "--statistics", "Minimum", "Maximum",
];

const KINDS = [
  [/^Successfully paused the DB instance/i, "paused"],
  [/^Initiated pause for the DB instance/i, "pausing"],
  [/^Pause was cancell?ed for the DB instance/i, "pause_cancelled"],
  [/^Initiated resume for the DB instance/i, "resuming"],
  [/^Successfully resumed the DB instance/i, "resumed"],
];
export const readEvents = (answer) =>
  (answer?.Events ?? []).flatMap((e) => {
    const kind = KINDS.find(([pattern]) => pattern.test(e.Message ?? ""))?.[1];
    return kind ? [{ at: iso(ms(e.Date)), arn: e.SourceArn ?? null, kind }] : [];
  });
/** CloudWatch does not name the cluster in its answer, so each point keeps the cluster that was asked about. */
export const readCapacity = (answer, target) =>
  (answer?.Datapoints ?? []).map((p) => ({ at: iso(ms(p.Timestamp)), arn: target.arn, min: p.Minimum, max: p.Maximum }));

/** Only records of this exact cluster count. The ARN holds the AWS account, the region and the cluster. */
const own = (records, target) =>
  (records ?? []).filter((r) => target?.arn && r.arn === target.arn).sort((a, b) => ms(a.at) - ms(b.at));

/** Aurora waits at least 5 minutes (its lowest setting) before a pause, so a younger wake means awake. */
const wokeLately = (event, at) => Boolean(event) && ["resuming", "resumed"].includes(event.kind) && at - ms(event.at) < 5 * MINUTE;

/** The state before the first request: "asleep", "awake" or "unknown", with the reason. */
export function stateBefore(evidence) {
  const opened = ms(evidence.firstRequestAt);
  // A point covers the minute after its time. A minute that the first request falls in says nothing about "before".
  const whole = own(evidence.capacity, evidence.target).filter((p) => ms(p.at) + MINUTE <= opened);
  const last = whole.at(-1);
  const before = whole.at(-2);
  const event = own(evidence.events, evidence.target).filter((e) => ms(e.at) < opened).at(-1);
  const fresh = last && opened - ms(last.at) < 2 * MINUTE;
  // An awake sign wins: one is enough to spoil the test.
  if (wokeLately(event, opened)) return { state: "awake", why: `the last database message before the first request is "${event.kind}" at ${event.at}` };
  if (fresh && last.min > 0) return { state: "awake", why: `the capacity was ${last.min} or more in the minute from ${last.at}` };
  // An older message proves nothing: the pause after it can be missing from the records.
  if (event?.kind !== "paused") return { state: "unknown", why: "there is no pause message for this database just before the first request" };
  if (!fresh || !before || ms(last.at) - ms(before.at) !== MINUTE) return { state: "unknown", why: "the capacity is missing for the two whole minutes before the first request" };
  if (last.max !== 0 || before.max !== 0) return { state: "unknown", why: "the capacity was not 0 for two whole minutes before the first request" };
  return { state: "asleep", why: `paused at ${event.at}, and capacity 0 in the two whole minutes to ${iso(ms(last.at) + MINUTE)}` };
}

/** The wake that the first request caused. Both the message and the capacity must show it. */
export function wakeAfter(evidence) {
  const opened = ms(evidence.firstRequestAt);
  const event = own(evidence.events, evidence.target).find((e) => e.kind === "resuming" && ms(e.at) >= opened);
  const risen = own(evidence.capacity, evidence.target).find((p) => ms(p.at) + MINUTE > opened && p.max > 0);
  if (!event) return { seen: false, why: "there is no wake message for this database after the first request" };
  if (!risen) return { seen: false, why: "the capacity does not show the wake yet" };
  const answered = (evidence.browsers ?? []).flatMap((b) => b.reads ?? []).filter((r) => r.status === 200).map((r) => ms(r.at));
  if (answered.some((at) => at < ms(event.at))) return { seen: false, why: "the app answered before the wake began, so the records do not fit together" };
  return { seen: true, at: event.at, why: `the wake began at ${event.at}` };
}

/** What went wrong in the browsers, and what was not recorded. */
function browserFaults(evidence) {
  const failed = [];
  const missing = [];
  for (const name of evidence.expected?.length ? evidence.expected : ENGINES) {
    const b = (evidence.browsers ?? []).find((x) => x.engine === name);
    if (!b) { missing.push(`${name}: no record`); continue; }
    const refused = (b.reads ?? []).find((r) => r.status === 401 || r.status === 403);
    if (b.signedIn === false || refused) failed.push(`${name}: the sign-in was lost${refused ? ` (${refused.status})` : ""}`);
    else if (b.opened === false) failed.push(`${name}: the workspace did not open${b.fault ? ` (${b.fault})` : ""}`);
    else if (b.opened !== true || b.signedIn !== true) missing.push(`${name}: the result was not recorded`);
    else if (!(b.reads ?? []).some((r) => r.status === 200)) missing.push(`${name}: no successful answer was recorded`);
  }
  return { failed, missing };
}

/** One outcome, with every reason. `database` is kept apart, so an app fault never hides what the database did. */
export function judge(evidence) {
  const say = (outcome, database, reasons) => ({ outcome, summary: OUTCOMES[outcome], database, reasons });
  if (!evidence?.target?.arn) return say("insufficient_evidence", "unknown", ["the record does not name its database"]);
  const { failed, missing } = browserFaults(evidence);
  // A page that broke before it asked the API for anything is a fault of the app too.
  if (!evidence.firstRequestAt && failed.length) return say("failed", "unknown", [...failed, "the app sent no request to the API"]);
  // The run stopped before it opened a browser: the database did not go to sleep in time, or nobody could tell.
  if (!evidence.firstRequestAt) {
    const slept = evidence.waitedForPause;
    return slept === "awake"
      ? say("not_cold", "awake", ["the database did not go to sleep in the waiting time"])
      : say("insufficient_evidence", "unknown", ["no request was sent, and the records do not show if the database slept"]);
  }
  if (!Number.isFinite(ms(evidence.firstRequestAt))) return say("insufficient_evidence", "unknown", ["the time of the first request is not readable"]);
  const before = stateBefore(evidence);
  const wake = wakeAfter(evidence);
  const reasons = [`before the first request: ${before.why}`, `after it: ${wake.why}`];
  // An app fault is a fault whatever the database did, so it comes first.
  if (failed.length) return say("failed", before.state, [...failed, ...reasons]);
  if (before.state === "awake") return say("not_cold", "awake", reasons);
  if (before.state === "unknown" || !wake.seen || missing.length) return say("insufficient_evidence", before.state, [...missing, ...reasons]);
  return say("passed", "asleep", reasons);
}

const DAY = 24 * 60 * MINUTE;
/** Asks AWS about the target. `aws(...args)` runs one read-only command and gives its JSON. */
export const reader = (aws, target) => async (from, to) => ({
  events: readEvents(await aws(...eventQuery(target, from, to))),
  // CloudWatch gives at most 1,440 points in one answer. Two hours are enough.
  capacity: readCapacity(await aws(...capacityQuery(target, Math.max(from, to - 120 * MINUTE), to)), target),
});

/**
 * May the browsers open now? CloudWatch can be some minutes late, so this takes the newest two points when they are
 * no more than 4 minutes old. It only starts the test. The judge checks the whole record again afterwards.
 */
export function sleepNow({ target, events, capacity }, now) {
  const event = own(events, target).at(-1);
  const [last, before] = own(capacity, target).slice(-2).reverse();
  const fresh = last && now - ms(last.at) <= 4 * MINUTE;
  if (wokeLately(event, now)) return "awake";
  if (fresh && last.min > 0 && !(event?.kind === "paused" && ms(event.at) >= ms(last.at))) return "awake";
  return event?.kind === "paused" && fresh && before?.max === 0 && last.max === 0 && ms(last.at) - ms(before.at) === MINUTE ? "asleep" : "unknown";
}

/** A fault in one read is tried again until the time is up. The last good answer is kept. */
async function poll({ read, from, done, limitMs, everyMs, now, sleep }) {
  const until = now() + limitMs;
  let last = { events: [], capacity: [] };
  for (;;) {
    last = await read(from, now()).catch(() => last);
    if (done(last) || now() >= until) return last;
    await sleep(everyMs);
  }
}
const clock = { now: () => Date.now(), sleep: (time) => new Promise((resolve) => setTimeout(resolve, time)) };

/** Waits for a proven sleep. After "awake" or "unknown" the browsers must stay closed. */
export async function waitForPause({ target, read, limitMs = 20 * MINUTE, everyMs = 15_000, now = clock.now, sleep = clock.sleep }) {
  const seen = await poll({ read, from: now() - DAY, done: (x) => sleepNow({ target, ...x }, now()) === "asleep", limitMs, everyMs, now, sleep });
  return { state: sleepNow({ target, ...seen }, now()), ...seen };
}

/** AWS can show its records late. Waits for the wake, then gives what there is. The judge decides, never this wait. */
export function waitForWake({ target, read, firstRequestAt, limitMs = 10 * MINUTE, everyMs = 15_000, now = clock.now, sleep = clock.sleep }) {
  const done = (x) => stateBefore({ target, ...x, firstRequestAt }).state !== "unknown" && wakeAfter({ target, ...x, firstRequestAt }).seen;
  return poll({ read, from: ms(firstRequestAt) - DAY, done, limitMs, everyMs, now, sleep });
}
