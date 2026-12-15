import { createHash } from "node:crypto";
import type { OrgBillingInput, OrgBillingRecord, PapaStore } from "../store/repository.js";
import { hasTrialLeft } from "./lock.js";
import { STRIPE_API_VERSION } from "./stripe.js";

/**
 * The start of a purchase, and the way to Stripe's own page for card, invoices and cancel.
 *
 * Papa. never takes a card. It sends the Owner to Stripe's hosted Checkout with Stripe as the seller
 * (managed payments). Nothing here gives a workspace a plan: only Stripe's message does (stripe.ts).
 */

export type Plan = OrgBillingInput["plan"];
export const PLANS: readonly Plan[] = ["solo", "team", "agency"];
/** The lookup key of each plan's price at Stripe, for Checkout and for a change of plan. */
export const LOOKUP_KEY: Record<Plan, string> = { solo: "papa_solo_monthly_usd", team: "papa_team_monthly_usd", agency: "papa_agency_monthly_usd" };
/** Stripe's words for a subscription that is over for good. */
const ENDED = new Set(["canceled", "incomplete_expired"]);
/** The free days of Solo, once for a workspace. */
const SOLO_TRIAL_DAYS = 30;
/** Stripe's shortest life for a Checkout is 30 minutes. A short one leaves less time for a second purchase. */
const CHECKOUT_LIFE_SECONDS = 30 * 60;
/**
 * A try that is repeated inside this window is the same try to Stripe: it answers the same Checkout again and
 * makes no second one. So a Checkout lives 31 to 41 minutes.
 */
const SAME_TRY_SECONDS = 10 * 60;

/** Stripe no longer has the customer: the person asked Stripe to delete their data. */
export class StripeCustomerGoneError extends Error {
  constructor() {
    super("Stripe has no such customer.");
    this.name = "StripeCustomerGoneError";
  }
}

export interface StripeBilling {
  /** `idempotencyKey`: Stripe makes one object for one key, however often the call is repeated in 24 hours. */
  createCustomer(input: { orgId: string; name: string; idempotencyKey: string }): Promise<string>;
  createCheckoutSession(input: {
    orgId: string;
    customerId: string;
    plan: Plan;
    trialDays: number;
    successUrl: string;
    cancelUrl: string;
    /** Seconds since 1970. */
    expiresAt: number;
    idempotencyKey: string;
  }): Promise<{ id: string; url: string; expiresAt: number }>;
  /** Ends an open Checkout. "complete" when it was paid already and cannot be ended. */
  closeCheckoutSession(id: string): Promise<"expired" | "complete">;
  createPortalSession(input: { customerId: string; returnUrl: string }): Promise<string>;
}

export interface BillingConfig {
  stripe: StripeBilling;
  /** Changes of a plan the workspace has. Not there: the routes for a change answer 503. */
  change?: import("./change.js").StripePlanChange;
  /** The end of the plan of a workspace that is deleted. Not there: a delete leaves the plan as it is. */
  end?: import("./closed.js").StripePlanEnd;
  now?: () => number;
}

type Store = Pick<PapaStore, "withOrgBillingLock">;

export type CheckoutAnswer = { ok: true; url: string } | { ok: false; error: "plan_exists" | "checkout_in_progress" | "forbidden" | "try_again" };

const keyOf = (...parts: Array<string | number>) => `papa_${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 48)}`;

/** What a person of the workspace may see of the plan. No Stripe id. */
export function publicBilling(billing: OrgBillingRecord | null) {
  if (!billing) return null;
  const { plan, status, extraBrands, trialEnd, currentPeriodEnd, cancelAtPeriodEnd, cancelAt } = billing;
  return { plan, status, extraBrands, trialEnd, currentPeriodEnd, cancelAtPeriodEnd, ...(cancelAt ? { cancelAt } : {}), pending: billing.pending ?? null };
}

/**
 * Starts a Checkout for the workspace. The caller has checked that the person is its Owner. It runs under the
 * workspace's lock, so two presses at one moment make one customer and leave one open Checkout.
 */
