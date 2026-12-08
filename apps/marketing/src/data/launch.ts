// The one switch for "a person can pay for a plan". It is false until Stripe Checkout is open on production.
// Set it to true in the pull request that opens Checkout: the Pricing page drops its "Paid plans open soon" line
// and /llms.txt changes to the launch wording, both from this value. Nothing else needs to be remembered.
export const PAID_PLANS_OPEN = false;
