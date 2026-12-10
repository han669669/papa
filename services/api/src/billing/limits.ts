import type { HousePlan, OrgBillingRecord } from "../store/repository.js";

/** What each plan allows: brands that are not deleted, and briefs whose images are being made at one moment. */
export const PLAN_LIMITS: Record<OrgBillingRecord["plan"], { brands: number; briefs: number }> = {
  solo: { brands: 1, briefs: 1 },
  team: { brands: 3, briefs: 3 },
  agency: { brands: 10, briefs: 8 },
};

/** Stripe's words for a plan that is on. `past_due` is the 7 days of grace after a failed payment. */
const PLAN_ON = new Set(["trialing", "active", "past_due"]);

/**
 * How many brands the workspace may have, or null when no plan sets a number.
 *
 * The free plan from Papa. is read first: its own number, or its plan's. Then Stripe's plan while it is on:
 * the plan's number and each extra brand bought. Null for a workspace with no plan in force: the lock for a new
 * account and the read-only rule for an ended plan decide there, not a number. A stage that sells nothing has
 * no plan and so no limit.
 */
export function brandLimitOf(
  billing: Pick<OrgBillingRecord, "plan" | "status" | "extraBrands"> | null,
  house: HousePlan | null,
): number | null {
  if (house) return house.brandLimit ?? PLAN_LIMITS[house.plan].brands;
  if (!billing || !PLAN_ON.has(billing.status)) return null;
  return PLAN_LIMITS[billing.plan].brands + Math.max(0, billing.extraBrands);
}

/** Thrown by the Store when one more brand would pass the plan's number. Nothing was written. */
export class BrandLimitError extends Error {
  constructor(readonly limit: number) {
    super("brand_limit");
  }
}

/** What a person and an AI app are told when the plan has no room for one more brand. */
export function brandLimitMessage(limit: number): string {
  return `This workspace's plan has room for ${limit} ${limit === 1 ? "brand" : "brands"}. Delete a brand, or the Owner can change the plan in Settings.`;
}
