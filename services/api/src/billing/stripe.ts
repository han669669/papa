import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { OrgBillingInput, OrgBillingRecord, PapaStore } from "../store/repository.js";
import { planMailsFor } from "./plan-mail.js";
import type { SecretReader } from "./secrets.js";

/**
 * Stripe's messages to Papa. (Stripe calls them webhook events).
 *
 * The route has no sign-in: the signature is the only door. A message is never trusted for state. It only
 * names a subscription; Papa. reads that subscription from Stripe and keeps what Stripe says now. So a
 * message that comes twice, late or in the wrong order ends in the same row.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_ID = /^evt_[A-Za-z0-9_]{1,250}$/;
const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]{1,250}$/;
const DISPUTE_ID = /^(du|dp)_[A-Za-z0-9]{1,250}$/;
const CUSTOMER_ID = /^cus_[A-Za-z0-9]{1,250}$/;
const TOLERANCE_SECONDS = 300;
export const STRIPE_API_VERSION = "2025-11-17.clover";

/** The lookup keys of scripts/stripe-catalogue.mjs. */
const PLAN_BY_LOOKUP_KEY = new Map<string, OrgBillingInput["plan"]>([
  ["papa_solo_monthly_usd", "solo"],
  ["papa_team_monthly_usd", "team"],
  ["papa_agency_monthly_usd", "agency"],
]);
/** Stripe's words for a subscription that is over for good. */
const ENDED = new Set(["canceled", "incomplete_expired"]);
export const EXTRA_BRAND_LOOKUP_KEY = "papa_extra_brand_monthly_usd";

export interface StripeEvent {
  id: string;
  type: string;
  livemode?: boolean;
  data?: { object?: Record<string, unknown> };
}

export interface StripeSubscription {
  id: string;
  status: string;
  customer: string | { id: string };
  livemode: boolean;
  cancel_at_period_end: boolean;
  /** Flexible billing / Customer Portal can schedule cancellation via `cancel_at` while leaving `cancel_at_period_end` false. */
  cancel_at?: number | null;
  trial_end: number | null;
  metadata: Record<string, string>;
  /** The card object when the reader asks Stripe to expand it; else an id or nothing. */
  default_payment_method?: string | { card?: { fingerprint?: string | null } | null } | null;
  items: { data: Array<{ id?: string; quantity?: number; current_period_end: number; price: { id?: string; lookup_key: string | null } }> };
  /** The plan of what comes next, when the reader asks Stripe to expand it; else an id or nothing. */
  schedule?: string | StripeSchedule | null;
}

export interface StripeSchedule {
  id: string;
  status: string;
  phases: Array<{ start_date: number; items: Array<{ quantity?: number; price: string | { lookup_key: string | null } }> }>;
}

/** A dispute as Stripe has it, read with the charge and its customer. */
export interface StripeDispute {
  id: string;
  created?: number;
  status: string;
  livemode: boolean;
  charge?: string | { customer?: string | { id?: string; deleted?: boolean; metadata?: Record<string, string> } | null } | null;
}

export interface StripeWebhookConfig {
  /** The signing secret of this route. */
  webhookSecret: () => Promise<string>;
  /** The subscription as Stripe has it now, or null when Stripe has none with this id. */
  fetchSubscription: (id: string) => Promise<StripeSubscription | null>;
  /** Ends the free trial of a subscription now. Stripe then charges the first month at once. */
  endTrial: (id: string) => Promise<void>;
  /** The dispute as Stripe has it now, with its charge and customer, or null when Stripe has none with this id. */
  fetchDispute: (id: string, untilMs?: number) => Promise<StripeDispute | null>;
  now?: () => number;
}

