#!/usr/bin/env node
/* global fetch, AbortSignal, URLSearchParams */
// Only run against a11-dev. Print fixed stage labels, never Stripe, browser, mail or AWS exceptions.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { openInbox } from "./e2e-inbox.mjs";
import { CATALOGUE } from "./stripe-catalogue.mjs";
import { confirmation, drift, flexible, matchesInsufficientFunds, matchesInvoice, matchesPlan, matchesPreview, safeRefusal, utcDay } from "./billing-sandbox.mjs";
import { changeCard, checkout, signIn, toggleCancellation } from "./billing-hosted.mjs";

let stage = "require PapaDevStack, ap-southeast-2 and a sandbox key";
function check(condition) {
  if (!condition) throw new Error("Billing check failed");
}

async function until(read, accepts) {
  const deadline = Date.now() + 90_000;
  do {
    const result = await read();
    if (accepts(result)) return result;
    await delay(2000);
  } while (Date.now() < deadline);
  throw new Error("Timed out");
}

function aws(...args) {
  const result = execFileSync("aws", [...args, "--region", "ap-southeast-2", "--output", "json"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 45_000,
  });
  return JSON.parse(result || "null");
}

// Use the application role and scope every read and cleanup to the disposable Owner or workspace.
function database(outputs, scope, id, sql) {
  const db = ["--resource-arn", outputs.DbClusterArn, "--secret-arn", outputs.DbSecretArn];
  const tx = aws("rds-data", "begin-transaction", ...db, "--database", "papa").transactionId;
  const args = [...db, "--transaction-id", tx];
  try {
    aws("rds-data", "execute-statement", ...args, "--sql", "SELECT set_config(:scope, :id, true)",
      "--parameters", JSON.stringify([{ name: "scope", value: { stringValue: scope } }, { name: "id", value: { stringValue: id } }]));
    const rows = aws("rds-data", "execute-statement", ...args, "--sql", sql).records;
    aws("rds-data", "commit-transaction", ...args);
    return rows.map(([cell]) => JSON.parse(cell.stringValue));
  } catch (error) {
    aws("rds-data", "rollback-transaction", ...args);
    throw error;
  }
}

