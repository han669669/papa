/* global AbortSignal, URLSearchParams, fetch, setTimeout */
// Checks production from the outside and in CloudWatch. It reads only: no account, no charge, no image, no database.
import { sha256 } from "./guards.mjs";

const SECURITY = ["strict-transport-security", "x-content-type-options"];

/** The settings of a check run, taken from the stack that is live. */
export function readTarget(aws, policy) {
  const { Stacks: [stack] } = aws("cloudformation", "describe-stacks", "--stack-name", policy.stack);
  const outputs = Object.fromEntries((stack.Outputs ?? []).map(({ OutputKey, OutputValue }) => [OutputKey, OutputValue]));
  const rows = aws("cloudformation", "list-stack-resources", "--stack-name", policy.stack, "--query", "StackResourceSummaries[?ResourceType=='AWS::Lambda::Function'].[LogicalResourceId,PhysicalResourceId]") ?? [];
  const apiId = /^https:\/\/([a-z0-9]+)\./.exec(outputs.ApiOriginUrl ?? "")?.[1];
  return { stack, outputs, functions: rows.map(([id, name]) => ({ id, name })), apiId };
}
export const readAlarms = (aws, policy) =>
  (aws("cloudwatch", "describe-alarms", "--alarm-name-prefix", `${policy.stack}-`)?.MetricAlarms ?? []).map(({ AlarmName, StateValue, ActionsEnabled, ...rest }) => ({ name: AlarmName, state: StateValue, on: ActionsEnabled, settings: sha256(JSON.stringify(Object.entries(rest).filter(([key]) => !/^(?:State|EvaluationState)/.test(key)).sort())) }));

