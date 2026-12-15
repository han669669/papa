import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderPlanMail, type PlanMail } from "../providers/mail.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, PLAN_MAIL_HOLD_MS, PLAN_MAIL_KEEP_MS, type OrgBillingInput, type OrgBillingRecord } from "../store/repository.js";
import { CHARGE_SOON_MS, GRACE_MS, isPlanMailEvent, owePlanDateMails, planDateMailsFor, planMailsFor, READ_ONLY_SOON_MS, sendPlanMails } from "./plan-mail.js";

const plan = (status: string, over: Partial<OrgBillingInput> = {}): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: "sub_1",
  plan: "solo",
  status,
  extraBrands: 0,
  trialEnd: status === "trialing" ? "2027-01-31T00:00:00.000Z" : null,
  currentPeriodEnd: "2027-01-31T00:00:00.000Z",
  cancelAtPeriodEnd: false,
  ...over,
});
const kept = (status: string, over: Partial<OrgBillingInput> = {}): OrgBillingRecord => ({ ...plan(status, over), orgId: "o", updatedAt: "" });
const kinds = (before: OrgBillingRecord | null, after: OrgBillingInput) => planMailsFor(before, after, "evt_1").map((m) => m.kind);

describe("the emails a message of Stripe owes", () => {
  it("owes 'trial started' once for a trial, and not for a plan that starts paid", () => {
    expect(kinds(null, plan("trialing"))).toEqual(["trial_started"]);
    expect(kinds(kept("trialing"), plan("trialing"))).toEqual([]);
    expect(kinds(kept("canceled", { stripeSubscriptionId: "sub_0" }), plan("trialing"))).toEqual(["trial_started"]);
    expect(kinds(null, plan("active"))).toEqual([]);
    expect(planMailsFor(null, plan("trialing"), "evt_1")[0]).toMatchObject({ key: "trial_started:sub_1", facts: { plan: "solo", trialEnd: "2027-01-31T00:00:00.000Z" } });
  });

  it("owes 'payment failed' when the plan goes past due, once for a month", () => {
    expect(kinds(kept("active"), plan("past_due"))).toEqual(["payment_failed"]);
    expect(kinds(kept("past_due"), plan("past_due"))).toEqual([]);
    // Still unpaid when the next month comes due: that month owes its own email.
    expect(kinds(kept("past_due"), plan("past_due", { currentPeriodEnd: "2027-02-28T00:00:00.000Z" }))).toEqual(["payment_failed"]);
    expect(kinds(kept("trialing"), plan("past_due"))).toEqual(["payment_failed"]);
    expect(planMailsFor(kept("active"), plan("past_due"), "evt_1")[0]!.key).toBe("payment_failed:sub_1:2027-01-31T00:00:00.000Z");
  });

  it("owes 'plan changed' for another plan or another number of extra brands, and for nothing else", () => {
    expect(kinds(kept("active"), plan("active", { plan: "team" }))).toEqual(["plan_changed"]);
    expect(kinds(kept("active"), plan("active", { extraBrands: 2 }))).toEqual(["plan_changed"]);
    expect(kinds(kept("trialing"), plan("active"))).toEqual([]);
    expect(kinds(kept("active"), plan("canceled", { plan: "team" }))).toEqual(["plan_canceled"]);
    expect(kinds(kept("active", { stripeSubscriptionId: "sub_0" }), plan("active", { plan: "team" }))).toEqual([]);
    expect(kinds(kept("active"), plan("active", { cancelAtPeriodEnd: true }))).toEqual(["plan_canceled"]);
    expect(planMailsFor(kept("active"), plan("active", { plan: "team" }), "evt_9")[0]!.key).toBe("plan_changed:evt_9");
  });

  it("owes 'plan canceled' once when a plan is set to end or ends immediately", () => {
    const trialEnd = planMailsFor(kept("trialing"), plan("trialing", { cancelAtPeriodEnd: true }), "evt_c1");
    expect(trialEnd).toEqual([{ kind: "plan_canceled", key: "plan_canceled:evt_c1", facts: { plan: "solo", endsOn: "2027-01-31T00:00:00.000Z" } }]);
    const paidEnd = planMailsFor(kept("active"), plan("active", { cancelAtPeriodEnd: true }), "evt_c2");
    expect(paidEnd).toEqual([{ kind: "plan_canceled", key: "plan_canceled:evt_c2", facts: { plan: "solo", endsOn: "2027-01-31T00:00:00.000Z" } }]);
    const customCancelAt = planMailsFor(kept("active"), plan("active", { cancelAtPeriodEnd: true, cancelAt: "2027-01-20T00:00:00.000Z" }), "evt_c2b");
    expect(customCancelAt).toEqual([{ kind: "plan_canceled", key: "plan_canceled:evt_c2b", facts: { plan: "solo", endsOn: "2027-01-20T00:00:00.000Z" } }]);
    const immediate = planMailsFor(kept("active"), plan("canceled"), "evt_c3");
    expect(immediate).toEqual([{ kind: "plan_canceled", key: "plan_canceled:evt_c3", facts: { plan: "solo" } }]);
    // Already scheduled to end: no duplicate email when another update or the final end arrives.
    expect(kinds(kept("trialing", { cancelAtPeriodEnd: true }), plan("trialing", { cancelAtPeriodEnd: true }))).toEqual([]);
    expect(kinds(kept("trialing", { cancelAtPeriodEnd: true }), plan("canceled", { cancelAtPeriodEnd: true }))).toEqual([]);
  });
});

