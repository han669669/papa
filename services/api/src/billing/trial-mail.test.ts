import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderFirstDraftsMail, type FirstDraftsMail } from "../providers/mail.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { isTrialMailDue, MemoryPapaStore, TRIAL_MAIL_FROM_DAYS_LEFT, TRIAL_MAIL_UNTIL_DAYS_LEFT, type OrgBillingInput } from "../store/repository.js";
import { isTrialMailEvent, sendFirstDraftsMails, TRIAL_MAIL_BUDGET_MS } from "./trial-mail.js";

const DAY = 24 * 3600_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY).toISOString();

const plan = (status: string, trialEnd: string | null): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: "sub_1",
  plan: "solo",
  status,
  extraBrands: 0,
  trialEnd,
  currentPeriodEnd: inDays(30),
  cancelAtPeriodEnd: false,
});

let events = 0;
async function setup(status = "trialing", trialEnd: string | null = inDays(26.5)) {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  await store.updateOrgBilling(org.id, { id: `evt_${(events += 1)}`, type: "test" }, async () => plan(status, trialEnd));
  const sent: FirstDraftsMail[] = [];
  const run = async (ok = true) =>
    (await sendFirstDraftsMails({ store, webAppUrl: "https://app.example.test", send: async (mail) => (sent.push(mail), ok) })).sent;
  return { store, org, sent, run };
}

