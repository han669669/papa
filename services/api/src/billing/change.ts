import { createHash, randomUUID } from "node:crypto";
import type { OrgBillingInput, OrgBillingRecord, PapaStore } from "../store/repository.js";
import { LOOKUP_KEY as PLAN_LOOKUP_KEY, stripeClient, type Plan } from "./checkout.js";
import { planMailsFor } from "./plan-mail.js";
import { readPaymentMethod, type PaymentDisplay, type ResolvedMethod } from "./payment-method.js";
import { billingFromSubscription, EXTRA_BRAND_LOOKUP_KEY, type StripeSubscription } from "./stripe.js";

/**
 * The emails a change made here owes the Owner. Papa. keeps the new plan itself, so Stripe's message about it
 * finds nothing changed and owes none. No message names this change, so it gets a name of its own.
 */
const owed = (before: OrgBillingRecord | null, after: OrgBillingInput) => planMailsFor(before, after, `change-${randomUUID()}`);

/**
 * A change of the plan a workspace has: another plan, or more or fewer extra brands.
 *
 * More is charged at once: Stripe charges the difference for the rest of the paid month, and in a free trial it
 * ends the trial and charges the first month. Less starts at the end of the paid month, with no refund, and can
 * be undone until then. Papa. computes no money: each amount is read from Stripe, shown to the Owner, and
 * read again before the change. When it is no longer the same, nothing is changed.
 */

export interface Target {
  plan: Plan;
  extraBrands: number;
}
export const MAX_EXTRA_BRANDS = 50;
const RANK: Record<Plan, number> = { solo: 0, team: 1, agency: 2 };
/** How long an amount that was shown may be used. */
const PREVIEW_LIFE_SECONDS = 15 * 60;

export type When = "now" | "period_end";
type Invoice = { amount: number; subtotal: number; tax: number; currency: string };
type PaymentFailure = "payment_failed" | "authentication_required";

export interface StripePlanChange {
  /** The subscription as Stripe has it now, with what comes next. */
  readSubscription(id: string): Promise<StripeSubscription | null>;
  /** What Stripe will charge: at once for "now", and on the next invoice for "period_end". In cents. */
  preview(input: { subscription: StripeSubscription; target: Target; when: When; prorationDate: number; endTrial: boolean }): Promise<Invoice>;
  paymentMethod(subscription: StripeSubscription): Promise<ResolvedMethod | null>;
  /** Changes the plan and charges at once. On a failed payment Stripe changes nothing. */
  changeNow(input: { subscription: StripeSubscription; target: Target; prorationDate: number; endTrial: boolean; idempotencyKey: string }): Promise<"done" | PaymentFailure>;
  /** Sets the plan to change at the end of the paid month. */
  changeAtPeriodEnd(input: { subscription: StripeSubscription; target: Target; idempotencyKey: string }): Promise<void>;
  /** Lets go of what was set to come next. The plan stays as it is. */
  undoPending(scheduleId: string): Promise<void>;
}

type Refusal = "no_plan" | "plan_not_active" | "plan_ending" | "pending_change" | "no_change" | "mixed_change";
export type PreviewAnswer =
  | (Invoice & { ok: true; when: When; at: string; prorationDate: number; endsTrial: boolean; paymentMethod: PaymentDisplay | null; paymentMethodToken: string | null; differentDefault: boolean })
  | { ok: false; error: Refusal | "try_again" };
/** `kept` says that Papa. now keeps what Stripe has. False: the change is made, and Stripe's message brings the new state. */
export type ChangeAnswer =
  | { ok: true; kept: boolean }
  | { ok: false; error: Refusal | "forbidden" | "preview_expired" | "amount_changed" | "payment_method_changed" | PaymentFailure | "try_again" };
export type UndoAnswer = { ok: true; kept: boolean } | { ok: false; error: "no_plan" | "no_pending" | "forbidden" | "try_again" };

const keyOf = (...parts: Array<string | number>) => `papa_${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 48)}`;
const logFailure = (err: unknown) => console.error("stripe_plan_change_failed", err instanceof Error ? err.name : "unknown");

function methodToken(method: ResolvedMethod, subscription: StripeSubscription, target: Target, prorationDate: number, invoice: Invoice) {
  const quote = [subscription.metadata.papa_org_id, subscription.id, subscription.status, target.plan, target.extraBrands, prorationDate,
    invoice.currency, invoice.subtotal, invoice.tax, invoice.amount, method.identity];
  return createHash("sha256").update(JSON.stringify(quote)).digest("hex");
}