let events = 0;
async function setup() {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const set = (status: string, over: Partial<OrgBillingInput> = {}) => {
    const id = `evt_${(events += 1)}`;
    return store.updateOrgBilling(org.id, { id, type: "test" }, async () => plan(status, over), (before, after) => planMailsFor(before, after, id));
  };
  const sent: PlanMail[] = [];
  const run = (ok = true) => sendPlanMails({ store, webAppUrl: "https://app.example.test", send: async (mail) => (sent.push(mail), ok) });
  return { store, org, set, sent, run };
}

describe("the step that sends the emails about a plan", () => {
  afterEach(() => vi.useRealTimers());

  it("tries a refused email for 3 days and not after", async () => {
    const t = await setup();
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    await t.set("trialing");
    expect(await t.run(false)).toEqual({ sent: 0, left: 1 });
    vi.setSystemTime(start + PLAN_MAIL_KEEP_MS - 1000);
    expect(await t.run(false)).toEqual({ sent: 0, left: 1 });
    vi.setSystemTime(start + PLAN_MAIL_KEEP_MS);
    expect(await t.run()).toEqual({ sent: 0, left: 0 });
    expect(t.sent).toHaveLength(2);
  });

  it("an email a dead run took is taken again after 15 minutes, and a late giving back does not undo the new taking", async () => {
    const t = await setup();
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    await t.set("trialing");
    const [due] = await t.store.listPlanMailsDue();
    const dead = await t.store.claimPlanMail(t.org.id, due!.id);
    expect(dead).not.toBeNull();
    expect(await t.run()).toEqual({ sent: 0, left: 0 });
    vi.setSystemTime(start + PLAN_MAIL_HOLD_MS - 1000);
    expect((await t.run()).sent).toBe(0);
    vi.setSystemTime(start + PLAN_MAIL_HOLD_MS);
    const second = await t.store.claimPlanMail(t.org.id, due!.id);
    expect(second && second.token !== dead!.token).toBe(true);
    await t.store.releasePlanMail(t.org.id, due!.id, dead!.token);
    expect(await t.store.listPlanMailsDue()).toEqual([]);
    await t.store.markPlanMailSent(t.org.id, due!.id, dead!.token);
    await t.store.releasePlanMail(t.org.id, due!.id, second!.token);
    expect((await t.run()).sent).toBe(1);
    vi.setSystemTime(start + 2 * PLAN_MAIL_HOLD_MS + 1000);
    expect(await t.store.listPlanMailsDue()).toEqual([]);
  });

  it("sends each email once to the Owner", async () => {
    const t = await setup();
    await t.set("trialing");
    await t.set("trialing");
    expect(await t.run()).toEqual({ sent: 1, left: 0 });
    expect(await t.run()).toEqual({ sent: 0, left: 0 });
    await t.set("active", { plan: "team", extraBrands: 1 });
    await t.set("past_due", { plan: "team", extraBrands: 1 });
    expect((await t.run()).sent).toBe(2);
    expect(t.sent.map((m) => [m.to, m.kind, m.link])).toEqual([
      ["owner@example.test", "trial_started", "https://app.example.test"],
      ["owner@example.test", "plan_changed", "https://app.example.test"],
      ["owner@example.test", "payment_failed", "https://app.example.test"],
    ]);
  });

  it("two runs at once send one email, and a refused email is tried again", async () => {
    const t = await setup();
    await t.set("trialing");
    expect(await t.run(false)).toEqual({ sent: 0, left: 1 });
    const both = await Promise.all([t.run(), t.run()]);
    expect(both[0].sent + both[1].sent).toBe(1);
    expect(t.sent).toHaveLength(2);
    const boom = sendPlanMails({ store: t.store, webAppUrl: "x", send: async () => Promise.reject(new Error("down")) });
    await t.set("past_due");
    await expect(boom).resolves.toBeDefined();
    await expect(sendPlanMails({ store: t.store, webAppUrl: "x", send: async () => Promise.reject(new Error("down")) })).rejects.toThrow("down");
    expect((await t.run()).sent).toBe(1);
  });

  it("a dispute that opens owes one email, also when Stripe says it twice, and none when it closes", async () => {
    const t = await setup();
    await t.set("active");
    for (const [id, open] of [["evt_a", true], ["evt_b", true], ["evt_c", false]] as const) {
      await t.store.setOrgDispute(t.org.id, { id, type: "test" }, async () => ({ id: "dp_1", open }));
    }
    expect((await t.run()).sent).toBe(1);
    expect(t.sent[0]).toMatchObject({ kind: "dispute_opened", to: "owner@example.test" });
  });

  it("sends nothing for a deleted workspace, nor after 3 days, nor past its time", async () => {
    const t = await setup();
    await t.set("trialing");
    expect(await sendPlanMails({ store: t.store, webAppUrl: "x", send: async () => true, budgetMs: 0 })).toEqual({ sent: 0, left: 1 });
    await t.store.closeOrg(t.org.id, "owner", "fizz");
    expect((await t.run()).sent).toBe(0);
  });

  it("knows the schedule's event from a web request", () => {
    expect(isPlanMailEvent({ planMail: true })).toBe(true);
    expect(isPlanMailEvent({ planMail: true, requestContext: {} })).toBe(false);
    expect(isPlanMailEvent({})).toBe(false);
    expect(isPlanMailEvent(null)).toBe(false);
  });
});

