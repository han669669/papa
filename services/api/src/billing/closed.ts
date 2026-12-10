import type { PapaStore } from "../store/repository.js";
import { stripeClient, type StripeBilling } from "./checkout.js";
import type { StripeSubscription } from "./stripe.js";

/**
 * The plan of a workspace that is deleted (owner, 09-12-2026). Nothing here refunds, and nothing here charges.
 *
 * - Deleted: the plan is set to end with the month already paid, or with the free trial.
 * - Restored before that day: the plan carries on. After it: Stripe has ended the plan, and the workspace
 *   comes back read-only.
 * - Removed for good, by an Owner or after its 30 days: the plan ends at once.
 *
 * Stripe's state is the judge, not Papa.'s copy. The mark that says "the delete set this end" is kept on the
 * subscription at Stripe, in the same call that sets the end: a restore undoes only an end the delete made,
 * never one the Owner chose on Stripe's page.
 */

/** The note on a subscription whose end was set by the delete of its workspace. */
export const ENDED_BY_DELETE = "papa_ended_by_delete";
/** Stripe's words for a subscription that is over for good. */
const ENDED = new Set(["canceled", "incomplete_expired"]);
const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]{1,250}$/;
const SCHEDULE_ID = /^sub_sched_[A-Za-z0-9]{1,250}$/;

export interface StripePlanEnd {
  /** The subscription as Stripe has it now. */
  readSubscription(id: string): Promise<StripeSubscription | null>;
  /**
   * `end` true: the plan ends with the paid month, marked as set by the delete. A change that waits for the
   * end of the month is let go first: Stripe refuses an end while one waits. `end` false: the plan carries on
   * and the mark goes.
   */
  setEnd(subscription: StripeSubscription, end: boolean): Promise<void>;
  /** Ends the plan now, with no invoice and no refund. A plan that is over already is the same end. */
  cancelNow(subscriptionId: string): Promise<void>;
}

type Deps = { store: Pick<PapaStore, "getOrgBilling">; end: StripePlanEnd };

/** The workspace's subscription at Stripe when it is still on and is this workspace's own, else null. */
async function livePlan(deps: Deps, orgId: string): Promise<StripeSubscription | null> {
  const billing = await deps.store.getOrgBilling(orgId);
  if (!billing || ENDED.has(billing.status)) return null;
  const subscription = await deps.end.readSubscription(billing.stripeSubscriptionId);
  if (!subscription || ENDED.has(subscription.status)) return null;
  // Papa.'s copy came from this note. A subscription that does not carry it is not touched.
  if (subscription.metadata?.papa_org_id?.toLowerCase() !== orgId.toLowerCase()) return null;
  return subscription;
}

const setByDelete = (subscription: StripeSubscription) => subscription.cancel_at_period_end && subscription.metadata?.[ENDED_BY_DELETE] === "1";

/**
 * Before a workspace is deleted. Ends an open Checkout, so nobody pays for a workspace that is closed, and sets
 * the plan to end with the paid month. It throws when Stripe cannot be reached: the workspace is then not deleted.
 * `set`: this call set the end, and `undoPlanEndOnDelete` takes it back if the delete then fails.
 */
export async function endPlanOnDelete(
  deps: Deps & { store: Pick<PapaStore, "getOrgBilling" | "withOrgBillingLock">; stripe: Pick<StripeBilling, "closeCheckoutSession"> },
  orgId: string,
): Promise<"ok" | "set" | "checkout_in_progress"> {
  // Under the lock Stripe's messages take: a plan that arrives now waits, and is seen below.
  const checkout = await deps.store.withOrgBillingLock<"ok" | "checkout_in_progress">(orgId, async ({ setup }) => {
    if (!setup?.checkoutSessionId) return { answer: "ok" };
    // Paid already: Stripe's message with the plan is on its way. The delete waits for it.
    if ((await deps.stripe.closeCheckoutSession(setup.checkoutSessionId)) === "complete") return { answer: "checkout_in_progress" };
    return { answer: "ok", setup: { ...setup, checkoutSessionId: null, checkoutExpiresAt: null } };
  });
  if (checkout === "checkout_in_progress") return checkout;
  const subscription = await livePlan(deps, orgId);
  // An end the Owner chose stays the Owner's: it gets no mark, and a restore leaves it.
  if (!subscription || subscription.cancel_at_period_end) return "ok";
  await deps.end.setEnd(subscription, true);
  return "set";
}

