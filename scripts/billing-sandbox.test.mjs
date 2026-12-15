import { describe, expect, it } from "vitest";
import { CATALOGUE } from "./stripe-catalogue.mjs";
import { confirmation, drift, events, flexible, matchesInsufficientFunds, matchesInvoice, matchesPlan, matchesPreview, safeRefusal, utcDay } from "./billing-sandbox.mjs";

function mirror() {
  const webhook = "https://example.test/v1/stripe/webhook";
  const products = CATALOGUE.map((item) => ({
    id: item.key, name: item.name, livemode: false, active: true, tax_code: "txcd_10103001", metadata: { papa_catalogue: item.key },
  }));
  const prices = CATALOGUE.map((item) => ({
    livemode: false, lookup_key: item.lookupKey, unit_amount: item.amount, active: true,
    tax_behavior: "exclusive", currency: "usd", recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
    product: item.key,
  }));
  return {
    webhook, products, prices,
    endpoints: [{ url: webhook, status: "enabled", livemode: false, enabled_events: [...events] }],
    portal: {
      active: true, is_default: true, livemode: false,
      features: {
        subscription_update: { enabled: false }, subscription_cancel: { enabled: true, mode: "at_period_end" },
        invoice_history: { enabled: true }, payment_method_update: { enabled: true },
      },
    },
  };
}

describe("read-only Stripe parity", () => {
  it("matches the default portal, four prices and all 16 events on one endpoint", () => {
    expect(new Set(events).size).toBe(16);
    expect(drift(mirror())).toEqual([]);
    expect(flexible({ livemode: false, billing_mode: { type: "flexible" } })).toBe(true);
    expect(flexible({ livemode: false, billing_mode: { type: "classic" } })).toBe(false);
    expect(flexible({ livemode: true, billing_mode: { type: "flexible" } })).toBe(false);
  });

  const portal = "default sandbox portal";
  const webhook = "dev webhook and 16 event types";
  const catalogue = "monthly USD catalogue, lookup keys and exclusive SaaS tax";
  it.each([
    [portal, (s) => { s.portal.active = false; }],
    [portal, (s) => { s.portal.is_default = false; }],
    [portal, (s) => { s.portal.livemode = true; }],
    ["plan changes must be off", (s) => { s.portal.features.subscription_update.enabled = true; }],
    ["cancel at period end", (s) => { s.portal.features.subscription_cancel.mode = "immediately"; }],
    ["cancel at period end", (s) => { s.portal.features.subscription_cancel.enabled = false; }],
    ["invoice history", (s) => { s.portal.features.invoice_history.enabled = false; }],
    ["card updates", (s) => { s.portal.features.payment_method_update.enabled = false; }],
    [webhook, (s) => { s.endpoints[0].url = "private"; }],
    [webhook, (s) => { s.endpoints[0].enabled_events[0] = "private"; }],
    [webhook, (s) => { s.endpoints[0].enabled_events.push("private"); }],
    [webhook, (s) => { s.endpoints[0].status = "disabled"; }],
    [webhook, (s) => { s.endpoints[0].livemode = true; }],
    [catalogue, (s) => { s.prices[0].lookup_key = "private"; }],
    [catalogue, (s) => { s.prices[1].tax_behavior = "inclusive"; }],
    [catalogue, (s) => { s.products[2].tax_code = "private"; }],
    [catalogue, (s) => { s.prices[3].unit_amount++; }],
    [catalogue, (s) => { s.prices[0].currency = "gbp"; }],
    [catalogue, (s) => { s.prices[0].active = false; }],
    [catalogue, (s) => { s.prices[0].recurring.interval = "year"; }],
    [catalogue, (s) => { s.prices[0].livemode = true; }],
    [catalogue, (s) => { s.products[0].livemode = true; }],
    [catalogue, (s) => { s.products.push({ ...s.products[0], id: "unpriced" }); }],
    [catalogue, (s) => { s.prices.pop(); }],
  ])("reports only the fixed label %s (%#)", (label, change) => {
    const state = mirror();
    change(state);
    expect(drift(state)).toEqual([label]);
  });
});