/** True when Stripe signed exactly these bytes with this secret in the last 5 minutes. */
export function verifyStripeSignature(rawBody: Uint8Array, header: string | undefined, secret: string, nowMs: number): boolean {
  if (!header || !secret) return false;
  let at: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [key, value] = part.trim().split("=", 2);
    if (key === "t" && value && /^\d{1,12}$/.test(value)) at = Number(value);
    if (key === "v1" && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (at === undefined || signatures.length === 0) return false;
  if (Math.abs(nowMs / 1000 - at) > TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${at}.`).update(rawBody).digest();
  return signatures.some((signature) => timingSafeEqual(expected, Buffer.from(signature, "hex")));
}

/** The subscription a message is about, or null. The id goes into an address at Stripe, so its shape is checked. */
export function subscriptionIdOf(event: StripeEvent): string | null {
  const object = event.data?.object;
  if (!object) return null;
  let id: unknown;
  if (object.object === "subscription") id = object.id;
  else if (object.object === "checkout.session") id = object.subscription;
  // A change that waits for the end of the paid month. A schedule that was let go names its subscription apart.
  else if (object.object === "subscription_schedule") id = object.subscription ?? object.released_subscription;
  else if (object.object === "invoice") {
    const parent = object.parent as { subscription_details?: { subscription?: unknown } } | null | undefined;
    id = parent?.subscription_details?.subscription ?? object.subscription;
  }
  return typeof id === "string" && SUBSCRIPTION_ID.test(id) ? id : null;
}

/** The dispute a message is about, or null. The id goes into an address at Stripe, so its shape is checked. */
export function disputeIdOf(event: StripeEvent): string | null {
  const object = event.data?.object;
  if (!object || object.object !== "dispute") return null;
  return typeof object.id === "string" && DISPUTE_ID.test(object.id) ? object.id : null;
}

/**
 * Stripe's words for a dispute that holds the workspace read-only: the bank took the money back and the case
 * is not decided. A question from the bank before a dispute (Stripe's `warning_` words) takes no money and
 * does not; neither does a dispute that is won, lost or was prevented.
 */
const DISPUTE_OPEN = new Set(["needs_response", "under_review", "appeal_needs_response", "appeal_under_review"]);

/** True while Stripe has not decided the dispute. */
export function disputeIsOpen(dispute: Pick<StripeDispute, "status">): boolean {
  return DISPUTE_OPEN.has(dispute.status);
}

/** Whose dispute it is and whether it is open, or null when its payment is not of a workspace of Papa. */
export function disputeOf(dispute: StripeDispute): { orgId: string; customerId: string; id: string; open: boolean } | null {
  const customer = typeof dispute.charge === "object" ? dispute.charge?.customer : null;
  if (!customer || typeof customer !== "object" || customer.deleted) return null;
  const orgId = customer.metadata?.papa_org_id;
  if (!orgId || !UUID.test(orgId) || typeof customer.id !== "string" || !CUSTOMER_ID.test(customer.id) || !DISPUTE_ID.test(dispute.id)) return null;
  return { orgId: orgId.toLowerCase(), customerId: customer.id, id: dispute.id, open: disputeIsOpen(dispute) };
}

/** True when Stripe has scheduled this subscription to end (either via `cancel_at_period_end` or `cancel_at`). */
export function subscriptionCancelsAtEnd(subscription: Pick<StripeSubscription, "cancel_at_period_end" | "cancel_at">): boolean {
  return Boolean(subscription.cancel_at_period_end || (typeof subscription.cancel_at === "number" && subscription.cancel_at > 0));
}

/** What Papa. keeps of a subscription, or null when it is not one of Papa.'s plans for a workspace. */
export function billingFromSubscription(subscription: StripeSubscription): { orgId: string; billing: OrgBillingInput } | null {
  const orgId = subscription.metadata?.papa_org_id;
  if (!orgId || !UUID.test(orgId)) return null;
  const plans = subscription.items.data.filter((item) => PLAN_BY_LOOKUP_KEY.has(item.price.lookup_key ?? ""));
  if (plans.length !== 1) return null;
  const planItem = plans[0]!;
  const extra = subscription.items.data.find((item) => item.price.lookup_key === EXTRA_BRAND_LOOKUP_KEY);
  const customer = typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
  const plan = PLAN_BY_LOOKUP_KEY.get(planItem.price.lookup_key!)!;
  return {
    orgId: orgId.toLowerCase(),
    billing: {
      stripeCustomerId: customer,
      stripeSubscriptionId: subscription.id,
      plan,
      status: subscription.status,
      extraBrands: extra?.quantity ?? 0,
      trialEnd: subscription.trial_end ? new Date(subscription.trial_end * 1000).toISOString() : null,
      currentPeriodEnd: new Date(planItem.current_period_end * 1000).toISOString(),
      cancelAtPeriodEnd: subscriptionCancelsAtEnd(subscription),
      ...(typeof subscription.cancel_at === "number" && subscription.cancel_at > 0
        ? { cancelAt: new Date(subscription.cancel_at * 1000).toISOString() }
        : {}),
      pending: pendingChange(subscription, planItem.current_period_end, plan, extra?.quantity ?? 0),
    },
  };
}

/** What the plan becomes at the end of the paid month, read from the subscription's schedule at Stripe. */
function pendingChange(subscription: StripeSubscription, periodEnd: number, plan: OrgBillingInput["plan"], extraBrands: number): OrgBillingInput["pending"] {
  const schedule = subscription.schedule;
  if (!schedule || typeof schedule !== "object" || schedule.status !== "active" || !Array.isArray(schedule.phases)) return null;
  const next = schedule.phases.filter((phase) => phase.start_date >= periodEnd).sort((a, b) => a.start_date - b.start_date)[0];
  if (!next) return null;
  const keyOf = (item: (typeof next.items)[number]) => (typeof item.price === "object" ? item.price.lookup_key ?? "" : "");
  const plans = next.items.filter((item) => PLAN_BY_LOOKUP_KEY.has(keyOf(item)));
  if (plans.length !== 1) return null;
  const then = { plan: PLAN_BY_LOOKUP_KEY.get(keyOf(plans[0]!))!, extraBrands: next.items.find((item) => keyOf(item) === EXTRA_BRAND_LOOKUP_KEY)?.quantity ?? 0 };
  if (then.plan === plan && then.extraBrands === extraBrands) return null;
  return { ...then, at: new Date(next.start_date * 1000).toISOString() };
}

/**
 * What Papa. keeps of the card of a subscription: a hash of Stripe's fingerprint, which is the same for one
 * card number on every customer, also when the card comes from Link. Null when Stripe shows no card.
 */
export function trialCardHash(subscription: StripeSubscription): string | null {
  const method = subscription.default_payment_method;
  const fingerprint = method && typeof method === "object" ? method.card?.fingerprint : null;
  if (typeof fingerprint !== "string" || !fingerprint) return null;
  return createHash("sha256").update(`papa.trial_card:${fingerprint}`).digest("hex");
}

export type WebhookAnswer = { status: 200; body: { received: true }; committed?: boolean } | { status: 400; body: { error: "bad_signature" | "bad_event" } };

/**
 * Handles one message. It throws when Stripe or the database cannot be reached: the route then answers 500
 * and Stripe sends the message again. The message is kept as handled only after the work is done.
 */
export async function handleStripeWebhook(
  deps: { store: Pick<PapaStore, "hasStripeEvent" | "recordStripeEvent" | "updateOrgBilling" | "setOrgDispute" | "claimTrialCard">; stripe: StripeWebhookConfig; live: boolean; note?: (line: string) => void },
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
): Promise<WebhookAnswer> {
  const now = deps.stripe.now?.() ?? Date.now();
  if (!verifyStripeSignature(rawBody, signatureHeader, await deps.stripe.webhookSecret(), now)) {
    return { status: 400, body: { error: "bad_signature" } };
  }
  let event: StripeEvent;
  try {
    event = JSON.parse(new TextDecoder().decode(rawBody)) as StripeEvent;
  } catch {
    return { status: 400, body: { error: "bad_event" } };
  }
  if (typeof event?.id !== "string" || !EVENT_ID.test(event.id) || typeof event.type !== "string" || event.type.length > 100) {
    return { status: 400, body: { error: "bad_event" } };
  }
  const done: WebhookAnswer = { status: 200, body: { received: true } };
  const note = (outcome: string) => (deps.note ?? console.log)(`stripe_event ${event.id} ${event.type} ${outcome}`);

  // The sandbox belongs to a11-dev and the live account to production. A message from the other one is not kept.
  if (Boolean(event.livemode) !== deps.live) {
    note("wrong_mode");
    return done;
  }
  if (await deps.store.hasStripeEvent(event.id)) {
    note("repeat");
    return done;
  }
  let outcome = "no_subscription";
  const disputeId = disputeIdOf(event);
  if (disputeId) {
    // As for a plan: the message only names the dispute. Stripe says whose it is and whether it is open, and
    // says it again inside the workspace's lock, so a late or repeated message ends in the same row.
    const read = async () => {
      const dispute = await deps.stripe.fetchDispute(disputeId);
      return dispute && dispute.livemode === deps.live ? dispute : null;
    };
    const seen = await read();
    const first = seen ? disputeOf(seen) : null;
    if (first) {
      const kept = await deps.store.setOrgDispute(first.orgId, { id: event.id, type: event.type }, async (current) => {
        const dispute = await read();
        if (!dispute) return null;
        // A dispute that is kept as open was trusted when it was kept: it is taken away once Stripe says it is
        // closed, also when the workspace pays with another customer by then.
        if (!disputeIsOpen(dispute) && current?.openDisputes?.includes(dispute.id)) return { id: dispute.id, open: false };
        const now = disputeOf(dispute);
        // The customer must be the one this workspace pays with: a customer's own note is not proof alone.
        if (!now || now.orgId !== first.orgId || current?.stripeCustomerId !== now.customerId) return null;
        return { id: now.id, open: now.open };
      });
      // The message came before the one that brings the plan: Stripe sends it again, and nothing is marked.
      if (kept === "no_plan" && first.open) throw new Error("A dispute came before its plan.");
      note(`dispute ${kept}`);
      return kept === "saved" ? { ...done, committed: true } : done;
    }
    outcome = "not_ours";
  }
  const subscriptionId = disputeId ? null : subscriptionIdOf(event);
  if (subscriptionId) {
    const read = planReader(deps, subscriptionId);
    // The first read only says which workspace. The store then takes that workspace's lock and reads Stripe
    // again inside it, so of two messages at one moment the later read is the later write.
    const first = await read();
    if (!first) outcome = "not_ours";
    else {
      // The message is marked as handled in the same unit as the write, so two copies at one moment write once.
      let trial = "";
      outcome = await deps.store.updateOrgBilling(
        first.orgId,
        { id: event.id, type: event.type },
        planNext(deps, read, first.orgId, (word) => (trial = word)),
        (before, after) => planMailsFor(before, after, event.id),
      );
      note(outcome + trial);
      return outcome === "saved" ? { ...done, committed: true } : done;
    }
  }
  await deps.store.recordStripeEvent(event.id, event.type);
  note(outcome);
  return done;
}

type PlanDeps = { store: Pick<PapaStore, "claimTrialCard">; stripe: Pick<StripeWebhookConfig, "fetchSubscription" | "endTrial">; live: boolean };

/** Reads one subscription from Stripe as Papa. keeps it, or null when it is not a plan of a workspace on this stage. */
export function planReader(deps: Pick<PlanDeps, "stripe" | "live">, subscriptionId: string) {
  return async () => {
    const subscription = await deps.stripe.fetchSubscription(subscriptionId);
    const ours = subscription && subscription.livemode === deps.live ? billingFromSubscription(subscription) : null;
    return ours && subscription ? { ...ours, subscription } : null;
  };
}

/**
 * The step that runs under a workspace's lock, for a message from Stripe and for the check against Stripe:
 * it reads Stripe again and answers the plan to keep, or null to keep the row as it is.
 */
export function planNext(deps: PlanDeps, read: ReturnType<typeof planReader>, orgId: string, trial: (word: string) => void = () => {}) {
  return async (current: OrgBillingRecord | null): Promise<OrgBillingInput | null> => {
    let now = await read();
    if (!now || now.orgId !== orgId) return null;
    // One free trial per card (owner, 09-12-2026). Stripe does not enforce it, and the card is known only
    // after Checkout. The card of every subscription that has or had a trial is kept, also when the
    // trial was cancelled before this message came. A card that had a trial before, on a trial that
    // still runs: the trial ends now and Stripe charges the first month. If Stripe cannot be reached this
    // throws, the message comes again, and the answer for this subscription is the same then.
    if (now.billing.trialEnd) {
      const cardHash = trialCardHash(now.subscription);
      if (!cardHash) trial(" trial_card_unknown");
      else if ((await deps.store.claimTrialCard({ subscriptionId: now.billing.stripeSubscriptionId, cardHash, orgId: now.orgId })) === "repeat" && now.billing.status === "trialing") {
        await deps.stripe.endTrial(now.billing.stripeSubscriptionId);
        trial(" trial_card_repeat");
        now = await read();
        if (!now || now.orgId !== orgId) return null;
      }
    }
    // An ended subscription never replaces another one: a late message about an old subscription must
    // not cancel the workspace's new one.
    if (current && current.stripeSubscriptionId !== now.billing.stripeSubscriptionId && ENDED.has(now.billing.status)) return null;
    return now.billing;
  };
}

/** Read up to 1,000 records in a time range. Only an explicit end of the list proves a complete scan. */
async function stripePages<T extends { id: string }>(
  secretKey: SecretReader,
  resource: "disputes" | "subscriptions",
  query: URLSearchParams,
  untilMs: number,
  consume: (item: T) => void,
) {
  const validId = resource === "disputes" ? DISPUTE_ID : SUBSCRIPTION_ID;
  query.set("limit", "100");
  const minimumPageMs = 500;
  if (untilMs - Date.now() < minimumPageMs) return { cut: true };
  const key = await secretKey(untilMs);
  for (let page = 0; page < 10; page++) {
    const left = untilMs - Date.now();
    if (left < minimumPageMs) break;
    const res = await fetch(`https://api.stripe.com/v1/${resource}?${query}`, {
      headers: { Authorization: `Bearer ${key}`, "Stripe-Version": STRIPE_API_VERSION },
      signal: AbortSignal.timeout(Math.min(10_000, left)),
    });
    // The answer is not logged: an error body can name a customer.
    if (!res.ok) throw new Error(`Stripe answered ${res.status} for the list of ${resource}.`);
    const body = (await res.json()) as { data?: Array<T | null | undefined>; has_more?: boolean };
    const items = Array.isArray(body.data) ? body.data : [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      consume(item);
    }
    if (body.has_more === false) return { cut: false };
    const lastValid = [...items].reverse().find((item): item is T => Boolean(item && typeof item === "object"));
    const last = lastValid?.id;
    if (!last || !validId.test(last) || last === query.get("starting_after")) break;
    query.set("starting_after", last);
  }
  return { cut: true };
}