describe("the emails a plan owes by date", () => {
  afterEach(() => vi.useRealTimers());
  const END = Date.parse("2027-01-31T00:00:00.000Z");
  const dated = (billing: OrgBillingRecord, failedAt: number | null, now: number) => planDateMailsFor(billing, failedAt === null ? null : new Date(failedAt).toISOString(), now).map((m) => m.kind);

  it("owes the email before the first charge in the last 3 days of a trial, and none for a trial set to end", () => {
    expect(dated(kept("trialing"), null, END - CHARGE_SOON_MS - 1000)).toEqual([]);
    expect(dated(kept("trialing"), null, END - CHARGE_SOON_MS)).toEqual(["charge_soon"]);
    expect(dated(kept("trialing"), null, END - 1000)).toEqual(["charge_soon"]);
    expect(dated(kept("trialing"), null, END)).toEqual([]);
    expect(dated(kept("trialing", { cancelAtPeriodEnd: true }), null, END - 1000)).toEqual([]);
    expect(dated(kept("active"), null, END - 1000)).toEqual([]);
    expect(planDateMailsFor(kept("trialing", { plan: "team", extraBrands: 1 }), null, END - 1000)[0]).toMatchObject({ key: "charge_soon:sub_1", facts: { plan: "team", extraBrands: 1, trialEnd: "2027-01-31T00:00:00.000Z" } });
  });

  it("starts at another workspace each run, stops by the clock, and one fault does not stop the others", async () => {
    const seen: string[] = [];
    let clock = 0;
    const store = {
      listPlanDateOrgs: async () => ["a", "b", "c"],
      owePlanDateMails: async (orgId: string) => {
        seen.push(orgId);
        clock += 10;
        if (orgId === "c") throw new Error("down");
        return 1;
      },
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await owePlanDateMails({ store, now: () => clock, random: () => 0.7, budgetMs: 1000 })).toBe(2);
    expect(seen).toEqual(["c", "a", "b"]);
    seen.length = 0;
    expect(await owePlanDateMails({ store, now: () => clock, random: () => 0.4, budgetMs: 15 })).toBe(1);
    expect(seen).toEqual(["b", "c"]);
    quiet.mockRestore();
  });

  it("owes the email before read-only from day 5 to day 7 of an open payment, once for each unpaid month", () => {
    const failed = END;
    expect(dated(kept("past_due"), failed, failed + READ_ONLY_SOON_MS - 1000)).toEqual([]);
    expect(dated(kept("past_due"), failed, failed + READ_ONLY_SOON_MS)).toEqual(["read_only_soon"]);
    expect(dated(kept("past_due"), failed, failed + GRACE_MS - 1000)).toEqual(["read_only_soon"]);
    expect(dated(kept("past_due"), failed, failed + GRACE_MS)).toEqual([]);
    expect(dated(kept("past_due"), null, failed + READ_ONLY_SOON_MS)).toEqual([]);
    expect(dated(kept("active"), failed, failed + READ_ONLY_SOON_MS)).toEqual([]);
    expect(planDateMailsFor(kept("past_due"), new Date(failed).toISOString(), failed + READ_ONLY_SOON_MS)[0]!.key).toBe("read_only_soon:sub_1:2027-01-31T00:00:00.000Z");
  });

  it("the hourly step owes each once, sends it, and owes nothing for a closed workspace", async () => {
    const t = await setup();
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    const owe = () => owePlanDateMails({ store: t.store });
    await t.set("trialing", { trialEnd: new Date(start + 10 * 86_400_000).toISOString() });
    await t.run();
    expect(await owe()).toBe(0);
    vi.setSystemTime(start + 7 * 86_400_000 + 1000);
    expect(await owe()).toBe(1);
    expect(await owe()).toBe(0);
    await t.run();
    expect(t.sent.map((m) => m.kind)).toEqual(["trial_started", "charge_soon"]);
    // The first charge fails. Five days later the second email is owed, once.
    vi.setSystemTime(start + 10 * 86_400_000);
    await t.set("past_due");
    await t.run();
    expect(await owe()).toBe(0);
    vi.setSystemTime(start + 15 * 86_400_000);
    expect(await owe()).toBe(1);
    expect(await owe()).toBe(0);
    await t.run();
    expect(t.sent.map((m) => m.kind)).toEqual(["trial_started", "charge_soon", "payment_failed", "read_only_soon"]);
    // Paid, and the next month fails: its own email, from that month's failure.
    await t.set("active");
    vi.setSystemTime(start + 40 * 86_400_000);
    await t.set("past_due", { currentPeriodEnd: "2027-03-31T00:00:00.000Z" });
    await t.run();
    vi.setSystemTime(start + 45 * 86_400_000 - 1000);
    expect(await owe()).toBe(0);
    vi.setSystemTime(start + 45 * 86_400_000 + 1000);
    expect(await owe()).toBe(1);
    expect(await owe()).toBe(0);
    await t.run();
    expect(t.sent.map((m) => m.kind).slice(4)).toEqual(["payment_failed", "read_only_soon"]);
    expect(t.sent.at(-1)!.facts.readOnlyOn).toBe(new Date(start + 47 * 86_400_000).toISOString());
    // A third unpaid month of a workspace that is then closed owes none.
    await t.set("active");
    vi.setSystemTime(start + 70 * 86_400_000);
    await t.set("past_due", { currentPeriodEnd: "2027-04-30T00:00:00.000Z" });
    vi.setSystemTime(start + 75 * 86_400_000 + 1000);
    expect((await t.store.closeOrg(t.org.id, "owner", "fizz")).ok).toBe(true);
    expect(await owe()).toBe(0);
  });
});