describe("billing acceptance checks", () => {
  const card = { brand: "visa", last4: "4242" };
  const quote = {
    amount: 900, subtotal: 800, tax: 100, currency: "usd", when: "now", prorationDate: 1,
    paymentMethod: { type: "card", ...card }, paymentMethodToken: "a".repeat(64),
  };
  it("binds a safe card preview to the exact paid invoice and submitted quote", () => {
    expect(matchesPreview(quote, card)).toBe(true);
    expect(matchesPreview({ ...quote, paymentMethodToken: "" }, card)).toBe(false);
    expect(matchesPreview({ ...quote, paymentMethod: { ...quote.paymentMethod, id: "private" } }, card)).toBe(false);
    expect(matchesPreview(quote, { ...card, last4: "4444" })).toBe(false);
    const invoice = { status: "paid", subtotal: 800, total_taxes: [{ amount: 25 }, { amount: 75 }], currency: "usd", amount_paid: 900, amount_due: 900 };
    expect(matchesInvoice(quote, invoice)).toBe(true);
    for (const field of ["amount_paid", "amount_due", "subtotal", "total_taxes"]) {
      expect(matchesInvoice(quote, { ...invoice, [field]: null })).toBe(false);
    }
    expect(confirmation({ plan: "team", extraBrands: 1 }, quote)).toEqual({
      plan: "team", extraBrands: 1, amount: 900, when: "now", prorationDate: 1, paymentMethodToken: quote.paymentMethodToken,
    });
    expect(utcDay(Date.parse("2027-01-05T23:59:59Z") / 1000)).toBe("5 January 2027");
  });

  it("requires a failed charge with an insufficient-funds reason on the direct card", () => {
    const previous = { payment_method: "previous", status: "failed", outcome: { reason: "insufficient_funds" } };
    const failed = { payment_method: "current", status: "failed" };
    const matches = (charge) => matchesInsufficientFunds({ methodId: "current", usedFallback: false, charges: [previous, charge] });
    expect(matches({ ...failed, outcome: { reason: "insufficient_funds" } })).toBe(true);
    expect(matches({ ...failed, payment_intent: { last_payment_error: { decline_code: "insufficient_funds" } } })).toBe(true);
    expect(matches({ ...failed, outcome: { reason: "generic_decline" } })).toBe(false);
    expect(matches({ ...failed, status: "pending", outcome: { reason: "insufficient_funds" } })).toBe(false);
  });

  it("accepts a cancelled fallback intent without a new charge and rejects success on that card", () => {
    const charges = [
      { payment_method: "previous", status: "failed", outcome: { reason: "generic_decline" } },
      { payment_method: "initial", status: "succeeded" },
    ];
    const input = { methodId: "current", usedFallback: true, charges };
    const cancelled = { payment_method: "current", status: "canceled" };
    const intents = [{ payment_method: "previous", status: "canceled" }, cancelled];
    expect(matchesInsufficientFunds({ ...input, intents })).toBe(true);
    expect(matchesInsufficientFunds({ ...input, intents: intents.slice(0, 1) })).toBe(false);
    expect(matchesInsufficientFunds({ ...input, intents: [{ ...cancelled, status: "requires_action" }] })).toBe(false);
    const paid = { payment_method: "current", status: "succeeded" };
    expect(matchesInsufficientFunds({ ...input, intents, charges: [...charges, paid] })).toBe(false);
  });

  it("requires a distinct 3D Secure refusal even after an insufficient-funds decline", () => {
    const body = {
      error: "authentication_required",
      message: "Your bank needs to confirm this payment. Complete the bank check on Stripe or use another card. Your plan is unchanged.",
    };
    expect(safeRefusal({ status: 402, body }, "authentication_required")).toBe(true);
    expect(safeRefusal({ status: 402, body: { ...body, error: "payment_failed" } }, "authentication_required")).toBe(false);
    expect(safeRefusal({ status: 402, body: { ...body, payment_intent: {} } }, "authentication_required")).toBe(false);
  });

  it("rejects raw fields, unsafe copy and incorrect HTTP status", () => {
    const body = { error: "payment_failed", message: "Payment failed. Your plan is unchanged. Update your card on Stripe and try again." };
    expect(safeRefusal({ status: 402, body }, body.error)).toBe(true);
    expect(safeRefusal({ status: 409, body }, body.error)).toBe(false);
    expect(safeRefusal({ status: 402, body: { ...body, message: "raw" } }, body.error)).toBe(false);
    expect(safeRefusal({ status: 402, body: { ...body, details: "raw" } }, body.error)).toBe(false);
  });

  it("requires agreement between Stripe, the tenant row and the effective brand limit", () => {
    const billing = { plan: "solo", extraBrands: 0, status: "active" };
    const state = { billing, locked: false, readOnly: false, brands: { limit: 1 } };
    const row = { plan: "solo", status: "active", extra: 0, subscription: "first", customer: "current" };
    const sub = { id: "first", customer: "current", status: "active", livemode: false, items: { data: [{ price: { lookup_key: CATALOGUE[0].lookupKey }, quantity: 1 }] } };
    expect(matchesPlan(state, row, sub, "solo")).toBe(true);
    expect(matchesPlan({ ...state, brands: { limit: 4 } }, row, sub, "solo")).toBe(false);
    expect(matchesPlan(state, { ...row, extra: 1 }, sub, "solo")).toBe(false);
    expect(matchesPlan(state, row, { ...sub, pending_update: {} }, "solo")).toBe(false);
  });
});
