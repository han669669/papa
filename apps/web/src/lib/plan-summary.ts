/** The plan of a workspace as Papa. keeps it from Stripe's messages. No Stripe id. */
export interface PlanState {
  plan: string;
  status: string;
  extraBrands: number;
  trialEnd: string | null;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  cancelAt?: string | null;
  /** What the plan becomes at the end of the paid month. Null or not there: no change waits. */
  pending?: { plan: string; extraBrands: number; at: string } | null;
}

/** A plan and its extra brands: what a change asks for. */
export interface PlanTarget {
  plan: string;
  extraBrands: number;
}

/** Stripe's answer for a change, before it is made. `amount` is in cents, with tax. */
export interface ChangePreview {
  when: "now" | "period_end";
  amount: number;
  subtotal: number;
  tax: number;
  paymentMethod: { type: string; brand?: string; last4?: string } | null;
  paymentMethodToken: string | null;
  differentDefault: boolean;
  currency: string;
  at: string;
  prorationDate: number;
  endsTrial: boolean;
}

const paymentNames: Record<string, string> = {
  amex: "American Express", mastercard: "Mastercard", unionpay: "UnionPay", jcb: "JCB", paypal: "PayPal",
  us_bank_account: "US bank account", sepa_debit: "SEPA Direct Debit", bacs_debit: "Bacs Direct Debit",
};