/** One round of public checks. Each gives a fault in words, or null. None of them reads the database. */
export function publicChecks({ outputs, billing }, get = fetch) {
  const ask = (url, options = {}) => get(url, { redirect: "manual", signal: AbortSignal.timeout(30_000), ...options });
  const page = (url, text) => async () => {
    const answer = await ask(url);
    if (answer.status !== 200) return `answered ${answer.status}`;
    const lost = SECURITY.filter((name) => !answer.headers.get(name));
    if (lost.length) return `has no ${lost.join(" and ")}`;
    return text.test(await answer.text()) ? null : "has not the expected content";
  };
  const status = (url, wanted, options, more = () => null) => async () => {
    const answer = await ask(url, options);
    return answer.status === wanted ? more(answer) : `answered ${answer.status}, not ${wanted}`;
  };
  const { ApiUrl: api, WebPublicUrl: app, MarketingPublicUrl: site, CognitoDomainUrl: auth, WebClientId: client } = outputs;
  const signIn = new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: `${app}/auth/callback`, scope: "openid email papa/org" });
  const post = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
  return [
    ["home page", page(`${site}/`, /Papa\./)],
    ["pricing page", page(`${site}/pricing`, billing === "on" ? /mode=signup/ : /Papa\./)],
    ["AI setup page", page(`${site}/mcp`, /\/mcp/)],
    ["text for AI readers", page(`${site}/llms.txt`, /Papa\./)],
    ["unknown page", status(`${site}/not-a-page-${client.length}`, 404)],
    ["workspace app", page(`${app}/`, /<script[^>]+src="\/assets\//)],
    ["sign-in page of the app", page(`${app}/sign-in`, /<script[^>]+src="\/assets\//)],
    ["API health", status(`${api}/health`, 200, {}, async (answer) => ((await answer.json()).ok === true ? null : "does not say ok"))],
    ["API without sign-in", status(`${api}/v1/orgs`, 401)],
    ["AI connector details", status(`${api}/.well-known/oauth-protected-resource`, 200, {}, async (answer) => ((await answer.json()).resource === `${api}/mcp` ? null : "names another address"))],
    ["AI connector by GET", status(`${api}/mcp`, 405)],
    ["AI connector without sign-in", status(`${api}/mcp`, 401, post, (answer) => (/resource_metadata=/.test(answer.headers.get("www-authenticate") ?? "") ? null : "does not say where to sign in"))],
    ["Stripe messages without a signature", status(`${api}/v1/stripe/webhook`, 400, post)],
    ["sign-in service", async () => {
      const answer = await ask(`${auth}/login?${signIn}`, { redirect: "follow" });
      if (answer.status !== 200) return `answered ${answer.status}`;
      return /unavailable/i.test(await answer.text()) ? "shows its fault page" : null;
    }],
  ].map(([name, test]) => ({ name, test }));
}

export async function publicRound(checks) {
  const faults = await Promise.all(checks.map(async ({ name, test }) => {
    try { const fault = await test(); return fault && `${name}: ${fault}`; } catch (error) { return `${name}: could not be read (${error.name})`; }
  }));
  return faults.filter(Boolean);
}

/** Every function runs its newest code, and the billing settings are as they were approved. */
export function functionFaults(aws, functions, before = null) {
  const faults = [];
  const settings = {};
  for (const { id, name } of functions) {
    const found = aws("lambda", "get-function-configuration", "--function-name", name);
    if (found.State !== "Active" && found.State !== "Inactive") faults.push(`${id} is ${found.State}`);
    if (found.LastUpdateStatus !== "Successful") faults.push(`${id}: the last update is ${found.LastUpdateStatus}`);
    for (const [key, value] of Object.entries(found.Environment?.Variables ?? {})) if (/^(?:BILLING_(?:CHECKOUT|LOCK)|STRIPE_\w+_NAME)$/.test(key)) settings[`${id}: ${key}`] = value;
  }
  if (!functions.length) faults.push("no function was found");
  if (before) for (const key of new Set([...Object.keys(before), ...Object.keys(settings)])) if (before[key] !== settings[key]) faults.push(`${key} is not as approved`);
  return { faults, settings };
}

/** Every count that the watch needs. "Label" comes back with the answer, so a row proves which metric it is. */
export function countQueries({ functions, apiId }) {
  const query = (Id, Namespace, MetricName, Name, Value) => ({ Id, Label: `${Namespace}/${MetricName}/${Value}`, MetricStat: { Metric: { Namespace, MetricName, Dimensions: [{ Name, Value }] }, Period: 60, Stat: "Sum" }, ReturnData: true });
  if (!apiId || !functions.length) throw new Error("The API or the functions to count are not known.");
  return [
    query("api", "AWS/ApiGateway", "5xx", "ApiId", apiId), query("requests", "AWS/ApiGateway", "Count", "ApiId", apiId),
    ...functions.flatMap(({ name }, i) => [query(`f${i}`, "AWS/Lambda", "Errors", "FunctionName", name), query(`n${i}`, "AWS/Lambda", "Invocations", "FunctionName", name)]),
  ];
}

/**
 * Reads the counts once, all pages. "why" says what is missing: the numbers are then only a lower limit.
 * An empty row that CloudWatch calls complete is a real zero. Everything else that is not there is missing evidence.
 */
export function readCounts(aws, target, from, to) {
  const queries = countQueries(target);
  const rows = new Map(queries.map(({ Id, Label }) => [Id, { label: Label, points: new Map(), status: null }]));
  const why = new Set();
  let token = null;
  const tokens = new Set();
  for (let page = 1; ; page += 1) {
    let answer;
    try {
      answer = aws("cloudwatch", "get-metric-data", "--no-paginate", "--metric-data-queries", JSON.stringify(queries), "--start-time", new Date(from).toISOString(), "--end-time", new Date(to).toISOString(), ...(token ? ["--next-token", token] : []));
    } catch (error) { why.add(`no answer (${/\((\w+)\)/.exec(error.aws ?? "")?.[1] ?? error.name})`); break; }
    const seen = new Set();
    if (!Array.isArray(answer?.MetricDataResults)) { why.add("an answer without results"); break; }
    if (answer.Messages?.length) why.add("a message about the whole answer");
    for (const { Id, Label, StatusCode, Values, Timestamps } of answer.MetricDataResults) {
      const row = rows.get(Id);
      if (!row || Label !== row.label) { why.add("a count that nobody asked for"); continue; }
      if (seen.has(Id)) { why.add(`${row.label} twice`); continue; }
      seen.add(Id);
      if (!Array.isArray(Values) || !Array.isArray(Timestamps) || Values.length !== Timestamps.length || Values.some((value) => !Number.isFinite(value) || value < 0)) { why.add(`${row.label} is not readable`); continue; }
      Timestamps.forEach((time, i) => {
        const at = Date.parse(time);
        if (!(at >= from - 60_000 && at <= to)) why.add(`${row.label} has a time outside the watch`);
        else if (row.points.has(at)) why.add(`${row.label} has one minute twice`);
        else row.points.set(at, Values[i]);
      });
      // A later page completes a row. A bad status of an earlier page stays only when no later page corrects it.
      row.status = StatusCode ?? "none";
    }
    token = answer.NextToken ?? null;
    if (!token) break;
    if (tokens.has(token) || page >= 20) { why.add("pages without an end"); break; }
    tokens.add(token);
  }
  for (const { label, status } of rows.values()) if (status !== "Complete") why.add(`${label}: ${status ?? "missing"}`);
  // Lambda writes both counts for each call. A call without its fault count means that the fault count is late.
  target.functions.forEach((_, i) => { const errors = rows.get(`f${i}`); if ([...rows.get(`n${i}`).points].some(([at, value]) => value > 0 && !errors.points.has(at))) why.add(`${errors.label} is late`); });
  const sum = (test) => [...rows].filter(([id]) => test(id)).flatMap(([, { points }]) => [...points.values()]).reduce((all, value) => all + value, 0);
  return { why: [...why], api: sum((id) => id === "api"), requests: sum((id) => id === "requests"), functions: sum((id) => /^f\d+$/.test(id)) };
}

/** Opens the app in a real browser, signed out. It proves that the scripts run, not that a person can sign in. */
export async function browserFaults(app, launch) {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.name));
    await page.goto(`${app}/sign-in`, { waitUntil: "load", timeout: 45_000 });
    await page.getByRole("button", { name: /sign in/i }).or(page.getByRole("link", { name: /sign in/i })).first().waitFor({ timeout: 30_000 });
    return errors.length ? [`the app has ${errors.length} script errors`] : [];
  } catch (error) {
    return [`the app did not open in a browser (${error.name})`];
  } finally {
    await browser.close();
  }
}