/** Which way a change goes. "mixed" is more of one thing and less of the other: two changes, made one at a time. */
export function directionOf(current: Target, target: Target): "same" | "more" | "less" | "mixed" {
  const plan = Math.sign(RANK[target.plan] - RANK[current.plan]);
  const brands = Math.sign(target.extraBrands - current.extraBrands);
  if (plan === 0 && brands === 0) return "same";
  if (plan >= 0 && brands >= 0) return "more";
  if (plan <= 0 && brands <= 0) return "less";
  return "mixed";
}

/** Reads the plan at Stripe and says how the change would go, or why it cannot. Stripe's state is the judge, not Papa.'s copy. */
async function judge(
  stripe: StripePlanChange,
  orgId: string,
  kept: OrgBillingRecord | null,
  target: Target,
): Promise<{ ok: false; error: Refusal; now?: OrgBillingInput } | { ok: true; subscription: StripeSubscription; now: OrgBillingInput; when: When; endTrial: boolean }> {
  if (!kept) return { ok: false, error: "no_plan" };
  const subscription = await stripe.readSubscription(kept.stripeSubscriptionId);
  const read = subscription ? billingFromSubscription(subscription) : null;
  // The subscription must be the one of this workspace, as its own label at Stripe says.
  if (!subscription || !read || read.orgId !== orgId || subscription.id !== kept.stripeSubscriptionId || read.billing.stripeCustomerId !== kept.stripeCustomerId) return { ok: false, error: "no_plan" };
  const now = read.billing;
  if (now.status !== "active" && now.status !== "trialing") return { ok: false, error: now.status === "canceled" || now.status === "incomplete_expired" ? "no_plan" : "plan_not_active" };
  if (now.cancelAtPeriodEnd) return { ok: false, error: "plan_ending" };
  if (now.pending) return { ok: false, error: "pending_change", now };
  const direction = directionOf(now, target);
  if (direction === "same") return { ok: false, error: "no_change", now };
  if (direction === "mixed") return { ok: false, error: "mixed_change" };
  return { ok: true, subscription, now, when: direction === "more" ? "now" : "period_end", endTrial: direction === "more" && now.status === "trialing" };
}

/** The amount and the date of a change, from Stripe. It changes nothing. */
export async function previewPlanChange(
  deps: { store: Pick<PapaStore, "getOrgBilling">; stripe: StripePlanChange; now?: () => number },
  orgId: string,
  target: Target,
): Promise<PreviewAnswer> {
  const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  try {
    const judged = await judge(deps.stripe, orgId, await deps.store.getOrgBilling(orgId), target);
    if (!judged.ok) return { ok: false, error: judged.error };
    const { subscription, when, endTrial } = judged;
    const invoice = await deps.stripe.preview({ subscription, target, when, prorationDate: nowSeconds, endTrial });
    const method = when === "now" ? await deps.stripe.paymentMethod(subscription) : null;
    const at = when === "now" ? new Date(nowSeconds * 1000).toISOString() : judged.now.currentPeriodEnd;
    return {
      ok: true, when, ...invoice, at, prorationDate: nowSeconds, endsTrial: endTrial,
      paymentMethod: method?.display ?? null, differentDefault: method?.differentDefault ?? false,
      paymentMethodToken: method ? methodToken(method, subscription, target, nowSeconds, invoice) : null,
    };
  } catch (err) {
    logFailure(err);
    return { ok: false, error: "try_again" };
  }
}

/**
 * Makes the change the Owner saw. `shown` is what the preview said: when the change starts, the amount and the
 * moment. Stripe is asked again for that moment, and another start or amount stops the change. It runs under the
 * workspace's lock, and keeps what Stripe says after, so the screen is right before Stripe's message comes.
 *
 * A press that comes again after Stripe made the change (the answer was lost) finds the target at Stripe and
 * says so, with no second change.
 */