/** Lists the subscriptions that started at Stripe since a moment, of every state. */
export function createStripeSubscriptionLister(secretKey: SecretReader): (sinceMs: number, untilMs: number) => Promise<{ subscriptions: StripeSubscription[]; cut: boolean }> {
  return async (sinceMs, untilMs) => {
    const subscriptions: StripeSubscription[] = [];
    const query = new URLSearchParams({ status: "all", "created[gte]": String(Math.floor(sinceMs / 1000)) });
    const { cut } = await stripePages<StripeSubscription>(secretKey, "subscriptions", query, untilMs, (sub) => subscriptions.push(sub));
    return { subscriptions, cut };
  };
}

/** Recalculate after key retrieval, including on the second read under the workspace lock. */
function stripeTimeout(untilMs?: number) {
  const left = untilMs === undefined ? 10_000 : untilMs - Date.now();
  if (left <= 0) throw new Error("Stripe request deadline reached.");
  return AbortSignal.timeout(Math.min(10_000, left));
}

/** Reads a subscription from Stripe with the stage's secret key. */
export function createStripeSubscriptionReader(secretKey: SecretReader, untilMs?: number): StripeWebhookConfig["fetchSubscription"] {
  return async (id) => {
    if (!SUBSCRIPTION_ID.test(id)) return null;
    const res = await fetch(`https://api.stripe.com/v1/subscriptions/${id}?expand[]=default_payment_method&expand[]=schedule.phases.items.price`, {
      headers: { Authorization: `Bearer ${await secretKey(untilMs)}`, "Stripe-Version": STRIPE_API_VERSION },
      signal: stripeTimeout(untilMs),
    });
    if (res.status === 404) return null;
    // The answer is not logged: an error body can name the customer.
    if (!res.ok) throw new Error(`Stripe answered ${res.status} for a subscription.`);
    return (await res.json()) as StripeSubscription;
  };
}

