// The one switch for "a person can pay for a plan". It is false until Stripe Checkout is open on production.
// Set it to true in the pull request that opens Checkout. The Pricing page and /llms.txt read it and change together.
// Before you set it: the owner reviews the launch wording (in pricing.astro and llms.txt.ts), and the prices and
// terms there must match what Checkout charges and what the Refunds and Terms pages say.
export const PAID_PLANS_OPEN = false;
