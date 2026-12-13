import type { HousePlan, OrgBillingRecord } from "../store/repository.js";

/** What each plan allows: brands that are not deleted. */
export const PLAN_LIMITS: Record<OrgBillingRecord["plan"], { brands: number }> = {
  solo: { brands: 1 },
  team: { brands: 3 },
  agency: { brands: 10 },
};

/**
 * The fair-use guard (owner, 11-12-2026): how many briefs of one workspace can have images being made at one
 * moment. It is not part of a plan and no plan has another number: customers pay fal.ai themselves, so a limit
 * sells nothing. It only stops a runaway script or AI app. It sits well above normal work: the largest plan has
 * 10 brands, and a brief's whole set of drafts and their spares counts once.
 */
export const BRIEFS_AT_A_TIME = 25;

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

/** An image of one more brief than the fair-use guard lets through was asked for. Nothing was written. */
export class BriefLimitError extends Error {
  constructor(readonly limit: number) {
    super("brief_limit");
  }
}

export function briefLimitMessage(limit: number): string {
  return `Papa. is making the images of ${limit} briefs for this workspace right now, the most at one time. This image was not started, and fal.ai charged nothing for it. Try again in a few minutes, when one of those briefs is ready.`;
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

/** Why a change is refused: the workspace has more open brands than its plan has room for, or this brand is paused. */
export type BrandHold = "over" | "paused";

/** What names the brand a change belongs to. A change that names none of these is not held. */
export interface BrandRef {
  brandId?: string;
  productId?: string;
  campaignId?: string;
  batchId?: string;
  creativeId?: string;
  changeRequestId?: string;
  /** A reference image of a brand. An AI app names it `refId`. */
  refId?: string;
  shareId?: string;
  verifiedFactIds?: string[];
  changeRequestIds?: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF_KEYS = ["brandId", "productId", "campaignId", "batchId", "creativeId", "changeRequestId", "refId", "shareId"] as const;

/** The brand a request names, from its body or an AI app's arguments. Null when it names none. */
export function brandRefOf(from: unknown): BrandRef | null {
  if (!from || typeof from !== "object") return null;
  const ref: BrandRef = {};
  for (const key of REF_KEYS) {
    const value = (from as Record<string, unknown>)[key];
    // Only a well-formed id is looked up; the route answers for any other.
    if (typeof value === "string" && UUID.test(value)) ref[key] = value.toLowerCase();
  }
  for (const key of ["verifiedFactIds", "changeRequestIds"] as const) {
    const ids = (from as Record<string, unknown>)[key];
    if (Array.isArray(ids) && ids.length && ids.every((id) => typeof id === "string" && UUID.test(id))) {
      ref[key] = [...new Set(ids.map((id: string) => id.toLowerCase()))];
    }
  }
  return Object.keys(ref).length ? ref : null;
}

export const BRAND_HOLD_MESSAGE: Record<BrandHold, string> = {
  over: "This workspace has more brands than its plan has room for. Nothing new can be made until the Owner picks which brands stay, in Settings.",
  paused: "This brand is paused: the plan has no room for it. It can be seen, downloaded and deleted. The Owner can open it again in Settings.",
};

export type OpenBrandsResult =
  | { ok: true; used: number; limit: number; paused: number }
  | { ok: false; reason: "no_limit" | "unknown_brand" }
  | { ok: false; reason: "too_many"; limit: number };
