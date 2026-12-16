import type { OrgBillingInput, OrgBillingRecord, OrgBillingSetup, PapaStore } from "../store/repository.js";
import type { StripePlanChange } from "./change.js";
import { stripeClient, type StripeBilling } from "./checkout.js";
import { billingFromSubscription, subscriptionCancelsAtEnd, type StripeSubscription } from "./stripe.js";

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
export function subscriptionEnded(status: string) {
  return status === "canceled" || status === "incomplete_expired";
}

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

type Deps = { end: StripePlanEnd };
type Kept = OrgBillingRecord | null;

/** The workspace's subscription at Stripe when it is still on and is this workspace's own, else null. */
async function livePlan(deps: Deps, orgId: string, billing: Kept): Promise<StripeSubscription | null> {
  if (!billing || subscriptionEnded(billing.status)) return null;
  const subscription = await deps.end.readSubscription(billing.stripeSubscriptionId);
  if (!subscription || subscriptionEnded(subscription.status) || !isOwn(subscription, orgId)) return null;
  return subscription;
}

/** Papa.'s copy came from this note. A subscription that does not carry it is not touched. */
const isOwn = (subscription: StripeSubscription, orgId: string) => subscription.metadata?.papa_org_id?.toLowerCase() === orgId.toLowerCase();
const setByDelete = (subscription: StripeSubscription) => subscription.cancel_at_period_end && subscription.metadata?.[ENDED_BY_DELETE] === "1";

/**
 * The step of a delete, run by the store under the workspace's lock before it closes the workspace: no
 * purchase can start between this and the close. It ends an open Checkout, so nobody pays for a workspace
 * that is closed, and sets the plan to end with the paid month. It throws when Stripe cannot be reached: the
 * workspace is then not deleted.
 */
export async function endPlanOnDelete(
  deps: Deps & { stripe: Pick<StripeBilling, "closeCheckoutSession">; change?: Pick<StripePlanChange, "changeAtPeriodEnd"> },
  orgId: string,
  state: { billing: Kept; setup: OrgBillingSetup | null },
): Promise<{ refuse?: "checkout_in_progress"; setup?: OrgBillingSetup }> {
  let setup: OrgBillingSetup | undefined;
  if (state.setup?.checkoutSessionId) {
    // Paid already: Stripe's message with the plan is on its way. The delete waits for it.
    if ((await deps.stripe.closeCheckoutSession(state.setup.checkoutSessionId)) === "complete") return { refuse: "checkout_in_progress" };
    setup = { ...state.setup, checkoutSessionId: null, checkoutExpiresAt: null };
  }
  const subscription = await livePlan(deps, orgId, state.billing);
  // An end the Owner chose stays the Owner's: it gets no mark, and a restore leaves it.
  if (!subscription || subscriptionCancelsAtEnd(subscription)) return { setup };
  try {
    await deps.end.setEnd(subscription, true);
  } catch (err) {
    // The workspace stays open. A change that waited and was let go for the end is set again, as well as it can be.
    const pending = billingFromSubscription(subscription)?.billing.pending;
    if (pending && deps.change) {
      await (async () => {
        const now = await deps.end.readSubscription(subscription.id);
        if (!now || now.schedule || subscriptionCancelsAtEnd(now)) return;
        await deps.change!.changeAtPeriodEnd({ subscription: now, target: { plan: pending.plan, extraBrands: pending.extraBrands }, idempotencyKey: `papa_delete_undo_${subscription.id}_${now.items.data[0]?.current_period_end ?? 0}` });
      })().catch(() => console.error("stripe_plan_end_failed", "pending_not_set_again"));
    }
    throw err;
  }
  return { setup };
}

/**
 * Takes back the end that `endPlanOnDelete` set, when the delete itself then failed. It runs under the
 * workspace's lock and only for a workspace that is open, so it never takes back the end of another,
 * finished delete.
 */
export async function undoPlanEndOnDelete(deps: Deps & { store: Pick<PapaStore, "withOrgBillingLock"> }, orgId: string): Promise<void> {
  await deps.store.withOrgBillingLock(orgId, async ({ billing }) => {
    const subscription = await livePlan(deps, orgId, billing);
    if (subscription && setByDelete(subscription)) await deps.end.setEnd(subscription, false);
    return { answer: null };
  });
}

/**
 * The step of a restore, run by the store under the workspace's lock before it opens the workspace.
 * `carries_on`: the plan is on, with no end set by the delete. `ended`: Stripe has no plan that is on, so a
 * workspace that paid before is read-only. `ends`: Stripe could not be reached; the workspace opens, the end is
 * still set, and the Owner can keep the plan on Stripe's page. `billing` is the plan as Stripe has it now, for
 * the store to keep: the workspace must not open on an old copy that says the plan is on. It never throws.
 */
export async function keepPlanOnRestore(deps: Deps, orgId: string, billing: Kept): Promise<{ plan?: "carries_on" | "ends" | "ended"; billing: OrgBillingInput | null }> {
  if (!billing) return { billing: null };
  if (subscriptionEnded(billing.status)) return { plan: "ended", billing: null };
  try {
    const subscription = await deps.end.readSubscription(billing.stripeSubscriptionId);
    // Stripe has no such subscription: it is no plan.
    if (!subscription) return { plan: "ended", billing: { ...billing, status: "canceled", pending: null } };
    // Not this workspace's own by Stripe's note: nothing is changed, here or there.
    if (!isOwn(subscription, orgId)) return { plan: "carries_on", billing: null };
    const now = billingFromSubscription(subscription)?.billing ?? null;
    if (subscriptionEnded(subscription.status)) return { plan: "ended", billing: now ?? { ...billing, status: subscription.status, pending: null } };
    if (!setByDelete(subscription)) return { plan: "carries_on", billing: now };
    await deps.end.setEnd(subscription, false);
    return { plan: "carries_on", billing: now ? { ...now, cancelAtPeriodEnd: false, cancelAt: null } : null };
  } catch (err) {
    console.error("stripe_plan_end_failed", "restore", err instanceof Error ? err.name : "unknown");
    return { plan: "ends", billing: null };
  }
}

/**
 * The step of a removal for good: ends the plan at once. For an Owner's removal the store runs it under the
 * workspace's lock, after it has checked that the workspace is still closed, so a restore at the same moment
 * cannot lose its plan. It throws when Stripe cannot be reached: the workspace is then not removed, so no plan
 * is left that charges for a workspace that is gone.
 */
export async function endPlanOnRemoval(deps: Deps, orgId: string, billing: Kept): Promise<void> {
  const subscription = await livePlan(deps, orgId, billing);
  if (subscription) await deps.end.cancelNow(subscription.id);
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
      // Stripe rejects passing both `cancel_at_period_end` and `cancel_at` in the same request;
      // setting `cancel_at_period_end=false` clears a period-end cancellation cleanly on its own.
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
      if (typeof now.body?.status !== "string" || !subscriptionEnded(now.body.status)) throw fail("the end of a plan", res.status);
    },
  };
}