export async function changePlan(
  deps: { store: Pick<PapaStore, "withOrgBillingLock">; stripe: StripePlanChange; now?: () => number; onCommitted?: () => void },
  orgId: string,
  target: Target,
  shown: { when: When; amount: number; prorationDate: number; at?: string; paymentMethodToken?: string },
): Promise<ChangeAnswer> {
  const nowSeconds = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  // A minute of grace for a clock that differs.
  if (shown.prorationDate > nowSeconds + 60 || shown.prorationDate < nowSeconds - PREVIEW_LIFE_SECONDS) return { ok: false, error: "preview_expired" };
  const { prorationDate } = shown;
  const answer = await deps.store.withOrgBillingLock<ChangeAnswer>(orgId, async ({ billing }) => {
    /** Stripe has the target: as the plan for a change made at once, as what comes next for one that waits. */
    const reached = (now: OrgBillingInput) =>
      shown.when === "now" ? !now.pending && directionOf(now, target) === "same" : !!now.pending && directionOf(now.pending, target) === "same";
    /** After a call that failed, or whose answer was lost: what Stripe has now. */
    const reconcile = async (subscriptionId: string): Promise<{ answer: ChangeAnswer; billing?: OrgBillingInput }> => {
      try {
        const after = await deps.stripe.readSubscription(subscriptionId);
        const read = after ? billingFromSubscription(after) : null;
        if (read && read.orgId === orgId && reached(read.billing)) return { answer: { ok: true, kept: true }, billing: read.billing };
      } catch (err) {
        logFailure(err);
      }
      return { answer: { ok: false, error: "try_again" } };
    };
    let changed = false;
    let subscriptionId: string | null = null;
    try {
      const judged = await judge(deps.stripe, orgId, billing, target);
      if (!judged.ok) {
        if (judged.now) deps.onCommitted?.();
        // The change was made by an earlier press: keep what Stripe has and say so.
        if (judged.now && reached(judged.now)) return { answer: { ok: true, kept: true }, billing: judged.now };
        return { answer: { ok: false, error: judged.error }, billing: judged.now };
      }
      const { subscription, when, endTrial } = judged;
      subscriptionId = subscription.id;
      // Not the change the Owner saw: it would start at another time or renewal date.
      if (when !== shown.when) return { answer: { ok: false, error: "amount_changed" } };
      if (when === "period_end" && shown.at !== judged.now.currentPeriodEnd) {
        return { answer: { ok: false, error: "amount_changed" } };
      }
      const invoice = await deps.stripe.preview({ subscription, target, when, prorationDate, endTrial });
      if (invoice.amount !== shown.amount) return { answer: { ok: false, error: "amount_changed" } };
      // The same press again is the same change to Stripe, never a second charge.
      const idempotencyKey = keyOf("change", orgId, subscription.id, when, target.plan, target.extraBrands, prorationDate, judged.now.currentPeriodEnd);
      if (when === "now") {
        // Read after the invoice, immediately before the update. A portal change can leave the price identical.
        const method = await deps.stripe.paymentMethod(subscription);
        if (!method || methodToken(method, subscription, target, prorationDate, invoice) !== shown.paymentMethodToken) {
          return { answer: { ok: false, error: "payment_method_changed" } };
        }
        const done = await deps.stripe.changeNow({ subscription, target, prorationDate, endTrial, idempotencyKey });
        if (done !== "done") return { answer: { ok: false, error: done } };
      } else {
        await deps.stripe.changeAtPeriodEnd({ subscription, target, idempotencyKey });
      }
      changed = true;
      const after = await deps.stripe.readSubscription(subscription.id);
      const read = after ? billingFromSubscription(after) : null;
      // Not readable now: Stripe's message brings the new state.
      return read && read.orgId === orgId ? { answer: { ok: true, kept: true }, billing: read.billing } : { answer: { ok: true, kept: false } };
    } catch (err) {
      logFailure(err);
      // After the change a failed read is no failure of the change.
      if (changed) return { answer: { ok: true, kept: false } };
      // Stripe can make the change and lose its answer: ask what it has before saying "try again".
      return subscriptionId ? reconcile(subscriptionId) : { answer: { ok: false, error: "try_again" } };
    }
  }, owed);
  return answer ?? { ok: false, error: "forbidden" };
}