/** Ends a free trial at Stripe with the stage's secret key. A second call for one subscription changes nothing more. */
export function createStripeTrialEnder(secretKey: SecretReader, untilMs?: number): StripeWebhookConfig["endTrial"] {
  return async (id) => {
    if (!SUBSCRIPTION_ID.test(id)) throw new Error("Not a subscription id.");
    const res = await fetch(`https://api.stripe.com/v1/subscriptions/${id}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await secretKey(untilMs)}`,
        "Stripe-Version": STRIPE_API_VERSION,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `papa-end-trial-${id}`,
      },
      body: "trial_end=now",
      signal: stripeTimeout(untilMs),
    });
    // The answer is not logged: an error body can name the customer.
    if (!res.ok) throw new Error(`Stripe answered ${res.status} for the end of a trial.`);
  };
}

/** Discovery only. Keep references to open cases, never evidence or other customer data. */
export function createStripeDisputeLister(secretKey: SecretReader) {
  return async (sinceMs: number, untilMs: number, beforeMs?: number) => {
    const disputes: Array<{ orgId: string; id: string; livemode: boolean }> = [];
    const query = new URLSearchParams({
      "created[gte]": String(Math.floor(sinceMs / 1000)),
      "expand[]": "data.charge.customer",
    });
    if (beforeMs !== undefined) query.set("created[lt]", String(Math.floor(beforeMs / 1000)));
    const { cut } = await stripePages<StripeDispute>(secretKey, "disputes", query, untilMs, (dispute) => {
      if (!dispute || typeof dispute !== "object") return;
      const match = disputeOf(dispute);
      if (match?.open) disputes.push({ orgId: match.orgId, id: match.id, livemode: dispute.livemode });
    });
    return { disputes, cut };
  };
}

/** Reads a dispute from Stripe with the stage's secret key, with its charge and that charge's customer. */
export function createStripeDisputeReader(secretKey: SecretReader): StripeWebhookConfig["fetchDispute"] {
  return async (id, untilMs) => {
    if (!DISPUTE_ID.test(id)) return null;
    const res = await fetch(`https://api.stripe.com/v1/disputes/${id}?expand[]=charge.customer`, {
      headers: { Authorization: `Bearer ${await secretKey(untilMs)}`, "Stripe-Version": STRIPE_API_VERSION },
      signal: stripeTimeout(untilMs),
    });
    if (res.status === 404) return null;
    // The answer is not logged: an error body can name the customer.
    if (!res.ok) throw new Error(`Stripe answered ${res.status} for a dispute.`);
    return (await res.json()) as StripeDispute;
  };
}