/** Takes back the end that `endPlanOnDelete` set, when the delete itself then failed. */
export async function undoPlanEndOnDelete(deps: Deps, orgId: string): Promise<void> {
  const subscription = await livePlan(deps, orgId);
  if (subscription && setByDelete(subscription)) await deps.end.setEnd(subscription, false);
}

/**
 * After a workspace is restored. `carries_on`: the plan is on, with no end set by the delete. `ends`: Stripe
 * could not be reached, the end is still set, and the Owner can keep the plan on Stripe's page. `ended`: no plan
 * is on, so a workspace that paid before is read-only. It never throws: the workspace is open again already.
 */
export async function keepPlanOnRestore(deps: Deps, orgId: string): Promise<"carries_on" | "ends" | "ended"> {
  try {
    const subscription = await livePlan(deps, orgId);
    if (!subscription) return "ended";
    if (setByDelete(subscription)) await deps.end.setEnd(subscription, false);
    return "carries_on";
  } catch (err) {
    console.error("stripe_plan_end_failed", "restore", err instanceof Error ? err.name : "unknown");
    return "ends";
  }
}

/**
 * Before a workspace is removed for good. Ends its plan at once. It throws when Stripe cannot be reached: the
 * workspace is then not removed, so no plan is left that charges for a workspace that is gone.
 */
export async function endPlanOnRemoval(deps: Deps, orgId: string): Promise<void> {
  const subscription = await livePlan(deps, orgId);
  if (!subscription) return;
  await deps.end.cancelNow(subscription.id);
}

export function createStripePlanEnd(secretKey: () => Promise<string>, readSubscription: StripePlanEnd["readSubscription"]): StripePlanEnd {
  const { call, errorOf, fail } = stripeClient(secretKey);
  return {
    readSubscription,
    async setEnd(subscription, end) {
      if (!SUBSCRIPTION_ID.test(subscription.id)) throw new Error("Not a subscription id.");
      const schedule = typeof subscription.schedule === "object" ? subscription.schedule?.id : subscription.schedule;
      if (end && schedule) {
        if (!SCHEDULE_ID.test(schedule)) throw new Error("Not a schedule id.");
        const released = await call("POST", `subscription_schedules/${schedule}/release`);
        // Already let go: the same end.
        if (!released.ok && errorOf(released.body).code !== "resource_missing") {
          const now = await call("GET", `subscription_schedules/${schedule}`);
          if (now.body?.status !== "released" && now.body?.status !== "canceled") throw fail("the end of a schedule", released.status);
        }
      }
      const res = await call("POST", `subscriptions/${subscription.id}`, [
        ["cancel_at_period_end", end ? "true" : "false"],
        // An empty value takes the note away.
        [`metadata[${ENDED_BY_DELETE}]`, end ? "1" : ""],
      ]);
      if (!res.ok) throw fail("the end of a plan", res.status);
    },
    async cancelNow(subscriptionId) {
      if (!SUBSCRIPTION_ID.test(subscriptionId)) throw new Error("Not a subscription id.");
      // No last invoice for the days used and no credit for the days left: no new charge and no refund.
      const res = await call("DELETE", `subscriptions/${subscriptionId}`, [["invoice_now", "false"], ["prorate", "false"]]);
      if (res.ok || res.status === 404) return;
      const now = await call("GET", `subscriptions/${subscriptionId}`);
      if (typeof now.body?.status !== "string" || !ENDED.has(now.body.status)) throw fail("the end of a plan", res.status);
    },
  };
}