/**
 * Watches production after a release. One bad round can be a slow answer, so a public check fails when it is bad twice in a
 * row. A new alarm, or more faults than the policy allows, fails at once. Counts that stay incomplete fail too: no numbers is not zero faults.
 */
export async function watch({ aws, target, policy, before, checks, log, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const { monitor } = policy;
  const started = now();
  // CloudWatch counts per minute and refuses an empty period, so the count starts a minute early.
  const from = started - 60_000;
  const until = started + monitor.minutes * 60_000;
  const tooMany = (count) => [
    ...(count.api >= monitor.apiFaults ? [`${count.api} server faults of the API`] : []),
    ...(count.functions >= monitor.functionFaults ? [`${count.functions} faults of functions`] : []),
  ];
  const unreadable = (count) => `CloudWatch did not answer completely: ${count.why.slice(0, 3).join(", ")}`;
  /** New alarms, alarms that are gone, and the counts until now. */
  const inside = () => {
    const alarms = readAlarms(aws, policy);
    const old = new Set(before.alarms.filter(({ state }) => state === "ALARM").map(({ name }) => name));
    const lost = before.alarms.filter(({ name, on }) => on && !alarms.some((alarm) => alarm.name === name && alarm.on));
    const loud = alarms.filter(({ name, state }) => state === "ALARM" && !old.has(name));
    const count = readCounts(aws, target, from, now());
    return { alarms, loud, count, bad: [...loud.map(({ name }) => `new alarm: ${name}`), ...lost.map(({ name }) => `an alarm is missing or off: ${name}`), ...tooMany(count)] };
  };
  let last = new Set();
  let rounds = 0;
  let incomplete = 0;
  for (;;) {
    const faults = await publicRound(checks);
    const twice = faults.filter((fault) => last.has(fault.split(":")[0]));
    if (twice.length) return { ok: false, rounds, faults: twice };
    last = new Set(faults.map((fault) => fault.split(":")[0]));
    const { alarms, loud, count, bad } = inside();
    incomplete = count.why.length ? incomplete + 1 : 0;
    rounds += 1;
    log(`Round ${rounds}: ${faults.length ? faults.join("; ") : "public checks good"}. ${alarms.length} alarms, ${loud.length} new. API faults ${count.api} of ${count.requests} requests, function faults ${count.functions}.${count.why.length ? ` ${unreadable(count)}.` : ""}`);
    if (bad.length) return { ok: false, rounds, faults: bad };
    if (incomplete >= monitor.incompleteInARow) return { ok: false, rounds, faults: [unreadable(count)] };
    // The last round must be good, so a fault in it gets one more round.
    if (now() >= until && !faults.length) break;
    await sleep(monitor.everySeconds * 1000);
  }
  // Counts of the last minutes come late. The decision waits for them, and needs one complete answer.
  await sleep(monitor.settleSeconds * 1000);
  for (let tries = 1; ; tries += 1) {
    const { count, bad } = inside();
    // Our own checks called the API in every round. No request in the count means that the count does not work.
    if (!count.why.length && !(count.requests > 0)) count.why.push("no request was counted, although the checks made some");
    log(`Final count: API faults ${count.api} of ${count.requests} requests, function faults ${count.functions}.${count.why.length ? ` ${unreadable(count)}.` : ""}`);
    if (bad.length) return { ok: false, rounds, faults: bad };
    if (!count.why.length) return { ok: true, rounds, faults: [], count: { api: count.api, requests: count.requests, functions: count.functions } };
    if (tries >= 5) return { ok: false, rounds, faults: [unreadable(count)] };
    await sleep(monitor.retrySeconds * 1000);
  }
}
