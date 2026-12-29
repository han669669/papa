/* global AbortSignal, URLSearchParams, fetch, setTimeout */
// Checks production from the outside and in CloudWatch. It reads only: no account, no charge, no image, no database.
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
  (aws("cloudwatch", "describe-alarms", "--alarm-name-prefix", `${policy.stack}-`)?.MetricAlarms ?? []).map(({ AlarmName, StateValue, ActionsEnabled }) => ({ name: AlarmName, state: StateValue, on: ActionsEnabled }));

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

export function countFaults(aws, { functions, apiId }, from, to) {
  const query = (Id, Namespace, MetricName, Name, Value) => ({ Id, MetricStat: { Metric: { Namespace, MetricName, Dimensions: [{ Name, Value }] }, Period: 60, Stat: "Sum" }, ReturnData: true });
  const queries = [query("api", "AWS/ApiGateway", "5xx", "ApiId", apiId), ...functions.map(({ name }, i) => query(`f${i}`, "AWS/Lambda", "Errors", "FunctionName", name))];
  const answer = aws("cloudwatch", "get-metric-data", "--metric-data-queries", JSON.stringify(queries), "--start-time", new Date(from).toISOString(), "--end-time", new Date(to).toISOString());
  const rows = answer?.MetricDataResults ?? [];
  if (rows.length !== queries.length || rows.some(({ StatusCode }) => StatusCode && !["Complete", "PartialData"].includes(StatusCode))) throw new Error("CloudWatch did not answer for every count.");
  const sum = (test) => rows.filter(({ Id }) => test(Id)).flatMap(({ Values }) => Values ?? []).reduce((all, value) => all + value, 0);
  return { api: sum((id) => id === "api"), functions: sum((id) => id !== "api") };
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
 * row. A new alarm, or more faults than the policy allows, fails at once.
 */
export async function watch({ aws, target, policy, before, checks, log, now = Date.now, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const started = now();
  // CloudWatch counts per minute and refuses an empty period, so the count starts a minute early.
  const from = started - 60_000;
  const until = started + policy.monitor.minutes * 60_000;
  let last = new Set();
  let rounds = 0;
  for (;;) {
    const faults = await publicRound(checks);
    const twice = faults.filter((fault) => last.has(fault.split(":")[0]));
    if (twice.length) return { ok: false, rounds, faults: twice };
    last = new Set(faults.map((fault) => fault.split(":")[0]));
    const alarms = readAlarms(aws, policy);
    const old = new Set(before.alarms.filter(({ state }) => state === "ALARM").map(({ name }) => name));
    const lost = before.alarms.filter(({ name, on }) => on && !alarms.some((alarm) => alarm.name === name && alarm.on));
    const loud = alarms.filter(({ name, state }) => state === "ALARM" && !old.has(name));
    const count = countFaults(aws, target, from, now());
    const bad = [
      ...loud.map(({ name }) => `new alarm: ${name}`), ...lost.map(({ name }) => `an alarm is missing or off: ${name}`),
      ...(count.api >= policy.monitor.apiFaults ? [`${count.api} server faults of the API`] : []),
      ...(count.functions >= policy.monitor.functionFaults ? [`${count.functions} faults of functions`] : []),
    ];
    rounds += 1;
    log(`Round ${rounds}: ${faults.length ? faults.join("; ") : "public checks good"}. ${alarms.length} alarms, ${loud.length} new. API faults ${count.api}, function faults ${count.functions}.`);
    if (bad.length) return { ok: false, rounds, faults: bad };
    // The last round must be good, so a fault in it gets one more round.
    if (now() >= until && !faults.length) return { ok: true, rounds, faults: [] };
    await sleep(policy.monitor.everySeconds * 1000);
  }
}
