/** The plan of a workspace as Papa. keeps it from Stripe's messages. No Stripe id. */
export interface PlanState {
  plan: string;
  status: string;
  extraBrands: number;
  trialEnd: string | null;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
}

const PLANS = new Map([
  ["solo", { name: "Solo", usd: 49 }],
  ["team", { name: "Team", usd: 129 }],
  ["agency", { name: "Agency", usd: 299 }],
]);
const EXTRA_BRAND_USD = 25;
const FAILED = new Set(["past_due", "unpaid", "incomplete"]);
const ENDED = new Set(["canceled", "incomplete_expired"]);

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The words "Plan and billing" shows for a plan. The exact amount with tax is on Stripe's page, not here. */
export function planSummary(billing: PlanState): { name: string; price: string | null; state: string; needsCard: boolean; ended: boolean } {
  const known = PLANS.get(billing.plan);
  const extra =
    billing.extraBrands === 1
      ? ` and 1 extra brand at US$${EXTRA_BRAND_USD} a month`
      : billing.extraBrands > 1
        ? ` and ${billing.extraBrands} extra brands at US$${EXTRA_BRAND_USD} a month each`
        : "";
  const price = known ? `US$${known.usd} a month${extra}, plus tax` : null;
  const name = known?.name ?? "Your plan";
  const ended = ENDED.has(billing.status);
  const needsCard = FAILED.has(billing.status);
  let state: string;
  if (ended) state = "This plan has ended.";
  else if (needsCard) state = "The last payment did not go through. Update your card.";
  else if (billing.status === "trialing") {
    const until = day(billing.trialEnd ?? billing.currentPeriodEnd);
    state = billing.cancelAtPeriodEnd ? `Free until ${until}. The plan ends then and nothing is charged.` : `Free until ${until}. The first payment is on that day.`;
  } else if (billing.status === "active") {
    const on = day(billing.currentPeriodEnd);
    state = billing.cancelAtPeriodEnd ? `The plan ends on ${on}. Nothing more is charged.` : `The next payment is on ${on}.`;
  } else state = "Stripe is checking this plan. Open Stripe's page for the details.";
  return { name, price, state, needsCard, ended };
}