/** Undoes a change that waits for the end of the paid month. */
export async function undoPlanChange(deps: { store: Pick<PapaStore, "withOrgBillingLock">; stripe: StripePlanChange; onCommitted?: () => void }, orgId: string): Promise<UndoAnswer> {
  const answer = await deps.store.withOrgBillingLock<UndoAnswer>(orgId, async ({ billing }) => {
    if (!billing) return { answer: { ok: false, error: "no_plan" } };
    let undone = false;
    let asked = false;
    try {
      const subscription = await deps.stripe.readSubscription(billing.stripeSubscriptionId);
      const read = subscription ? billingFromSubscription(subscription) : null;
      if (!subscription || !read || read.orgId !== orgId) return { answer: { ok: false, error: "no_plan" } };
      const schedule = subscription.schedule;
      // Nothing waits at Stripe: keep that, so the screen stops showing a change.
      if (!read.billing.pending || !schedule || typeof schedule !== "object") {
        deps.onCommitted?.();
        return { answer: { ok: false, error: "no_pending" }, billing: read.billing };
      }
      asked = true;
      await deps.stripe.undoPending(schedule.id);
      undone = true;
      const after = await deps.stripe.readSubscription(subscription.id);
      const now = after ? billingFromSubscription(after) : null;
      return now && now.orgId === orgId ? { answer: { ok: true, kept: true }, billing: now.billing } : { answer: { ok: true, kept: false } };
    } catch (err) {
      logFailure(err);
      if (undone) return { answer: { ok: true, kept: false } };
      if (!asked) return { answer: { ok: false, error: "try_again" } };
      // Stripe can let the change go and lose its answer: ask what it has before saying "try again".
      try {
        const after = await deps.stripe.readSubscription(billing.stripeSubscriptionId);
        const now = after ? billingFromSubscription(after) : null;
        if (now && now.orgId === orgId && !now.billing.pending) return { answer: { ok: true, kept: true }, billing: now.billing };
      } catch (again) {
        logFailure(again);
      }
      return { answer: { ok: false, error: "try_again" } };
    }
  }, owed);
  return answer ?? { ok: false, error: "forbidden" };
}

