import type { HousePlan, OrgBillingRecord } from "../store/repository.js";

/** What an AI app and the web app are told when a workspace with no plan tries to change something. */
export const NO_PLAN_MESSAGE = "This workspace has no active plan. The Owner can start one in Settings.";

/** Stripe's words for a subscription whose first payment never went through: no plan was ever on. */
const NEVER_ON = new Set(["incomplete", "incomplete_expired"]);

/**
 * True for a workspace that never had a plan: no free plan from Papa., and nothing from Stripe but a first
 * payment that did not go through. The free plan is read first. A plan that was on and has ended is not this
 * case: that workspace is read-only, see `planHasEnded`.
 */
export function hasNoPlanYet(billing: Pick<OrgBillingRecord, "status"> | null, house: HousePlan | null): boolean {
  if (house) return false;
  return !billing || NEVER_ON.has(billing.status);
}

/** Stripe's words for a plan that was on and is not now. `past_due` is not here: those are the 7 days of grace. */
const OVER = new Set(["canceled", "unpaid", "paused"]);

/**
 * True for a read-only workspace: it paid before and has no plan now, or a payment of it is in dispute
 * (`hasOpenDispute`, with its plan still on). Its people see, download and delete; nothing new is made and
 * nothing is changed. Billing never deletes data. The free plan is read first.
 */
export function planHasEnded(billing: Pick<OrgBillingRecord, "status" | "openDisputes"> | null, house: HousePlan | null): boolean {
  if (house || !billing) return false;
  return OVER.has(billing.status) || hasOpenDispute(billing, house);
}

/**
 * True while a payment of the workspace is in dispute at Stripe: it is read-only at once, whatever the state
 * of its plan, until every dispute is closed. The free plan is read first.
 */
export function hasOpenDispute(billing: Pick<OrgBillingRecord, "openDisputes"> | null, house: HousePlan | null): boolean {
  return !house && Boolean(billing?.openDisputes?.length);
}

/** What an AI app and the web app are told when a workspace with a payment in dispute tries to change something. */
export const DISPUTE_MESSAGE = "A payment for this workspace is in dispute. The workspace is read-only while the dispute is open.";

/** What a client is told in a read-only workspace. No word about money. */
export const VIEW_ONLY_MESSAGE = "This workspace is for viewing only.";

/**
 * True when Solo still comes with its 30 days free: Stripe knows no subscription of this workspace, and Papa.
 * never gave it the free plan. Checkout and the screen that starts it read this one rule.
 */
export function hasTrialLeft(billing: unknown | null, hadHouse: boolean): boolean {
  return !billing && !hadHouse;
}
