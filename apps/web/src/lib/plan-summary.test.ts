import { describe, expect, it } from "vitest";
// @ts-expect-error The catalogue script is plain JavaScript with no types.
import { CATALOGUE } from "../../../../scripts/stripe-catalogue.mjs";
import { canChange, DISPUTE_NOTE, changeCheck, changeRefusal, changeShows, EXTRA_BRAND_USD, money, paymentLabel, pendingWords, PLANS, planSummary, previewWords, targetName, type ChangePreview, type PlanState } from "./plan-summary.js";

const base: PlanState = { plan: "solo", status: "active", extraBrands: 0, trialEnd: null, currentPeriodEnd: "2027-01-08T10:00:00.000Z", cancelAtPeriodEnd: false };
const of = (over: Partial<PlanState>, isOwner = true) => planSummary({ ...base, ...over }, isOwner);

describe("planSummary", () => {
  it("names the plan and its price", () => {
    expect(of({}).name).toBe("Solo");
    expect(of({}).price).toBe("US$49 a month, plus tax");
    expect(of({ plan: "team" }).price).toBe("US$129 a month, plus tax");
    expect(of({ plan: "agency" }).price).toBe("US$299 a month, plus tax");
  });

  it("adds extra brands to the price line", () => {
    expect(of({ extraBrands: 1 }).price).toBe("US$49 a month and 1 extra brand at US$25 a month, plus tax");
    expect(of({ plan: "team", extraBrands: 3 }).price).toBe("US$129 a month and 3 extra brands at US$25 a month each, plus tax");
  });

  it("a free trial says when it ends and what comes then", () => {
    const trial = of({ status: "trialing", trialEnd: "2027-01-08T10:00:00.000Z" });
    expect(trial.state).toBe("Free until 8 January 2027. The first payment is on that day.");
    expect(trial.needsCard).toBe(false);
    expect(of({ status: "trialing", trialEnd: "2027-01-08T10:00:00.000Z", cancelAtPeriodEnd: true }).state).toBe(
      "Free until 8 January 2027. The plan ends then and nothing is charged.",
    );
  });

  it("a paid plan says the next payment, or the last day when it is cancelled", () => {
    expect(of({}).state).toBe("The next payment is on 8 January 2027.");
    expect(of({ cancelAtPeriodEnd: true }).state).toBe("The plan ends on 8 January 2027. Nothing more is charged.");
  });

  it("a failed payment asks for the card", () => {
    for (const status of ["past_due", "unpaid", "incomplete"]) {
      const s = of({ status });
      expect(s.state, status).toBe("The last payment did not go through. Update your card.");
      expect(s.needsCard).toBe(true);
    }
  });

  it("uses Stripe's exact cancellation day in UTC ahead of the trial and paid period dates", () => {
    const scheduled = { cancelAtPeriodEnd: true, cancelAt: "2027-01-05T23:59:59.000Z" };
    expect(of(scheduled).state).toBe("The plan ends on 5 January 2027. Nothing more is charged.");
    expect(of({ ...scheduled, status: "trialing", trialEnd: base.currentPeriodEnd }).state)
      .toBe("Free until 5 January 2027. The plan ends then and nothing is charged.");
    expect(of({ ...scheduled, status: "past_due" }).state).toContain("Update your card. The plan ends on 5 January 2027.");
    expect(of({ ...scheduled, cancelAt: null }).state).toBe("The plan ends on 8 January 2027. Nothing more is charged.");
    expect(of({ ...scheduled, cancelAt: "2027-02-01T00:00:00.000Z" }).state)
      .toBe("The plan ends on 1 February 2027. The next payment is on 8 January 2027.");
    expect(of({ ...scheduled, cancelAtPeriodEnd: false }).state).toBe("The next payment is on 8 January 2027.");
  });

  it("a person who cannot act on the card is not told to", () => {
    expect(of({ status: "past_due" }, false).state).toBe("The last payment did not go through. The Owner can update the card.");
    expect(of({ status: "past_due" }, false).needsCard).toBe(true);
    expect(of({ status: "paused" }, false).state).toBe("Stripe is checking this plan.");
  });

  it("the prices are the ones of the Stripe catalogue", () => {
    const cents = new Map((CATALOGUE as Array<{ key: string; amount: number }>).map((item) => [item.key, item.amount]));
    expect([...PLANS.keys()].sort()).toEqual(["agency", "solo", "team"]);
    for (const [key, plan] of PLANS) expect(cents.get(key), key).toBe(plan.usd * 100);
    expect(cents.get("extra_brand")).toBe(EXTRA_BRAND_USD * 100);
    expect(cents.size).toBe(PLANS.size + 1);
  });

  it("an ended plan says so, with no date of a next payment", () => {
    for (const status of ["canceled", "incomplete_expired"]) {
      const s = of({ status });
      expect(s.state, status).toBe("This plan has ended.");
      expect(s.ended).toBe(true);
    }
  });

  it("a read-only workspace says so, shows no price to change, and points to the card where Stripe still holds the plan", () => {
    const kept = "The workspace is read-only: you can see, download and delete your work.";
    expect(planSummary({ ...base, status: "canceled" }, true, true)).toMatchObject({ state: `This plan has ended. ${kept}`, price: null });
    expect(planSummary(base, true).price).toBe("US$49 a month, plus tax");
    for (const status of ["unpaid", "paused"]) {
      const owner = planSummary({ ...base, status }, true, true);
      expect([status, owner.state, owner.ended, owner.needsCard, owner.price]).toEqual([status, `This plan is not paid. ${kept} Update your card.`, true, true, null]);
      expect(planSummary({ ...base, status }, false, true).state).toBe(`This plan is not paid. ${kept} The Owner can update the card.`);
    }
    // The API did not say read-only (the lock is off): nothing here says it.
    expect(planSummary({ ...base, status: "canceled" }, true).state).toBe("This plan has ended.");
  });

  it("a dispute is said first, asks for no card, and shows no price", () => {
    for (const status of ["active", "canceled", "unpaid", "past_due"]) {
      const s = planSummary({ ...base, status }, true, true, true);
      expect([status, s.state, s.needsCard, s.ended, s.price]).toEqual([status, DISPUTE_NOTE, false, true, null]);
    }
    // The API did not say read-only (the lock is off): a dispute changes nothing here.
    expect(planSummary(base, true, false, true).price).toBe("US$49 a month, plus tax");
  });

  it("a state Papa. has no words for never claims a payment date", () => {
    const s = of({ status: "paused" });
    expect(s.state).toBe("Stripe is checking this plan. Open Stripe's page for the details.");
    expect(s.ended).toBe(false);
  });

  it("a plan Papa. does not know is shown without a price", () => {
    const s = of({ plan: "house" });
    expect(s.name).toBe("Your plan");
    expect(s.price).toBeNull();
  });

  it("a trial with no end date does not invent one", () => {
    expect(of({ status: "trialing", trialEnd: null }).state).toBe("Free until 8 January 2027. The first payment is on that day.");
  });
});

