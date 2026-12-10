import type { HousePlan, OrgBillingRecord } from "../store/repository.js";

/** What an AI app and the web app are told when a workspace with no plan tries to change something. */
export const NO_PLAN_MESSAGE = "This workspace has no active plan. The Owner can start one in Settings.";

/** Stripe's words for a subscription whose first payment never went through: no plan was ever on. */
const NEVER_ON = new Set(["incomplete", "incomplete_expired"]);

/**
 * True for a workspace that never had a plan: no free plan from Papa., and nothing from Stripe but a first
 * payment that did not go through. The free plan is read first. A plan that was on and has ended is not this
 * case: that workspace is read-only, which is a later step.
 */
export function hasNoPlanYet(billing: Pick<OrgBillingRecord, "status"> | null, house: HousePlan | null): boolean {
  if (house) return false;
  return !billing || NEVER_ON.has(billing.status);
}

/**
 * True when Solo still comes with its 30 days free: Stripe knows no subscription of this workspace, and Papa.
 * never gave it the free plan. Checkout and the screen that starts it read this one rule.
 */
export function hasTrialLeft(billing: unknown | null, hadHouse: boolean): boolean {
  return !billing && !hadHouse;
}
