#!/usr/bin/env node
// Makes Papa.'s Stripe products and prices. It creates what is missing and never deletes.
// Run:
//   STRIPE_SECRET_KEY=... node scripts/stripe-catalogue.mjs               (sandbox dry run)
//   STRIPE_SECRET_KEY=... node scripts/stripe-catalogue.mjs --apply       (sandbox apply)
//   STRIPE_SECRET_KEY=... node scripts/stripe-catalogue.mjs --live        (live dry run; restricted rk_live_ key only)
//   STRIPE_SECRET_KEY=... node scripts/stripe-catalogue.mjs --live --apply (live apply; requires owner approval)
/* global fetch, URLSearchParams */
import { pathToFileURL } from "node:url";

const TAX_CODE = "txcd_10103001";
const PRODUCT_IMAGE = "https://heypapa.pro/apple-touch-icon.png";
const API = "https://api.stripe.com/v1";
const API_VERSION = "2025-11-17.clover";
const MARK = "papa_catalogue";

// The app finds a price by its lookup key, so the keys are the same in the sandbox and live.
export const CATALOGUE = [
  { key: "solo", name: "Solo", amount: 4900, lookupKey: "papa_solo_monthly_usd" },
  { key: "team", name: "Team", amount: 12900, lookupKey: "papa_team_monthly_usd" },
  { key: "agency", name: "Agency", amount: 29900, lookupKey: "papa_agency_monthly_usd" },
  { key: "extra_brand", name: "Extra brand", amount: 2500, lookupKey: "papa_extra_brand_monthly_usd" },
];

export function keyMode(key, { live = false } = {}) {
  const match = /^(sk|rk)_(test|live)_/.exec(key ?? "");
  if (!match) return { ok: false, reason: "STRIPE_SECRET_KEY is not set, or is not a Stripe secret key." };
  const [, prefix, env] = match;
  if (live) {
    if (env !== "live") return { ok: false, reason: "--live requires a live key (rk_live_...)." };
    if (prefix !== "rk") return { ok: false, reason: "--live requires a restricted key (rk_live_...), not a full sk_live_ key." };
    return { ok: true, mode: "live" };
  }
  if (env === "live") return { ok: false, reason: "This is a live key. Pass --live explicitly with a restricted rk_live_ key." };
  return { ok: true, mode: "sandbox" };
}

function priceFaults(item, price, productId) {
  const faults = [];
  if (!price.active) faults.push("is archived");
  if (price.currency !== "usd") faults.push(`is in ${price.currency}, not usd`);
  if (price.unit_amount !== item.amount) faults.push(`is ${price.unit_amount}, not ${item.amount} cents`);
  if (price.tax_behavior !== "exclusive") faults.push("does not add tax on top");
  const r = price.recurring;
  if (!r || r.interval !== "month" || r.interval_count !== 1 || r.usage_type !== "licensed") faults.push("is not monthly");
  const owner = typeof price.product === "string" ? price.product : price.product?.id;
  if (owner !== productId) faults.push("belongs to a product outside the catalogue");
  return faults;
}

/** Compares the catalogue with what Stripe holds. Any conflict means: change nothing. */
export function plan({ products, prices }) {
  const actions = [];
  const conflicts = [];
  for (const item of CATALOGUE) {
    const marked = products.filter((p) => p.metadata?.[MARK] === item.key);
    const price = prices.find((p) => p.lookup_key === item.lookupKey);
    if (marked.length > 1) {
      conflicts.push(`${item.name}: ${marked.length} products carry the mark "${item.key}".`);
      continue;
    }
    const product = marked[0];
    if (product && !product.active) {
      conflicts.push(`${item.name}: its product is archived.`);
      continue;
    }
    if (price) {
      const faults = priceFaults(item, price, product?.id);
      if (faults.length) {
        conflicts.push(`${item.name}: the price "${item.lookupKey}" ${faults.join(", ")}.`);
        continue;
      }
    }
    if (!product) {
      actions.push({ type: "create-product", key: item.key, name: item.name });
    } else {
      const fields = {};
      if (product.name !== item.name) fields.name = item.name;
      const taxCode = typeof product.tax_code === "string" ? product.tax_code : product.tax_code?.id;
      if (taxCode !== TAX_CODE) fields.tax_code = TAX_CODE;
      if (!Array.isArray(product.images) || product.images[0] !== PRODUCT_IMAGE) fields["images[0]"] = PRODUCT_IMAGE;
      if (Object.keys(fields).length) actions.push({ type: "update-product", key: item.key, name: item.name, product: product.id, fields });
    }
    if (!price) actions.push({ type: "create-price", key: item.key, name: item.name, product: product?.id });
  }
  return conflicts.length ? { actions: [], conflicts } : { actions, conflicts };
}