export async function startCheckout(
  deps: { store: Store; billing: BillingConfig; webAppUrl: string },
  input: { orgId: string; orgName: string; plan: Plan },
): Promise<CheckoutAnswer> {
  const { stripe } = deps.billing;
  const nowSeconds = Math.floor((deps.billing.now?.() ?? Date.now()) / 1000);
  const base = deps.webAppUrl.replace(/\/$/, "");
  const answer = await deps.store.withOrgBillingLock<CheckoutAnswer>(input.orgId, async ({ billing, setup, house, hadHouse }) => {
    // A workspace on the free plan from Papa. buys nothing: its plan is taken away by hand first.
    if (house) return { answer: { ok: false, error: "plan_exists" } };
    if (billing && !ENDED.has(billing.status)) return { answer: { ok: false, error: "plan_exists" } };
    // A Checkout that is still open is ended first. One that was paid stays: Stripe's message is on its way.
    if (setup?.checkoutSessionId) {
      let closed;
      try {
        closed = await stripe.closeCheckoutSession(setup.checkoutSessionId);
      } catch (err) {
        console.error("stripe_checkout_failed", err instanceof Error ? err.name : "unknown");
        // Not known whether the old Checkout is ended: it is kept, and no new one is made.
        return { answer: { ok: false, error: "try_again" } };
      }
      if (closed === "complete") return { answer: { ok: false, error: "checkout_in_progress" } };
    }
    // Free days once for a workspace: one that had any plan before gets none.
    const trialDays = input.plan === "solo" && hasTrialLeft(billing, hadHouse) ? SOLO_TRIAL_DAYS : 0;
    // Every key below is the same when a try is repeated because its answer was lost (a timeout, a failed save),
    // and new when the workspace's state moved on. So a lost answer never leaves a second customer or Checkout.
    const window = Math.floor(nowSeconds / SAME_TRY_SECONDS);
    const after = [billing?.stripeSubscriptionId ?? "no plan", setup?.checkoutSessionId ?? "no checkout"];
    const session = (customerId: string) =>
      stripe.createCheckoutSession({
        orgId: input.orgId,
        customerId,
        plan: input.plan,
        trialDays,
        successUrl: `${base}/billing/return?workspace=${input.orgId}`,
        cancelUrl: `${base}/`,
        // A minute more than Stripe's shortest life, for a try at the last second of a window and a clock that differs.
        expiresAt: (window + 1) * SAME_TRY_SECONDS + CHECKOUT_LIFE_SECONDS + 60,
        idempotencyKey: keyOf("checkout", input.orgId, customerId, input.plan, trialDays, window, ...after),
      });
    const customer = (replaces: string) =>
      stripe.createCustomer({ orgId: input.orgId, name: input.orgName, idempotencyKey: keyOf("customer", input.orgId, replaces) });
    let customerId = setup?.stripeCustomerId;
    let made;
    try {
      customerId ??= await customer("first");
      try {
        made = await session(customerId);
      } catch (err) {
        if (!(err instanceof StripeCustomerGoneError)) throw err;
        customerId = await customer(customerId);
        made = await session(customerId);
      }
    } catch (err) {
      console.error("stripe_checkout_failed", err instanceof Error ? err.name : "unknown");
      // A known customer is kept, so the next try uses the same one. The old Checkout is ended: forget it.
      // With no customer known, the key of the first customer finds it again on the next try.
      return {
        answer: { ok: false, error: "try_again" },
        ...(customerId ? { setup: { stripeCustomerId: customerId, checkoutSessionId: null, checkoutExpiresAt: null } } : {}),
      };
    }
    return {
      answer: { ok: true, url: made.url },
      setup: { stripeCustomerId: customerId, checkoutSessionId: made.id, checkoutExpiresAt: new Date(made.expiresAt * 1000).toISOString() },
    };
  });
  // No answer: the workspace is closed or gone.
  return answer ?? { ok: false, error: "forbidden" };
}

/** The address of Stripe's page for the workspace's customer, or null when it has none. */
export async function openPortal(
  deps: { store: Pick<PapaStore, "getOrgBilling">; billing: BillingConfig; webAppUrl: string },
  orgId: string,
): Promise<string | null> {
  const billing = await deps.store.getOrgBilling(orgId);
  if (!billing) return null;
  try {
    return await deps.billing.stripe.createPortalSession({ customerId: billing.stripeCustomerId, returnUrl: `${deps.webAppUrl.replace(/\/$/, "")}/` });
  } catch (err) {
    if (err instanceof StripeCustomerGoneError) return null;
    throw err;
  }
}