describe("the words of the emails about a plan", () => {
  const base = { to: "o@example.test", workspaceName: "Fizz <b>", link: "https://app.example.test" };
  it("names the plan, the day and the price, and escapes the name", () => {
    const trial = renderPlanMail({ ...base, kind: "trial_started", facts: { plan: "solo", trialEnd: "2027-01-31T00:00:00.000Z" } });
    expect(trial.text).toContain("31 January 2027");
    expect(trial.text).toContain("US$49 a month, plus tax where it applies");
    expect(trial.html).toContain("Fizz &lt;b&gt;");
    expect(trial.html).not.toContain("<b>");
    const changed = renderPlanMail({ ...base, kind: "plan_changed", facts: { plan: "team", extraBrands: 2 } });
    expect(changed.text).toContain("Team plan with 2 extra brands: US$179 a month");
    expect(renderPlanMail({ ...base, kind: "plan_changed", facts: { plan: "agency", extraBrands: 0 } }).text).toContain("Agency plan: US$299 a month");
    expect(renderPlanMail({ ...base, kind: "payment_failed", facts: { plan: "solo" } }).text).toContain("in 7 days");
    expect(renderPlanMail({ ...base, kind: "dispute_opened", facts: {} }).text).toContain("read-only");
    const soon = renderPlanMail({ ...base, kind: "charge_soon", facts: { plan: "team", extraBrands: 1, trialEnd: "2027-01-31T00:00:00.000Z" } });
    expect(soon.subject).toBe("Your free trial on Papa. ends on 31 January 2027");
    expect(soon.text).toContain("Team plan with 1 extra brand: US$154, plus tax where it applies");
    expect(soon.text).toContain("cancel before that day");
    const readOnly = renderPlanMail({ ...base, kind: "read_only_soon", facts: { plan: "solo", readOnlyOn: "2027-02-07T09:00:00.000Z" } });
    expect(readOnly.subject).toBe("Your Papa. workspace becomes read-only on 7 February 2027");
    expect(readOnly.text).toContain("If it is not paid by 7 February 2027, the workspace becomes read-only");
    expect(readOnly.text).not.toContain("2 days");
    const scheduledCancel = renderPlanMail({ ...base, kind: "plan_canceled", facts: { plan: "solo", endsOn: "2027-01-13T00:00:00.000Z" } });
    expect(scheduledCancel.subject).toBe("Your Papa. plan is set to end");
    expect(scheduledCancel.text).toContain("Solo plan for Fizz <b> is set to end on 13 January 2027");
    expect(scheduledCancel.text).toContain("It will not renew after that date.");
    expect(scheduledCancel.text).toContain("If your payments are up to date and there is no open dispute, you keep full access until 13 January 2027.");
    const endedCancel = renderPlanMail({ ...base, kind: "plan_canceled", facts: { plan: "solo" } });
    expect(endedCancel.subject).toBe("Your Papa. plan has ended");
    expect(endedCancel.text).toContain("It will not renew.");
    for (const cancellation of [scheduledCancel, endedCancel]) {
      expect(cancellation.text).toContain("Any overdue invoices still need to be paid.");
      expect(cancellation.html).toContain("Any overdue invoices still need to be paid.");
      expect(cancellation.text).not.toContain("Nothing more will be charged.");
    }
    expect(endedCancel.text).toContain("read-only");
    for (const kind of ["trial_started", "payment_failed", "plan_changed", "plan_canceled", "dispute_opened", "charge_soon", "read_only_soon"] as const) {
      expect(renderPlanMail({ ...base, kind, facts: { plan: "solo", trialEnd: "2027-01-31T00:00:00.000Z", endsOn: "2027-01-31T00:00:00.000Z" } }).text).toContain(base.link);
    }
  });

  it("the migration gives the step a rule that only reads, and the app no delete", () => {
    const file = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../db/migrations/0029_plan_mail.sql"), "utf8");
    expect(file).toContain("FORCE ROW LEVEL SECURITY");
    expect(file).toMatch(/CREATE POLICY plan_mail_send_read ON plan_mail\s+FOR SELECT/);
    expect(file).toContain("current_setting('app.plan_mail', true) = 'on'");
    expect(file).toContain("REVOKE ALL ON plan_mail FROM papa_app");
    expect(file.match(/GRANT[^;]*ON plan_mail[^;]*;/g)).toEqual(["GRANT SELECT, INSERT, UPDATE ON plan_mail TO papa_app;"]);
    expect(file).toContain("AND sent_at IS NULL");
  });

  it("the migration for the emails by date shows the step only trials about to end and open payments, and gives no write", () => {
    const file = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../db/migrations/0030_plan_date_mail.sql"), "utf8");
    expect(file).toMatch(/CREATE POLICY org_billing_plan_date_read ON org_billing\s+FOR SELECT/);
    expect(file).toContain("current_setting('app.plan_mail', true) = 'on'");
    expect(file).toContain("status = 'past_due'");
    expect(file).toContain("trial_end <= now() + interval '3 days'");
    expect(file).toContain("status = 'trialing' AND cancel_at_period_end = false");
    expect(file).toContain("'charge_soon', 'read_only_soon'");
    expect(file).not.toMatch(/GRANT|FOR (ALL|INSERT|UPDATE|DELETE)/);
  });
});