async function stripe(key, method, path, params) {
  const body = params ? new URLSearchParams(params) : undefined;
  const url = method === "GET" && body ? `${API}/${path}?${body}` : `${API}/${path}`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Stripe-Version": API_VERSION },
    body: method === "GET" ? undefined : body,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Stripe ${method} ${path.split("/")[0]}: ${json.error?.message ?? res.status}`);
  return json;
}

async function readState(key) {
  const products = [];
  let after;
  do {
    const page = await stripe(key, "GET", "products", { limit: "100", ...(after ? { starting_after: after } : {}) });
    products.push(...page.data);
    after = page.has_more ? page.data.at(-1).id : undefined;
  } while (after);
  const query = new URLSearchParams({ limit: "100" });
  for (const item of CATALOGUE) query.append("lookup_keys[]", item.lookupKey);
  // With no "active" filter Stripe returns archived products and prices too, so the plan sees them.
  const prices = (await stripe(key, "GET", `prices?${query}`)).data;
  return { products, prices };
}

function describe(action) {
  if (action.type === "create-product") return `make the product "${action.name}" (tax code ${TAX_CODE}, image ${PRODUCT_IMAGE})`;
  if (action.type === "update-product") return `correct the product "${action.name}": ${Object.keys(action.fields).join(", ")}`;
  const item = CATALOGUE.find((i) => i.key === action.key);
  return `make the price "${item.lookupKey}": US$${(item.amount / 100).toFixed(2)} a month, tax on top`;
}

async function apply(key, actions) {
  const made = new Map();
  for (const action of actions) {
    const item = CATALOGUE.find((i) => i.key === action.key);
    if (action.type === "create-product") {
      const product = await stripe(key, "POST", "products", {
        name: item.name,
        tax_code: TAX_CODE,
        "images[0]": PRODUCT_IMAGE,
        [`metadata[${MARK}]`]: item.key,
      });
      made.set(item.key, product.id);
    } else if (action.type === "update-product") {
      await stripe(key, "POST", `products/${action.product}`, action.fields);
    } else {
      await stripe(key, "POST", "prices", {
        product: action.product ?? made.get(item.key),
        currency: "usd",
        unit_amount: String(item.amount),
        "recurring[interval]": "month",
        tax_behavior: "exclusive",
        lookup_key: item.lookupKey,
        [`metadata[${MARK}]`]: item.key,
      });
    }
    console.log(`done: ${describe(action)}`);
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const allowed = new Set(["--apply", "--live"]);
  const unknown = [...args].filter((arg) => !allowed.has(arg));
  if (unknown.length) {
    console.error(`Unknown argument: ${unknown.join(", ")}. Allowed flags: --apply, --live.`);
    process.exit(1);
  }
  const live = args.has("--live");
  const key = process.env.STRIPE_SECRET_KEY;
  const mode = keyMode(key, { live });
  if (!mode.ok) {
    console.error(mode.reason);
    process.exit(1);
  }
  console.log(`Stripe catalogue, ${mode.mode}, ${args.has("--apply") ? "apply" : "dry run"}`);
  const { actions, conflicts } = plan(await readState(key));
  if (conflicts.length) {
    for (const line of conflicts) console.error(`conflict: ${line}`);
    console.error("Nothing was changed. Settle each conflict in Stripe, then run again.");
    process.exit(1);
  }
  if (!actions.length) return console.log("The catalogue is complete. Nothing to do.");
  if (!args.has("--apply")) {
    for (const action of actions) console.log(`would ${describe(action)}`);
    return console.log(`${actions.length} changes. Run again with --apply to make them.`);
  }
  await apply(key, actions);
  const after = plan(await readState(key));
  if (after.conflicts.length || after.actions.length) {
    console.error("The catalogue is not complete after the run.");
    process.exit(1);
  }
  console.log("The catalogue is complete.");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