export function paymentLabel(method: ChangePreview["paymentMethod"]): string {
  if (!method) return "Add a payment method on Stripe before you pay.";
  const name = (method.brand || method.type).toLowerCase();
  const label = paymentNames[name] ?? name.replaceAll("_", " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  return method.last4 ? `${label} ending in ${method.last4}` : label;
}

/** A free plan that Papa. gave the workspace by hand. Nothing in the app can set it. */
export interface HousePlan {
  plan: string;
  brandLimit: number | null;
}

/** The words "Plan and billing" shows for a free plan from Papa. */
export function houseSummary(house: HousePlan): { name: string; state: string } {
  return { name: `${PLANS.get(house.plan)?.name ?? "Your plan"}, free`, state: "Papa. gave this workspace its plan. Nothing is charged." };
}

/** How many brands of the workspace are open, the plan's number of them (null: no plan sets one), and how many are paused. */
export interface BrandRoom {
  used: number;
  limit: number | null;
  paused?: number;
}

/** The line "Plan and billing" shows for the brands, or null where no plan sets a number. */
export function brandRoomWords(room: BrandRoom | null | undefined): string | null {
  if (!room || room.limit === null) return null;
  const paused = room.paused ? ` ${room.paused} paused.` : "";
  return `${room.used} of ${room.limit} ${room.limit === 1 ? "brand" : "brands"} in use.${paused}`;
}

/** True when the workspace has more open brands than its plan has room for: nothing new is made until the Owner picks. */
export function brandsAreOver(room: BrandRoom | null | undefined): boolean {
  return Boolean(room && room.limit !== null && room.used > room.limit);
}

/** True when the Owner has brands to pick: too many are open, or some are paused. */
export function brandsNeedPick(room: BrandRoom | null | undefined): boolean {
  return brandsAreOver(room) || Boolean(room && room.limit !== null && room.paused);
}

/** The words above the Owner's pick of the brands that stay open. */
export function brandPickWords(room: BrandRoom): { title: string; line: string } {
  const n = room.limit ?? 0;
  const brands = `${n} ${n === 1 ? "brand" : "brands"}`;
  return brandsAreOver(room)
    ? { title: "Pick the brands that stay", line: `Your plan has room for ${brands}. The brands you do not pick are paused, never deleted: you can still see, download and delete them. Nothing new can be made until you pick.` }
    : { title: "Open and paused brands", line: `Your plan has room for ${brands}. A paused brand is kept whole: you can see, download and delete it, and nothing new is made in it.` };
}

/** What the people of a read-only workspace are told. A client is never shown this. */
export const READ_ONLY_NOTE = "This workspace is read-only. You can see, download and delete your work. The Owner can manage the plan in Settings.";

/** What the people of a workspace are told while a payment is in dispute. A client is never shown this. */
export const DISPUTE_NOTE = "A payment for this workspace is in dispute. The workspace is read-only while the dispute is open: you can see, download and delete your work.";

/** What a person is told when a change is refused because of the brands of the plan. */
export const BRAND_HOLD_NOTES: Record<string, string> = {
  brands_over_limit: "This workspace has more brands than its plan has room for. Nothing new can be made until the Owner picks which brands stay, in Settings.",
  brand_paused: "This brand is paused: the plan has no room for it. The Owner can open it again in Settings.",
  plan_ended: READ_ONLY_NOTE,
  payment_disputed: DISPUTE_NOTE,
  view_only: "This workspace is for viewing only.",
};

/** How many briefs have an image being made at this moment, and the fair-use guard, the same for every plan. */
export interface BriefRoom {
  making: number;
  limit: number;
}

/** What a person is told when the fair-use guard is met. It is not a plan's limit: no plan changes it. */
export const BRIEF_LIMIT_NOTE = "Papa. is making the images of many briefs for this workspace right now, the most at one time. This image was not started, and fal.ai charged nothing for it. Try again in a few minutes, when one of those briefs is ready.";

/** What a person is told when the plan has no room for one more brand. */
export const BRAND_LIMIT_NOTE = "Your plan has no room for another brand. Delete a brand, or the Owner can change the plan in Settings.";

export const MAX_EXTRA_BRANDS = 50;
const RANK = ["solo", "team", "agency"];

/** List prices in US dollars. A test holds them to the Stripe catalogue (`scripts/stripe-catalogue.mjs`). */
export const PLANS = new Map([
  ["solo", { name: "Solo", usd: 49 }],
  ["team", { name: "Team", usd: 129 }],
  ["agency", { name: "Agency", usd: 299 }],
]);
export const EXTRA_BRAND_USD = 25;
const FAILED = new Set(["past_due", "unpaid", "incomplete"]);
const ENDED = new Set(["canceled", "incomplete_expired"]);

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The words "Plan and billing" shows for a plan. The exact amount with tax is on Stripe's page, not here. */
export function planSummary(billing: PlanState, isOwner: boolean, readOnly = false, disputed = false): { name: string; price: string | null; state: string; needsCard: boolean; ended: boolean } {
  const known = PLANS.get(billing.plan);
  const extra =
    billing.extraBrands === 1
      ? ` and 1 extra brand at US$${EXTRA_BRAND_USD} a month`
      : billing.extraBrands > 1
        ? ` and ${billing.extraBrands} extra brands at US$${EXTRA_BRAND_USD} a month each`
        : "";
  const name = known?.name ?? "Your plan";
  // `readOnly` is the API's word: a plan that was on and is not now, where the lock is on. Its price and its
  // changes are not shown. A first payment that never went through was never a plan.
  const over = ENDED.has(billing.status);
  const ended = over || readOnly;
  const needsCard = !(readOnly && disputed) && (FAILED.has(billing.status) || (readOnly && !over));
  // A plan that ended, or that is read-only, shows no price: nothing is charged for it.
  const price = known && !ended ? `US$${known.usd} a month${extra}, plus tax` : null;
  const kept = " The workspace is read-only: you can see, download and delete your work.";
  const periodEnd = billing.status === "trialing" ? billing.trialEnd ?? billing.currentPeriodEnd : billing.currentPeriodEnd;
  const endsOn = billing.cancelAtPeriodEnd ? day(billing.cancelAt ?? periodEnd) : null;
  let state: string;
  // A dispute is said first: it holds the workspace whatever the plan's state, and no card or new plan ends it.
  if (readOnly && disputed) state = DISPUTE_NOTE;
  else if (over) state = `This plan has ended.${readOnly ? kept : ""}`;
  // Stripe still holds this plan (`unpaid`, `paused`): it comes back on Stripe's page, not by a new Checkout.
  else if (readOnly) state = `This plan is not paid.${kept} ${isOwner ? "Update your card." : "The Owner can update the card."}`;
  // Only the Owner can act on the card, so only the Owner is told to.
  else if (needsCard) state = isOwner ? "The last payment did not go through. Update your card." : "The last payment did not go through. The Owner can update the card.";
  else if (endsOn && billing.cancelAt && Date.parse(billing.cancelAt) > Date.parse(periodEnd)) {
    // A custom end beyond this period can still have a payment before cancellation.
    state = `The plan ends on ${endsOn}. The next payment is on ${day(periodEnd)}.`;
  } else if (billing.status === "trialing") {
    state = endsOn ? `Free until ${endsOn}. The plan ends then and nothing is charged.` : `Free until ${day(periodEnd)}. The first payment is on that day.`;
  } else if (billing.status === "active") {
    state = endsOn ? `The plan ends on ${endsOn}. Nothing more is charged.` : `The next payment is on ${day(periodEnd)}.`;
  } else state = isOwner ? "Stripe is checking this plan. Open Stripe's page for the details." : "Stripe is checking this plan.";
  if (endsOn && !over && (readOnly || needsCard)) state += ` The plan ends on ${endsOn}.`;
  return { name, price, state, needsCard, ended };
}

/** "Team with 2 extra brands". */
export function targetName(target: PlanTarget): string {
  const name = PLANS.get(target.plan)?.name ?? "Your plan";
  if (target.extraBrands === 0) return `${name} with no extra brands`;
  return `${name} with ${target.extraBrands} extra ${target.extraBrands === 1 ? "brand" : "brands"}`;
}

/** Stripe's amount in the words of the screen: US$105.00. Another currency keeps its code. */
export function money(cents: number, currency: string): string {
  const sum = (Math.abs(cents) / 100).toFixed(2);
  const sign = cents < 0 ? "-" : "";
  return currency.toLowerCase() === "usd" ? `${sign}US$${sum}` : `${sign}${sum} ${currency.toUpperCase()}`;
}

/**
 * Whether the screen can ask Stripe for this change, and why not. The API holds the same rules; this only
 * saves a press. More of one thing and less of the other is two changes.
 */
export function changeCheck(current: PlanTarget, target: PlanTarget): "ok" | "same" | "one_at_a_time" {
  const plan = Math.sign(RANK.indexOf(target.plan) - RANK.indexOf(current.plan));
  const brands = Math.sign(target.extraBrands - current.extraBrands);
  if (plan === 0 && brands === 0) return "same";
  return plan * brands < 0 ? "one_at_a_time" : "ok";
}

/** Whether the Owner can change this plan now. A plan that is ending or has an open payment is changed on Stripe's page first. */
export function canChange(billing: PlanState): boolean {
  return (billing.status === "active" || billing.status === "trialing") && !billing.cancelAtPeriodEnd && PLANS.has(billing.plan);
}

/** What the Owner reads before the one press that makes the change. Every amount and date is Stripe's. */
export function previewWords(target: PlanTarget, preview: ChangePreview): { title: string; lines: string[]; button: string } {
  const sum = money(preview.amount, preview.currency);
  if (preview.when === "now") {
    const start = preview.endsTrial ? "Your free trial ends today." : "The change starts today.";
    const charge = preview.endsTrial ? "You pay for the first full month." : "You pay for the rest of this billing month.";
    return {
      title: `Change to ${targetName(target)}`,
      lines: [`${start} ${preview.amount === 0 ? "Nothing is charged today." : charge}`],
      button: preview.amount === 0 ? "Confirm change" : `Pay ${sum}`,
    };
  }
  return {
    title: `Change to ${targetName(target)}`,
    lines: [`The change starts on ${day(preview.at)}. Until then the plan stays as it is.`, `The payment on that day is ${sum}, with tax. Nothing is charged today and nothing is paid back.`, "You can undo this until that day."],
    button: `Change on ${day(preview.at)}`,
  };
}

/** The line for a change that waits. */
export function pendingWords(pending: NonNullable<PlanState["pending"]>): string {
  return `On ${day(pending.at)} the plan changes to ${targetName(pending)}.`;
}

/** Whether the plan Papa. shows is the one a change asked for: as the plan, or as what waits. */
export function changeShows(billing: PlanState, target: PlanTarget): boolean {
  const same = (a: PlanTarget) => a.plan === target.plan && a.extraBrands === target.extraBrands;
  return billing.pending ? same(billing.pending) : same(billing);
}

/** Shown when the change is made at Stripe and Papa. has not read it yet. */
export const CONFIRMING = "Stripe made the change. This page shows it in a minute. Do not change the plan again until then.";

/** Why a change was refused, by the API's code. The words match the API's own message. */
export function changeRefusal(code: string | undefined): string {
  switch (code) {
    case "forbidden":
      return "Only the Owner can do this.";
    case "no_plan":
      return "This workspace has no plan at Stripe.";
    case "plan_not_active":
      return "A payment for this plan is open. Open Stripe's page to pay it, then change the plan.";
    case "plan_ending":
      return "This plan is set to end. Open Stripe's page to keep it, then change it.";
    case "pending_change":
      return "A change is set for the end of the paid month. Undo it first.";
    case "no_change":
      return "This is the plan the workspace has.";
    case "mixed_change":
      return "Make one change at a time: first the plan, then the extra brands.";
    case "no_pending":
      return "No change is waiting.";
    case "preview_expired":
      return "This amount is more than 15 minutes old. Look at the change again.";
    case "amount_changed":
      return "The amount changed. Look at the change again.";
    case "payment_method_changed":
      return "Your payment details changed. Check the new summary before you pay.";
    case "payment_failed":
      return "Payment failed. Your plan is unchanged. Update your card on Stripe and try again.";
    case "authentication_required":
      return "Your bank needs to confirm this payment. Complete the bank check on Stripe or use another card. Your plan is unchanged.";
    default:
      return "Stripe did not answer. Try again.";
  }
}