/** Talks to Stripe with the stage's secret key. */
export function createStripePlanChange(secretKey: () => Promise<string>, readSubscription: StripePlanChange["readSubscription"]): StripePlanChange {
  const { call, errorOf, fail, priceId } = stripeClient(secretKey);

  /** The lines of the subscription after the change, as Stripe's form fields under `prefix`. */
  async function itemsOf(subscription: StripeSubscription, target: Target, prefix: string): Promise<Array<[string, string]>> {
    const plan = subscription.items.data.find((item) => Object.values(PLAN_LOOKUP_KEY).includes(item.price.lookup_key ?? ""));
    const extra = subscription.items.data.find((item) => item.price.lookup_key === EXTRA_BRAND_LOOKUP_KEY);
    if (!plan?.id || (extra && !extra.id)) throw new Error("The subscription has no plan line.");
    const out: Array<[string, string]> = [
      [`${prefix}[0][id]`, plan.id],
      [`${prefix}[0][price]`, await priceId(PLAN_LOOKUP_KEY[target.plan])],
    ];
    if (extra?.id) {
      out.push([`${prefix}[1][id]`, extra.id]);
      out.push(target.extraBrands > 0 ? [`${prefix}[1][quantity]`, String(target.extraBrands)] : [`${prefix}[1][deleted]`, "true"]);
    } else if (target.extraBrands > 0) {
      out.push([`${prefix}[1][price]`, await priceId(EXTRA_BRAND_LOOKUP_KEY)], [`${prefix}[1][quantity]`, String(target.extraBrands)]);
    }
    return out;
  }
  /** How the change is charged, as Stripe's form fields; `at` is the name of each field. */
  const charge = (when: When, endTrial: boolean, prorationDate: number, at: (field: string) => string): Array<[string, string]> => {
    if (when === "period_end") return [[at("proration_behavior"), "none"]];
    if (endTrial) return [[at("trial_end"), "now"], [at("proration_behavior"), "always_invoice"]];
    return [[at("proration_behavior"), "always_invoice"], [at("proration_date"), String(prorationDate)]];
  };

  return {
    readSubscription,
    paymentMethod: (subscription) => readPaymentMethod(call, subscription),
    async preview({ subscription, target, when, prorationDate, endTrial }) {
      const res = await call("POST", "invoices/create_preview", [
        ["subscription", subscription.id],
        ...(await itemsOf(subscription, target, "subscription_details[items]")),
        ...charge(when, endTrial, prorationDate, (field) => `subscription_details[${field}]`),
      ]);
      const { amount_due: amount, subtotal, currency, total_taxes, total_tax_amounts } = res.body ?? {};
      const taxes = total_taxes ?? total_tax_amounts ?? (total_taxes === null ? [] : undefined);
      if (!res.ok || typeof amount !== "number" || !Number.isSafeInteger(amount) || typeof subtotal !== "number" || !Number.isSafeInteger(subtotal) ||
          typeof currency !== "string" || !Array.isArray(taxes)) throw fail("an invoice", res.status);
      let tax = 0;
      for (const line of taxes) {
        if (!Number.isSafeInteger(line?.amount)) throw fail("an invoice tax", res.status);
        tax += line.amount;
      }
      return { amount, subtotal, tax, currency };
    },
    async changeNow({ subscription, target, prorationDate, endTrial, idempotencyKey }) {
      const res = await call(
        "POST",
        `subscriptions/${subscription.id}`,
        [
          ...(await itemsOf(subscription, target, "items")),
          ...charge("now", endTrial, prorationDate, (field) => field),
          // A payment that fails leaves the plan as it was.
          ["payment_behavior", "error_if_incomplete"],
        ],
        idempotencyKey,
      );
      if (res.status === 402) {
        const error = res.body?.error as { code?: string; decline_code?: string; payment_intent?: { status?: string } } | undefined;
        if (error?.code === "authentication_required" || error?.code === "invoice_payment_intent_requires_action" ||
            error?.code === "subscription_payment_intent_requires_action" ||
            error?.decline_code === "authentication_required" || error?.payment_intent?.status === "requires_action") return "authentication_required";
        return "payment_failed";
      }
      if (!res.ok) throw fail("a change of plan", res.status);
      return "done";
    },
    async changeAtPeriodEnd({ subscription, target, idempotencyKey }) {
      // A schedule left by a try that failed half-way is used again.
      let id = typeof subscription.schedule === "object" ? subscription.schedule?.id : subscription.schedule;
      if (!id) {
        const made = await call("POST", "subscription_schedules", [["from_subscription", subscription.id]], idempotencyKey);
        if (!made.ok || typeof made.body?.id !== "string") throw fail("a schedule", made.status);
        id = made.body.id;
      }
      if (!/^sub_sched_[A-Za-z0-9]{1,250}$/.test(id)) throw new Error("Not a schedule id.");
      const read = await call("GET", `subscription_schedules/${id}`);
      const phase = read.body?.current_phase as { start_date?: unknown; end_date?: unknown } | null | undefined;
      const phases = read.body?.phases as Array<{ start_date: number; items: Array<{ price: string; quantity?: number }> }> | undefined;
      const current = phases?.find((p) => p.start_date === phase?.start_date);
      if (!read.ok || typeof phase?.start_date !== "number" || typeof phase.end_date !== "number" || !current) throw fail("a schedule", read.status);
      const then: Array<[string, number]> = [[await priceId(PLAN_LOOKUP_KEY[target.plan]), 1]];
      if (target.extraBrands > 0) then.push([await priceId(EXTRA_BRAND_LOOKUP_KEY), target.extraBrands]);
      const res = await call("POST", `subscription_schedules/${id}`, [
        // When the month of the new plan is over the subscription goes on by itself, with the new plan.
        ["end_behavior", "release"],
        ["phases[0][start_date]", String(phase.start_date)],
        ["phases[0][end_date]", String(phase.end_date)],
        ...current.items.flatMap((item, n): Array<[string, string]> => [
          [`phases[0][items][${n}][price]`, item.price],
          [`phases[0][items][${n}][quantity]`, String(item.quantity ?? 1)],
        ]),
        ...then.flatMap(([price, quantity], n): Array<[string, string]> => [
          [`phases[1][items][${n}][price]`, price],
          [`phases[1][items][${n}][quantity]`, String(quantity)],
        ]),
        ["phases[1][duration][interval]", "month"],
        ["phases[1][duration][interval_count]", "1"],
        ["phases[1][proration_behavior]", "none"],
      ]);
      if (!res.ok) throw fail("a schedule", res.status);
    },
    async undoPending(scheduleId) {
      if (!/^sub_sched_[A-Za-z0-9]{1,250}$/.test(scheduleId)) throw new Error("Not a schedule id.");
      const res = await call("POST", `subscription_schedules/${scheduleId}/release`);
      // Already let go: the same end.
      if (!res.ok && errorOf(res.body).code !== "resource_missing") {
        const now = await call("GET", `subscription_schedules/${scheduleId}`);
        if (now.body?.status !== "released" && now.body?.status !== "canceled") throw fail("the end of a schedule", res.status);
      }
    },
  };
}