describe("the email on day 3 of a free trial", () => {
  it("does not take a workspace while a message from Stripe about it is being handled", async () => {
    const t = await setup();
    let ended!: () => void;
    const wait = new Promise<void>((resolve) => (ended = resolve));
    const message = t.store.updateOrgBilling(t.org.id, { id: "evt_end", type: "test" }, async () => (await wait, plan("canceled", null)));
    const claim = t.store.claimFirstDraftsMail(t.org.id);
    ended();
    await message;
    expect(await claim).toBeNull();
  });

  it("takes no new workspace after its 10 seconds, and says how many it left", async () => {
    const t = await setup();
    let clock = 0;
    const out = await sendFirstDraftsMails({ store: t.store, webAppUrl: "https://app.example.test", now: () => (clock += TRIAL_MAIL_BUDGET_MS), send: async () => true });
    expect(out).toEqual({ sent: 0, left: 1 });
    expect(await t.run()).toBe(1);
  });

  it("gives the email back when the send throws, and tries the giving back twice", async () => {
    const t = await setup();
    let releases = 0;
    const store = {
      listTrialsDueFirstDraftsMail: () => t.store.listTrialsDueFirstDraftsMail(),
      claimFirstDraftsMail: (id: string) => t.store.claimFirstDraftsMail(id),
      releaseFirstDraftsMail: async (id: string) => {
        if ((releases += 1) === 1) throw new Error("no database");
        await t.store.releaseFirstDraftsMail(id);
      },
    };
    await expect(sendFirstDraftsMails({ store, webAppUrl: "https://app.example.test", send: async () => Promise.reject(new Error("boom")) })).rejects.toThrow("boom");
    expect(releases).toBe(2);
    expect(await t.run()).toBe(1);
  });

  it("does not go to a workspace whose only image was deleted", async () => {
    const t = await setup();
    const bins = (t.store as unknown as { bins: Map<string, unknown> }).bins;
    bins.set("bin", { id: "bin", orgId: t.org.id, rows: { creatives: [{ orgId: t.org.id, mediaKey: "k" }] } });
    expect(await t.run()).toBe(0);
  });

  it("goes once to the Owner of a workspace on day 3 that has made no image", async () => {
    const t = await setup();
    expect(await t.run()).toBe(1);
    expect(t.sent).toEqual([{ to: "owner@example.test", workspaceName: "Fizz", trialEnd: expect.any(String), link: "https://app.example.test" }]);
    expect(await t.run()).toBe(0);
    expect(t.sent).toHaveLength(1);
  });

  it("does not go before day 3, after day 9, or to a plan that is not a trial", async () => {
    for (const [status, end] of [
      ["trialing", inDays(27.5)],
      ["trialing", inDays(19.5)],
      ["trialing", null],
      ["active", inDays(26.5)],
      ["canceled", inDays(26.5)],
    ] as const) {
      const t = await setup(status, end);
      expect(await t.run()).toBe(0);
      expect(await t.store.claimFirstDraftsMail(t.org.id)).toBeNull();
    }
    const none = new MemoryPapaStore(createTestEnvelopeVault());
    const org = await none.createOrg("owner", "owner@example.test", { name: "No plan", slug: "no-plan" });
    expect(await none.claimFirstDraftsMail(org.id)).toBeNull();
  });

  it("does not go to a workspace that has made an image, or to a closed one", async () => {
    const made = await setup();
    (made.store as unknown as { creativesList: Array<{ orgId: string; mediaKey: string }> }).creativesList.push({ orgId: made.org.id, mediaKey: "k" });
    expect(await made.run()).toBe(0);

    const closed = await setup();
    await closed.store.closeOrg(closed.org.id, "owner", "fizz");
    expect(await closed.run()).toBe(0);
    expect(closed.sent).toEqual([]);
  });

  it("is tried again the next day when the mail service refused it", async () => {
    const t = await setup();
    expect(await t.run(false)).toBe(0);
    expect(await t.run()).toBe(1);
    expect(t.sent).toHaveLength(2);
  });

  it("is sent once when two runs meet", async () => {
    const t = await setup();
    expect((await Promise.all([t.run(), t.run()])).reduce((a, b) => a + b, 0)).toBe(1);
  });

  it("counts day 3 to day 9 the same way in the code and in the database", () => {
    const now = Date.now();
    expect(isTrialMailDue("trialing", new Date(now + TRIAL_MAIL_FROM_DAYS_LEFT * DAY).toISOString(), now)).toBe(true);
    expect(isTrialMailDue("trialing", new Date(now + TRIAL_MAIL_FROM_DAYS_LEFT * DAY + 1).toISOString(), now)).toBe(false);
    expect(isTrialMailDue("trialing", new Date(now + TRIAL_MAIL_UNTIL_DAYS_LEFT * DAY).toISOString(), now)).toBe(false);
    const file = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../db/migrations/0025_trial_mail.sql"), "utf8");
    expect(file).toContain(`trial_end <= now() + interval '${TRIAL_MAIL_FROM_DAYS_LEFT} days'`);
    expect(file).toContain(`trial_end > now() + interval '${TRIAL_MAIL_UNTIL_DAYS_LEFT} days'`);
    // The rule for the daily step only reads.
    expect(file.match(/CREATE POLICY[^;]*/g)).toEqual([expect.stringContaining("FOR SELECT")]);
  });

  it("is started only by the schedule, never by a web request", () => {
    expect(isTrialMailEvent({ trialMail: true })).toBe(true);
    expect(isTrialMailEvent({ trialMail: true, requestContext: {} })).toBe(false);
    expect(isTrialMailEvent({ body: '{"trialMail":true}', requestContext: {} })).toBe(false);
  });

  it("puts a workspace name into the mail as text, never as markup", () => {
    const mail = renderFirstDraftsMail({ to: "o@example.test", workspaceName: '<b>Fizz</b>\n"x"', trialEnd: "2027-01-09T03:00:00.000Z", link: "https://app.example.test" });
    expect(mail.subject).toBe("Your first drafts on Papa. are 3 steps away");
    expect(mail.html).toContain("&lt;b&gt;Fizz&lt;/b&gt;");
    expect(mail.html).not.toContain("<b>");
    expect(mail.text).toContain("Your 30 days free end on 9 January 2027.");
    expect(mail.text).toContain("1. Add your fal.ai key.\n2. Add a brand.\n3. Make your first drafts.");
  });
});
