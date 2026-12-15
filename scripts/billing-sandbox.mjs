import { CATALOGUE, plan } from "./stripe-catalogue.mjs";

export const events = [
  "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
  "checkout.session.completed", "invoice.paid", "invoice.payment_failed",
  "subscription_schedule.created", "subscription_schedule.updated", "subscription_schedule.released",
  "subscription_schedule.canceled", "subscription_schedule.completed",
  "charge.dispute.created", "charge.dispute.updated", "charge.dispute.closed",
  "charge.dispute.funds_withdrawn", "charge.dispute.funds_reinstated",
];

// Report only fixed labels. Stripe's responses can contain customer details and account identifiers.
export function drift({ portal, endpoints, products, prices, webhook }) {
  const faults = [];
  const features = portal?.features;
  if (!portal?.active || !portal.is_default || portal.livemode !== false) faults.push("default sandbox portal");
  if (features?.subscription_update?.enabled !== false) faults.push("plan changes must be off");
  if (!features?.subscription_cancel?.enabled || features.subscription_cancel.mode !== "at_period_end") faults.push("cancel at period end");
  if (!features?.payment_method_update?.enabled) faults.push("card updates");
  if (!features?.invoice_history?.enabled) faults.push("invoice history");
  const endpoint = endpoints.find((item) => item.url === webhook && item.status === "enabled" && item.livemode === false);
  const enabled = endpoint?.enabled_events ?? [];
  if (enabled.length !== events.length || events.some((event) => !enabled.includes(event))) faults.push("dev webhook and 16 event types");
  const { actions, conflicts } = plan({ products, prices });
  if (conflicts.length || actions.some((action) => action.type !== "update-product" || action.fields.tax_code) ||
      prices.length !== CATALOGUE.length || prices.some((p) => p.livemode !== false ||
        !products.some((product) => product.id === p.product && product.livemode === false))) {
    faults.push("monthly USD catalogue, lookup keys and exclusive SaaS tax");
  }
  return faults;
}

export function flexible(subscription) {
  return subscription?.livemode === false && subscription.billing_mode?.type === "flexible";
}

export function matchesPlan(state, row, sub, name, extraBrands = 0) {
  const cap = { solo: 1, team: 3, agency: 10 }[name];
  const lines = sub.items.data;
  return sub.livemode === false && sub.status === "active" && !sub.pending_update &&
    lines.length === (extraBrands ? 2 : 1) &&
    lines.some((line) => line.price.lookup_key === `papa_${name}_monthly_usd` && line.quantity === 1) &&
    (!extraBrands || lines.some((line) => line.price.lookup_key === "papa_extra_brand_monthly_usd" && line.quantity === extraBrands)) &&
    row?.subscription === sub.id && row.customer === sub.customer && row.plan === name && row.extra === extraBrands && row.status === "active" &&
    state.locked === false && state.readOnly === false && !state.house &&
    state.billing?.plan === name && state.billing.status === "active" && state.billing.extraBrands === extraBrands &&
    state.brands?.limit === cap + extraBrands;
}

export function matchesPreview(quote, card) {
  return quote.when === "now" && quote.amount > 0 && quote.prorationDate > 0 &&
    [quote.amount, quote.subtotal, quote.tax, quote.prorationDate].every(Number.isSafeInteger) &&
    typeof quote.currency === "string" && /^[a-z]{3}$/.test(quote.currency) &&
    typeof quote.paymentMethodToken === "string" && /^[a-f0-9]{64}$/.test(quote.paymentMethodToken) &&
    quote.paymentMethod?.type === "card" && quote.paymentMethod.brand === card.brand && quote.paymentMethod.last4 === card.last4 &&
    Object.keys(quote.paymentMethod).every((k) => ["type", "brand", "last4"].includes(k));
}

export function matchesInvoice(quote, invoice) {
  const taxes = invoice.total_taxes ?? invoice.total_tax_amounts ?? (invoice.total_taxes === null ? [] : null);
  return invoice.status === "paid" && invoice.currency === quote.currency && invoice.amount_paid === quote.amount &&
    invoice.amount_due === quote.amount && invoice.subtotal === quote.subtotal && Array.isArray(taxes) &&
    taxes.reduce((sum, line) => sum + line.amount, 0) === quote.tax;
}

export function matchesInsufficientFunds({ methodId, usedFallback, charges, intents }) {
  const attempts = charges.filter((charge) => charge.payment_method === methodId);
  if (attempts.some((charge) => charge.status === "succeeded")) return false;
  // Stripe can cancel the fallback card's off-session intent without creating a Charge.
  if (usedFallback) {
    return intents.some((intent) => intent.payment_method === methodId && intent.status === "canceled");
  }
  return attempts.some((charge) => charge.status === "failed" &&
    (charge.outcome?.reason === "insufficient_funds" || charge.payment_intent?.last_payment_error?.decline_code === "insufficient_funds"));
}

const messages = {
  payment_method_changed: "Your payment details changed. Check the new summary before you pay.",
  payment_failed: "Payment failed. Your plan is unchanged. Update your card on Stripe and try again.",
  authentication_required: "Your bank needs to confirm this payment. Complete the bank check on Stripe or use another card. Your plan is unchanged.",
};

export function safeRefusal({ status, body }, code) {
  return Object.hasOwn(messages, code) && status === (code === "payment_method_changed" ? 409 : 402) &&
    body?.error === code && body.message === messages[code] && Object.keys(body).length === 2;
}

export function confirmation(target, { when, amount, prorationDate, paymentMethodToken }) {
  return { ...target, when, amount, prorationDate, paymentMethodToken };
}

export function utcDay(seconds) {
  return new Date(seconds * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}