describe("a change of plan, in words", () => {
  const preview = (over: Partial<ChangePreview>): ChangePreview => ({
    when: "now", amount: 10500, subtotal: 10000, tax: 500, currency: "usd", at: "2026-12-09T10:00:00.000Z",
    prorationDate: 1, endsTrial: false, paymentMethod: { type: "link" }, paymentMethodToken: "preview", differentDefault: false, ...over,
  });

  it("names only the payment method that Stripe will use", () => {
    expect(paymentLabel({ type: "card", brand: "visa", last4: "4242" })).toBe("Visa ending in 4242");
    expect(paymentLabel({ type: "link" })).toBe("Link");
    expect(paymentLabel({ type: "sepa_debit", last4: "0123" })).toBe("SEPA Direct Debit ending in 0123");
    expect(paymentLabel({ type: "apple_pay" })).toBe("Apple Pay");
    expect(paymentLabel(null)).toBe("Add a payment method on Stripe before you pay.");
  });

  it("names the target", () => {
    expect(targetName({ plan: "team", extraBrands: 0 })).toBe("Team with no extra brands");
    expect(targetName({ plan: "solo", extraBrands: 1 })).toBe("Solo with 1 extra brand");
    expect(targetName({ plan: "agency", extraBrands: 4 })).toBe("Agency with 4 extra brands");
  });

  it("writes Stripe's amount, and keeps the code of another currency", () => {
    expect(money(10500, "usd")).toBe("US$105.00");
    expect(money(5, "USD")).toBe("US$0.05");
    expect(money(0, "usd")).toBe("US$0.00");
    expect(money(-4900, "usd")).toBe("-US$49.00");
    expect(money(12345, "sgd")).toBe("123.45 SGD");
  });

  it("more: the amount is charged today, and the button says the amount", () => {
    const words = previewWords({ plan: "team", extraBrands: 1 }, preview({}));
    expect(words.title).toBe("Change to Team with 1 extra brand");
    expect(words.lines[0]).toBe("The change starts today. You pay for the rest of this billing month.");
    expect(words.button).toBe("Pay US$105.00");
    const free = previewWords({ plan: "team", extraBrands: 1 }, preview({ amount: 0 }));
    expect(free.button).toBe("Confirm change");
    expect(free.lines).toEqual(["The change starts today. Nothing is charged today."]);
    expect(previewWords({ plan: "team", extraBrands: 1 }, preview({ amount: 0, endsTrial: true })).lines)
      .toEqual(["Your free trial ends today. Nothing is charged today."]);
  });

  it("more in the free trial says the trial ends today", () => {
    const words = previewWords({ plan: "team", extraBrands: 0 }, preview({ amount: 12900, endsTrial: true }));
    expect(words.lines).toEqual(["Your free trial ends today. You pay for the first full month."]);
  });

  it("less: the day it starts, the payment on that day, nothing today and nothing back", () => {
    const words = previewWords({ plan: "solo", extraBrands: 0 }, preview({ when: "period_end", amount: 4900, at: "2027-01-08T10:00:00.000Z" }));
    expect(words.lines).toEqual([
      "The change starts on 8 January 2027. Until then the plan stays as it is.",
      "The payment on that day is US$49.00, with tax. Nothing is charged today and nothing is paid back.",
      "You can undo this until that day.",
    ]);
    expect(words.button).toBe("Change on 8 January 2027");
  });

  it("says what waits", () => {
    expect(pendingWords({ plan: "solo", extraBrands: 0, at: "2027-01-08T10:00:00.000Z" })).toBe("On 8 January 2027 the plan changes to Solo with no extra brands.");
  });

  it("one change at a time, and no change of the same plan", () => {
    const now = { plan: "team", extraBrands: 1 };
    expect(changeCheck(now, now)).toBe("same");
    expect(changeCheck(now, { plan: "agency", extraBrands: 1 })).toBe("ok");
    expect(changeCheck(now, { plan: "agency", extraBrands: 3 })).toBe("ok");
    expect(changeCheck(now, { plan: "solo", extraBrands: 0 })).toBe("ok");
    expect(changeCheck(now, { plan: "agency", extraBrands: 0 })).toBe("one_at_a_time");
    expect(changeCheck(now, { plan: "solo", extraBrands: 2 })).toBe("one_at_a_time");
  });

  it("only a running plan that is not ending can be changed", () => {
    expect(canChange(base)).toBe(true);
    expect(canChange({ ...base, status: "trialing" })).toBe(true);
    expect(canChange({ ...base, cancelAtPeriodEnd: true })).toBe(false);
    expect(canChange({ ...base, status: "past_due" })).toBe(false);
    expect(canChange({ ...base, status: "canceled" })).toBe(false);
    expect(canChange({ ...base, plan: "other" })).toBe(false);
  });

  it("each refusal of the API has its words, and an unknown one asks to try again", () => {
    const words: Record<string, string> = {
      forbidden: "Only the Owner can do this.",
      no_plan: "This workspace has no plan at Stripe.",
      plan_not_active: "A payment for this plan is open. Open Stripe's page to pay it, then change the plan.",
      plan_ending: "This plan is set to end. Open Stripe's page to keep it, then change it.",
      pending_change: "A change is set for the end of the paid month. Undo it first.",
      no_change: "This is the plan the workspace has.",
      mixed_change: "Make one change at a time: first the plan, then the extra brands.",
      no_pending: "No change is waiting.",
      preview_expired: "This amount is more than 15 minutes old. Look at the change again.",
      amount_changed: "The amount changed. Look at the change again.",
      payment_method_changed: "Your payment details changed. Check the new summary before you pay.",
      payment_failed: "Payment failed. Your plan is unchanged. Update your card on Stripe and try again.",
      authentication_required: "Your bank needs to confirm this payment. Complete the bank check on Stripe or use another card. Your plan is unchanged.",
    };
    for (const [code, text] of Object.entries(words)) expect(changeRefusal(code), code).toBe(text);
    // Each has its own words.
    expect(new Set(Object.values(words)).size).toBe(Object.keys(words).length);
    for (const code of [undefined, "try_again", "something_new"]) expect(changeRefusal(code)).toBe("Stripe did not answer. Try again.");
  });

  it("knows when the plan on the screen is the one a change asked for", () => {
    const team = { plan: "team", extraBrands: 1 };
    expect(changeShows({ ...base, plan: "team", extraBrands: 1 }, team)).toBe(true);
    expect(changeShows(base, team)).toBe(false);
    // A change that waits: the target is what comes next, not the plan of today.
    expect(changeShows({ ...base, plan: "agency", pending: { ...team, at: base.currentPeriodEnd } }, team)).toBe(true);
    expect(changeShows({ ...base, plan: "team", extraBrands: 1, pending: { plan: "solo", extraBrands: 0, at: base.currentPeriodEnd } }, team)).toBe(false);
  });
});

