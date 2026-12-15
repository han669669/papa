import type { stripeClient } from "./checkout.js";
import type { StripeSubscription } from "./stripe.js";

export interface PaymentDisplay {
  type: string;
  brand?: string;
  last4?: string;
}

export interface ResolvedMethod {
  /** Server only. Two different methods can have the same last four digits. */
  identity: string;
  display: PaymentDisplay;
  differentDefault: boolean;
}

type Card = { brand?: string; last4?: string };
type Method = Card & { id: string; object: string; type?: string; card?: Card | null; [key: string]: unknown };
type Defaults = { default_payment_method: Method | null; default_source: Method | null };
type Expanded = Defaults & {
  id: string;
  metadata: StripeSubscription["metadata"];
  customer: { id: string; invoice_settings: Pick<Defaults, "default_payment_method">; default_source: Method | null };
};

/** Read both defaults together. Managed Payments only lets the customer change the plan's card in the portal. */
export async function readPaymentMethod(call: ReturnType<typeof stripeClient>["call"], subscription: StripeSubscription): Promise<ResolvedMethod | null> {
  const res = await call("GET", `subscriptions/${subscription.id}`, [
    ["expand[]", "default_payment_method"],
    ["expand[]", "default_source"],
    ["expand[]", "customer.invoice_settings.default_payment_method"],
    ["expand[]", "customer.default_source"],
  ]);
  const current = res.body as Expanded | null;
  const customerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
  if (!res.ok || current?.id !== subscription.id || current.customer?.id !== customerId || current.metadata?.papa_org_id !== subscription.metadata.papa_org_id) {
    throw new Error("Cannot verify the payment method.");
  }
  const plan = current.default_payment_method ?? current.default_source;
  const account = current.customer.invoice_settings.default_payment_method ?? current.customer.default_source;
  const method = plan ?? account;
  if (!method) return null;
  const type = method.object === "card" ? "card" : method.type ?? method.object;
  // A failed expansion must never silently fall through to a different card.
  if (!method.id || typeof type !== "string" || !/^[a-z][a-z0-9_]*$/.test(type)) throw new Error("Unknown payment method.");
  const display: PaymentDisplay = { type };
  if (type === "card") {
    const card = method.card ?? method;
    if (typeof card.last4 !== "string" || !/^\d{4}$/.test(card.last4)) throw new Error("Unknown card.");
    display.last4 = card.last4;
    if (typeof card.brand === "string") display.brand = card.brand;
  } else {
    // Bank debits have a type-specific last4. Legacy bank sources store it directly.
    const details = method[type];
    const last4 = details && typeof details === "object" && "last4" in details ? details.last4 : method.last4;
    if (typeof last4 === "string" && /^[a-z0-9]{4}$/i.test(last4)) display.last4 = last4;
  }
  return {
    identity: JSON.stringify([method.id, account?.id, display]),
    display,
    differentDefault: Boolean(plan && account && plan.id !== account.id),
  };
}