/** One way to call Stripe with the stage's secret key. An answer of Stripe is never logged: it can name the customer. */
export function stripeClient(secretKey: () => Promise<string>) {
  const priceIds = new Map<string, string>();
  async function call(method: "GET" | "POST" | "DELETE", path: string, params: Array<[string, string]> = [], idempotencyKey?: string) {
    const query = new URLSearchParams(params).toString();
    const res = await fetch(`https://api.stripe.com/v1/${path}${method === "GET" && query ? `?${query}` : ""}`, {
      method,
      headers: {
        Authorization: `Bearer ${await secretKey()}`,
        "Stripe-Version": STRIPE_API_VERSION,
        ...(method !== "GET" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: method !== "GET" ? query : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { ok: res.ok, status: res.status, body };
  }
  const errorOf = (body: Record<string, unknown> | null) => (body?.error ?? {}) as { code?: string; param?: string };
  const fail = (what: string, status: number) => new Error(`Stripe answered ${status} for ${what}.`);

  /** The id of the active price with this lookup key. */
  async function priceId(key: string): Promise<string> {
    const kept = priceIds.get(key);
    if (kept) return kept;
    const res = await call("GET", "prices", [["lookup_keys[]", key], ["active", "true"], ["limit", "1"]]);
    const id = (res.body?.data as Array<{ id?: unknown }> | undefined)?.[0]?.id;
    if (!res.ok || typeof id !== "string") throw fail("a price", res.status);
    priceIds.set(key, id);
    return id;
  }

  return { call, errorOf, fail, priceId };
}

/** Talks to Stripe with the stage's secret key. An answer of Stripe is never logged: it can name the customer. */
export function createStripeBilling(secretKey: () => Promise<string>): StripeBilling {
  const { call, errorOf, fail, priceId: priceOf } = stripeClient(secretKey);
  const priceId = (plan: Plan) => priceOf(LOOKUP_KEY[plan]);
  return {
    async createCustomer({ orgId, name, idempotencyKey }) {
      const res = await call("POST", "customers", [["name", name.slice(0, 200)], ["metadata[papa_org_id]", orgId]], idempotencyKey);
      if (!res.ok || typeof res.body?.id !== "string") throw fail("a customer", res.status);
      return res.body.id;
    },
    async createCheckoutSession(input) {
      const params: Array<[string, string]> = [
        ["mode", "subscription"],
        ["managed_payments[enabled]", "true"],
        ["customer", input.customerId],
        ["line_items[0][price]", await priceId(input.plan)],
        ["line_items[0][quantity]", "1"],
        ["client_reference_id", input.orgId],
        ["metadata[papa_org_id]", input.orgId],
        // Stripe's message finds the workspace by this.
        ["subscription_data[metadata][papa_org_id]", input.orgId],
        ["success_url", input.successUrl],
        ["cancel_url", input.cancelUrl],
        ["expires_at", String(input.expiresAt)],
      ];
      if (input.trialDays > 0) {
        params.push(["subscription_data[trial_period_days]", String(input.trialDays)], ["payment_method_collection", "always"]);
      }
      const res = await call("POST", "checkout/sessions", params, input.idempotencyKey);
      if (!res.ok && errorOf(res.body).code === "resource_missing" && errorOf(res.body).param === "customer") throw new StripeCustomerGoneError();
      const { id, url, expires_at: expiresAt } = res.body ?? {};
      if (!res.ok || typeof id !== "string" || typeof url !== "string" || typeof expiresAt !== "number") throw fail("a Checkout", res.status);
      return { id, url, expiresAt };
    },
    async closeCheckoutSession(id) {
      if (!/^cs_[A-Za-z0-9_]{1,250}$/.test(id)) return "expired";
      const res = await call("POST", `checkout/sessions/${id}/expire`);
      if (res.ok || res.status === 404) return "expired";
      // Stripe refuses to end a Checkout that is not open. Read which it is.
      const now = await call("GET", `checkout/sessions/${id}`);
      if (now.status === 404) return "expired";
      if (!now.ok) throw fail("a Checkout", now.status);
      if (now.body?.status === "open") throw fail("the end of a Checkout", res.status);
      return now.body?.status === "complete" ? "complete" : "expired";
    },
    async createPortalSession({ customerId, returnUrl }) {
      const res = await call("POST", "billing_portal/sessions", [["customer", customerId], ["return_url", returnUrl]]);
      if (!res.ok && errorOf(res.body).code === "resource_missing") throw new StripeCustomerGoneError();
      if (!res.ok || typeof res.body?.url !== "string") throw fail("Stripe's page", res.status);
      return res.body.url;
    },
  };
}