describe("the brands a plan has room for", () => {
  it("shows the count where a plan sets a number, and nothing where none does", async () => {
    const { brandRoomWords } = await import("./plan-summary.js");
    expect(brandRoomWords({ used: 1, limit: 1 })).toBe("1 of 1 brand in use.");
    expect(brandRoomWords({ used: 2, limit: 13 })).toBe("2 of 13 brands in use.");
    expect(brandRoomWords({ used: 4, limit: null })).toBeNull();
    expect(brandRoomWords(undefined)).toBeNull();
  });

  it("tells a person who met the fair-use guard what happened, that nothing was charged, and when to try again, with no word of a plan", async () => {
    const { BRIEF_LIMIT_NOTE } = await import("./plan-summary.js");
    expect(BRIEF_LIMIT_NOTE).toMatch(/not started/);
    expect(BRIEF_LIMIT_NOTE).toMatch(/charged nothing/);
    expect(BRIEF_LIMIT_NOTE).toMatch(/Try again in a few minutes/);
    expect(BRIEF_LIMIT_NOTE).not.toMatch(/plan|Owner|Settings/i);
  });
});

describe("brands over the plan's number", () => {
  it("names the paused brands, and asks the Owner to pick only when there is something to pick", async () => {
    const { brandRoomWords, brandsAreOver, brandsNeedPick, brandPickWords } = await import("./plan-summary.js");
    expect(brandRoomWords({ used: 1, limit: 1, paused: 2 })).toBe("1 of 1 brand in use. 2 paused.");
    expect(brandRoomWords({ used: 1, limit: 3, paused: 0 })).toBe("1 of 3 brands in use.");
    expect(brandsAreOver({ used: 3, limit: 1 })).toBe(true);
    expect(brandsAreOver({ used: 1, limit: 1, paused: 2 })).toBe(false);
    expect(brandsAreOver({ used: 9, limit: null })).toBe(false);
    expect(brandsNeedPick({ used: 3, limit: 1 })).toBe(true);
    expect(brandsNeedPick({ used: 1, limit: 1, paused: 2 })).toBe(true);
    expect(brandsNeedPick({ used: 1, limit: 3, paused: 0 })).toBe(false);
    expect(brandsNeedPick({ used: 4, limit: null, paused: 1 })).toBe(false);
    expect(brandsNeedPick(undefined)).toBe(false);
    expect(brandPickWords({ used: 3, limit: 1 }).title).toBe("Pick the brands that stay");
    expect(brandPickWords({ used: 3, limit: 1 }).line).toContain("room for 1 brand.");
    expect(brandPickWords({ used: 1, limit: 2, paused: 1 }).title).toBe("Open and paused brands");
  });
});