function sandbox(key) {
  check(key.startsWith("sk_test_"));
  return async (path, method = "GET", params) => {
    const res = await fetch(`https://api.stripe.com/v1/${path}`, {
      method, headers: { authorization: `Bearer ${key}`, "Stripe-Version": "2025-11-17.clover" },
      body: params ? new URLSearchParams(params) : undefined, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json();
    if (!res.ok) {
      // Only fixture attachment can fall back to another documented sandbox card.
      if (path.startsWith("payment_methods/pm_card_") && ["card_declined", "resource_missing"].includes(body.error?.code)) return null;
      throw new Error("Stripe request failed");
    }
    check(body.livemode !== true);
    return body;
  };
}

async function listAll(get, resource) {
  const items = [];
  let cursor = "";
  do {
    const page = await get(`${resource}?limit=100${cursor}`);
    items.push(...page.data);
    const last = page.data.at(-1)?.id;
    check(!page.has_more || last);
    cursor = page.has_more ? `&starting_after=${last}` : "";
  } while (cursor);
  return items;
}

async function parity(get, api) {
  const portal = (await get("billing_portal/configurations?is_default=true")).data[0];
  const endpoints = await listAll(get, "webhook_endpoints");
  // Include unpriced and archived products so duplicate catalogue marks are visible to plan().
  const products = await listAll(get, "products");
  const query = new URLSearchParams({ limit: "100" });
  for (const item of CATALOGUE) query.append("lookup_keys[]", item.lookupKey);
  const prices = (await get(`prices?${query}`)).data;
  const faults = drift({ portal, endpoints, products, prices, webhook: `${api}/v1/stripe/webhook` });
  if (faults.length) console.error("Sandbox drift", faults.join(", "));
  check(!faults.length);
  return prices;
}

async function run() {
  check((process.env.PAPA_E2E_STACK ?? "PapaDevStack") === "PapaDevStack");
  check((process.env.AWS_REGION ?? "ap-southeast-2") === "ap-southeast-2");
  check(!process.env.DEBUG && !process.env.PWDEBUG && !process.env.NODE_DEBUG);
  const stack = aws("cloudformation", "describe-stacks", "--stack-name", "PapaDevStack").Stacks[0];
  const outputs = Object.fromEntries(stack.Outputs.map((o) => [o.OutputKey, o.OutputValue]));
  const web = new URL(outputs.WebPublicUrl ?? outputs.WebUrl).origin;
  const api = outputs.ApiUrl.replace(/\/$/, "");
  const stripe = sandbox(aws("secretsmanager", "get-secret-value", "--secret-id", "STRIPE_PAPA_SANDBOX_SECRET_KEY").SecretString.trim());
  stage = "read default Portal settings, webhook events and catalogue";
  const prices = await parity((path) => stripe(path), api);
  console.log("ok    Portal, webhook and catalogue parity");
  stage = "require AgentMail";
  const inbox = await openInbox();
  check(inbox.mode === "agentmail");
  const email = inbox.address("billing");
  const user = ["--user-pool-id", outputs.UserPoolId, "--username", email];
  const customers = new Map();
  let owner;
  let token;
  let device;
  let browser;

  async function papa(path, data) {
    const res = await fetch(`${api}/v1/${path}`, {
      method: data ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(35_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(device && { "x-papa-device": device }) },
      body: JSON.stringify(data),
    });
    return { status: res.status, body: await res.json() };
  }

  async function mail(kind, matches) {
    const message = await inbox.next(email, "han@heypapa.pro", matches);
    check(message && matches(message.subject));
    inbox.fromMail(kind);
    return message.text;
  }

  async function readCode() {
    const text = await mail("Owner code", (s) => /^\d{6} is your Papa\. code$/.test(s));
    const code = /Your Papa\. code is (\d{6})\./.exec(text)?.[1];
    check(code);
    return code;
  }

  const tenant = (org, sql) => database(outputs, "app.org_id", org.id, sql)[0];
  const setup = (org) => tenant(org, `SELECT json_build_object('customer', stripe_customer_id, 'session', checkout_session_id)::text
    FROM org_billing_setup WHERE org_id = current_setting('app.org_id')::uuid`);
  const row = (org) => tenant(org, `SELECT json_build_object('customer', stripe_customer_id, 'subscription', stripe_subscription_id,
    'plan', plan, 'extra', extra_brands, 'status', status, 'ending', cancel_at_period_end, 'end', extract(epoch from cancel_at))::text
    FROM org_billing WHERE org_id = current_setting('app.org_id')::uuid`);
  const billing = (org) => `orgs/${org.id}/billing`;
  async function current(org) {
    const res = await papa(billing(org));
    check(res.status === 200);
    return res.body;
  }
  const subscription = (id) => stripe(`subscriptions/${id}?expand[]=latest_invoice`);
  async function verifyPlan(org, sub, plan) {
    check(sub.metadata.papa_org_id === org.id && flexible(sub));
    const state = await until(() => current(org), (s) => s.billing?.plan === plan && s.billing.status === "active");
    check(matchesPlan(state, row(org), sub, plan));
  }

  async function upgrade(page, org, team) {
    stage = "Portal card replacement and automatic preview refresh";
    const path = `${billing(org)}/change`;
    const target = { plan: "agency", extraBrands: 0 };
    const old = (await papa(`${path}/preview`, target)).body;
    check(matchesPreview(old, { brand: "visa", last4: "4242" }));
    let replacement;
    const [response] = await Promise.all([
      page.waitForResponse((res) => replacement && res.url() === `${api}/v1/${path}/preview` && res.request().method() === "POST", { timeout: 180_000 }),
      changeCard(page, web, email, async () => {
        const changed = await until(
          () => stripe(`subscriptions/${team.id}?expand[]=default_payment_method&expand[]=customer.invoice_settings.default_payment_method`),
          (s) => (s.default_payment_method ?? s.customer.invoice_settings.default_payment_method)?.card?.last4 === "4444",
        );
        replacement = changed.default_payment_method ?? changed.customer.invoice_settings.default_payment_method;
      }),
    ]);
    const quote = await response.json();
    check(response.ok() && matchesPreview(quote, replacement.card) && quote.paymentMethodToken !== old.paymentMethodToken);
    for (const [label, cents] of [["Subtotal", quote.subtotal], ["Tax", quote.tax], ["Total today", quote.amount]]) {
      const value = (cents / 100).toFixed(2);
      const amount = quote.currency === "usd" ? `US$${value}` : `${value} ${quote.currency.toUpperCase()}`;
      const item = page.locator("dl > div").filter({ has: page.getByText(label, { exact: true }) });
      check(await item.locator("dd").innerText() === amount);
    }

    stage = "reject stale card confirmation before payment";
    const stale = { ...confirmation(target, quote), paymentMethodToken: old.paymentMethodToken };
    check(safeRefusal(await papa(path, stale), "payment_method_changed"));
    const unchanged = await subscription(team.id);
    check(unchanged.latest_invoice.id === team.latest_invoice.id);
    await verifyPlan(org, unchanged, "team");

    stage = "paid Agency invoice, updated card and ten brands";
    const [result] = await Promise.all([
      page.waitForResponse((res) => res.url() === `${api}/v1/${path}` && res.request().method() === "POST"),
      page.getByRole("button", { name: /^Pay / }).click(),
    ]);
    check(result.ok());
    const sent = result.request().postDataJSON();
    for (const [key, value] of Object.entries(confirmation(target, quote))) check(sent[key] === value);
    const paid = await until(() => subscription(team.id), (s) => s.latest_invoice.id !== team.latest_invoice.id && s.latest_invoice.status === "paid");
    check(matchesInvoice(quote, paid.latest_invoice));
    const charges = await stripe(`charges?customer=${team.customer}&limit=1`);
    const charge = charges.data[0];
    check(charge.paid && charge.payment_method === replacement.id && charge.amount === quote.amount && charge.currency === quote.currency);
    await verifyPlan(org, paid, "agency");
    stage = "AgentMail plan change";
    const text = await mail("plan_changed", (s) => s === "Your Papa. plan has changed");
    check(text.includes(`${org.name} is now on the Agency plan: US$299 a month`));
    console.log("ok    Updated card, stale quote refusal, paid upgrade and email");
  }

  async function failures(prices) {
    // Managed Payments locks the subscription card to Portal changes. Use a separate, paid
    // flexible subscription for Stripe's API-only fixtures, with the same prices and webhook.
    stage = "create paid sandbox Solo subscription for failed upgrades";
    const created = await papa("orgs", { name: "Billing checks", slug: `billing-${randomUUID().slice(0, 12)}` });
    check(created.status === 201);
    const org = created.body.org;
    const customer = (await stripe("customers", "POST", { "metadata[papa_org_id]": org.id, email })).id;
    customers.set(customer, org.id);
    const attach = (fixture) => stripe(`payment_methods/${fixture}/attach`, "POST", { customer });
    const card = await attach("pm_card_visa");
    const solo = await stripe("subscriptions", "POST", {
      customer, "metadata[papa_org_id]": org.id, "items[0][price]": prices.find((p) => p.lookup_key === "papa_solo_monthly_usd").id,
      "billing_mode[type]": "flexible", payment_behavior: "error_if_incomplete", default_payment_method: card.id,
    });
    await verifyPlan(org, solo, "solo");
    const path = `${billing(org)}/change`;
    const target = { plan: "team", extraBrands: 0 };
    let previous = 0;
    for (const [label, fixture, fallback, code, fallbackCode = code] of [
      ["declined card", "pm_card_chargeDeclined", "pm_card_chargeCustomerFail", "payment_failed"],
      // The fallback needs authentication before Stripe can attempt the charge.
      ["insufficient funds", "pm_card_chargeDeclinedInsufficientFunds", "pm_card_authenticationRequiredChargeDeclinedInsufficientFunds", "payment_failed", "authentication_required"],
      ["3D Secure", "pm_card_authenticationRequired", "pm_card_authenticationRequiredOnSetup", "authentication_required"],
    ]) {
      stage = `${label} fixture attachment`;
      const direct = await attach(fixture);
      const method = direct ?? await attach(fallback);
      check(method?.customer === customer);
      const changed = await stripe(`subscriptions/${solo.id}`, "POST", { default_payment_method: method.id });
      check(changed.default_payment_method === method.id);
      stage = `${label} refusal and retained Solo limits`;
      // Stripe idempotency includes the proration second. Each attempt must get its own key.
      const quote = await until(async () => (await papa(`${path}/preview`, target)).body, (q) => q.prorationDate > previous);
      previous = quote.prorationDate;
      check(matchesPreview(quote, method.card));
      const expectedCode = direct ? code : fallbackCode;
      check(safeRefusal(await papa(path, confirmation(target, quote)), expectedCode));
      if (label === "insufficient funds") {
        const charges = (await stripe(`charges?customer=${customer}&limit=5&expand[]=data.payment_intent`)).data;
        const intents = direct ? [] : (await stripe(`payment_intents?customer=${customer}&limit=5`)).data;
        check(matchesInsufficientFunds({ methodId: method.id, usedFallback: !direct, charges, intents }));
      }
      const after = await subscription(solo.id);
      check(after.latest_invoice.id === solo.latest_invoice && after.default_payment_method === method.id);
      await verifyPlan(org, after, "solo");
      console.log("ok   ", stage);
    }
  }

  async function cancellation(page, org, id) {
    let end;
    for (const cancel of [true, false]) {
      stage = cancel ? "Portal cancellation and exact end date" : "Portal renewal and cleared cancellation";
      await toggleCancellation(page, web, cancel, async () => {
        const sub = await until(() => subscription(id), (s) => cancel
          ? Number.isInteger(s.cancel_at) && s.cancel_at > 0 && typeof s.cancel_at_period_end === "boolean"
          : !s.cancel_at_period_end && s.cancel_at == null);
        // Flexible billing can schedule a date with the raw period-end flag still false.
        end = sub.cancel_at ?? null;
        const state = await until(() => current(org), (s) => s.billing?.cancelAtPeriodEnd === cancel &&
          (cancel ? Date.parse(s.billing.cancelAt) === end * 1000 : s.billing.cancelAt == null));
        const saved = row(org);
        check(saved.ending === cancel && saved.end === end && matchesPlan(state, saved, sub, "agency"));
      });
      if (cancel) {
        const day = utcDay(end);
        await page.getByText(`The plan ends on ${day}.`, { exact: false }).waitFor();
        stage = "AgentMail scheduled cancellation";
        const text = await mail("plan_canceled", (s) => s === "Your Papa. plan is set to end");
        check(text.includes(`The Agency plan for ${org.name} is set to end on ${day}.`) &&
          text.includes("Any overdue invoices still need to be paid."));
      } else {
        await page.getByText(/^The next payment is on /).waitFor();
        check(await page.getByText(/^The plan ends on /).count() === 0);
      }
    }
    console.log("ok    Portal cancellation, date, email and renewal");
  }

  async function cleanup() {
    async function attempt(label, remove) {
      try {
        await remove();
      } catch {
        console.error("FAIL  cleanup", label);
        process.exitCode = 1;
      }
    }
    await attempt("browser", async () => browser?.close());
    // Recover partial sign-ins, lost create responses and Checkout failures before the first webhook.
    let orgs = [];
    if (owner) await attempt("list temporary workspaces", () => {
      orgs = database(outputs, "app.user_sub", owner, `SELECT json_build_object('id', org_id)::text FROM org_memberships
        WHERE user_sub = current_setting('app.user_sub') AND role = 'owner'`);
    });
    for (const org of orgs) {
      await attempt("recover Checkout customer", () => {
        const customer = setup(org)?.customer ?? row(org)?.customer;
        if (customer) customers.set(customer, org.id);
      });
      await attempt("temporary workspace", () => {
        // These empty fixtures have no files. Remove before Stripe cancellation so teardown sends no plan mail.
        const removed = tenant(org, `DELETE FROM organisations WHERE id = current_setting('app.org_id')::uuid RETURNING 'true'::text`);
        check(removed);
      });
    }
    for (const [id, orgId] of customers) {
      await attempt("sandbox customer and subscriptions", async () => {
        const customer = await stripe(`customers/${id}`);
        if (customer.deleted) return;
        check(customer.livemode === false && customer.metadata.papa_org_id === orgId);
        // Stripe immediately cancels every subscription when the customer is deleted.
        check((await stripe(`customers/${id}`, "DELETE")).deleted);
      });
    }
    if (createdUser) await attempt("temporary Owner", () => aws("cognito-idp", "admin-delete-user", ...user));
  }

  let createdUser = false;
  try {
    stage = "create disposable Owner and sign in";
    const password = `E2e-${randomBytes(18).toString("base64url")}9aA`;
    const created = aws("cognito-idp", "admin-create-user", ...user, "--message-action", "SUPPRESS",
      "--user-attributes", `Name=email,Value=${email}`, "Name=email_verified,Value=true");
    createdUser = true;
    owner = created.User.Attributes.find((a) => a.Name === "sub")?.Value;
    check(owner);
    aws("cognito-idp", "admin-set-user-password", ...user, "--password", password, "--permanent");
    browser = await chromium.launch();
    const page = await browser.newPage({ locale: "en-US" });
    page.setDefaultTimeout(35_000);
    token = await signIn(page, outputs, email, password);
    check(token);
    const { orgs } = (await papa("orgs")).body;
    check(orgs.length === 1 && orgs[0].role === "owner");
    const org = orgs[0];
    check((await current(org)).locked === true);

    stage = "Team Checkout, AgentMail code and billing return";
    device = await checkout(page, org, web, email, readCode, async (path) => {
      const { customer, session } = setup(org);
      customers.set(customer, org.id);
      const checkout = await stripe(`checkout/sessions/${session}`);
      check(path.endsWith(`/${session}`) && checkout.livemode === false && checkout.customer === customer &&
        checkout.client_reference_id === org.id && checkout.mode === "subscription" && checkout.status === "open");
    });
    check(device);
    const initial = row(org);
    const team = await subscription(initial.subscription);
    stage = "flexible billing, paid Team and three brands";
    await verifyPlan(org, team, "team");
    check(team.latest_invoice.status === "paid" && team.latest_invoice.amount_paid > 0);
    console.log("ok    Checkout, billing return and flexible Team subscription");

    await upgrade(page, org, team);
    await cancellation(page, org, team.id);
    await failures(prices);
    check(inbox.read.length === 3 && inbox.read.every((item) => item.from === "mail"));
    console.log("ok    All three Papa. emails read in AgentMail");
  } finally {
    await cleanup();
  }
}

try {
  await run();
} catch {
  console.error("FAIL ", stage);
  process.exitCode = 1;
}
