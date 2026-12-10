import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { renderReadOnlyMail, type ReadOnlyMail } from "../providers/mail.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import { isReadOnlyKeepEvent, keepReadOnlyWorkspaces, READ_ONLY_KEEP_BUDGET_MS, readOnlyDeleteDay, readOnlyKeepAct, type ReadOnlyClock } from "./keep.js";

const DAY = 24 * 3600_000;
const T0 = Date.parse("2027-01-01T00:00:00Z");
const at = (days: number) => new Date(T0 + days * DAY).toISOString();

const plan = (status: string, sub = "sub_1"): OrgBillingInput => ({
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: sub,
  plan: "solo",
  status,
  extraBrands: 0,
  trialEnd: null,
  currentPeriodEnd: at(0),
  cancelAtPeriodEnd: false,
});
const clock = (c: Partial<ReadOnlyClock> = {}): ReadOnlyClock => ({ since: at(0), subscriptionId: "sub_1", firstMailAt: null, lastMailAt: null, ...c });
const ended = { status: "canceled", openDisputes: [] as string[], stripeSubscriptionId: "sub_1" };
const house = { plan: "agency" as const, brandLimit: null };

describe("the rule of the 90 days of a read-only workspace", () => {
  it("starts the days when the plan has ended, and not for a plan that is on, in grace or never had", () => {
    const none = clock({ since: null, subscriptionId: null });
    expect(readOnlyKeepAct(ended, null, none, T0)).toBe("start");
    for (const status of ["unpaid", "paused"]) expect(readOnlyKeepAct({ ...ended, status }, null, none, T0)).toBe("start");
    for (const status of ["active", "trialing", "past_due", "incomplete", "incomplete_expired"]) {
      expect(readOnlyKeepAct({ ...ended, status }, null, none, T0)).toBe("none");
    }
    expect(readOnlyKeepAct(null, null, none, T0)).toBe("none");
  });

  it("does not run while a payment is in dispute, and starts again when it closes", () => {
    const disputed = { ...ended, openDisputes: ["dp_1"] };
    expect(readOnlyKeepAct(disputed, null, clock({ since: null, subscriptionId: null }), T0)).toBe("none");
    expect(readOnlyKeepAct(disputed, null, clock(), T0 + 89 * DAY)).toBe("clear");
    expect(readOnlyKeepAct(ended, null, clock({ since: null, subscriptionId: null }), T0 + 89 * DAY)).toBe("start");
  });

  it("clears the days for a new plan and for a free plan from Papa., and starts new days when a new plan ends", () => {
    expect(readOnlyKeepAct({ ...ended, status: "active" }, null, clock({ lastMailAt: at(83) }), T0 + 100 * DAY)).toBe("clear");
    expect(readOnlyKeepAct(ended, house, clock({ lastMailAt: at(83) }), T0 + 100 * DAY)).toBe("clear");
    expect(readOnlyKeepAct({ ...ended, stripeSubscriptionId: "sub_2" }, null, clock({ lastMailAt: at(83) }), T0 + 100 * DAY)).toBe("start");
  });

  it("mails on day 60 and day 83 and deletes on day 90", () => {
    expect(readOnlyKeepAct(ended, null, clock(), T0 + 59.9 * DAY)).toBe("none");
    expect(readOnlyKeepAct(ended, null, clock(), T0 + 60 * DAY)).toBe("first_mail");
    expect(readOnlyKeepAct(ended, null, clock({ firstMailAt: at(60) }), T0 + 82.9 * DAY)).toBe("none");
    expect(readOnlyKeepAct(ended, null, clock({ firstMailAt: at(60) }), T0 + 83 * DAY)).toBe("last_mail");
    expect(readOnlyKeepAct(ended, null, clock({ firstMailAt: at(60), lastMailAt: at(83) }), T0 + 89.9 * DAY)).toBe("none");
    expect(readOnlyKeepAct(ended, null, clock({ firstMailAt: at(60), lastMailAt: at(83) }), T0 + 90 * DAY)).toBe("delete");
  });

  it("never deletes without the last email 7 days before, however late the step ran", () => {
    expect(readOnlyKeepAct(ended, null, clock(), T0 + 200 * DAY)).toBe("first_mail");
    expect(readOnlyKeepAct(ended, null, clock({ firstMailAt: at(60) }), T0 + 200 * DAY)).toBe("last_mail");
    expect(readOnlyKeepAct(ended, null, clock({ lastMailAt: at(200) }), T0 + 206.9 * DAY)).toBe("none");
    expect(readOnlyKeepAct(ended, null, clock({ lastMailAt: at(200) }), T0 + 207 * DAY)).toBe("delete");
    expect(readOnlyDeleteDay(at(0), "last", T0 + 200 * DAY)).toBe(at(207));
    expect(readOnlyDeleteDay(at(0), "last", T0 + 83 * DAY)).toBe(at(90));
    expect(readOnlyDeleteDay(at(0), "first", T0 + 60 * DAY)).toBe(at(90));
  });
});

let events = 0;
async function setup(status = "canceled") {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const set = (s: string, sub = "sub_1") => store.updateOrgBilling(org.id, { id: `evt_${(events += 1)}`, type: "test" }, async () => plan(s, sub));
  await set(status);
  const sent: ReadOnlyMail[] = [];
  const run = (day: number, ok = true) =>
    keepReadOnlyWorkspaces({ store, webAppUrl: "https://app.example.test", now: () => T0 + day * DAY, send: async (mail) => (sent.push(mail), ok) });
  return { store, org, sent, run, set };
}

describe("the daily step for read-only workspaces", () => {
  it("sends each email once, then deletes the workspace so that an Owner can restore it", async () => {
    const t = await setup();
    await t.run(0);
    expect((await t.run(59)).mails).toBe(0);
    expect((await t.run(60)).mails).toBe(1);
    expect((await t.run(61)).mails).toBe(0);
    expect((await t.run(83)).mails).toBe(1);
    expect((await t.run(84)).mails).toBe(0);
    expect(t.sent.map((m) => [m.to, m.which, m.deleteOn, m.link])).toEqual([
      ["owner@example.test", "first", at(90), "https://app.example.test"],
      ["owner@example.test", "last", at(90), "https://app.example.test"],
    ]);
    expect((await t.run(89)).deleted).toBe(0);
    expect((await t.run(90)).deleted).toBe(1);
    expect((await t.store.listClosedOrgs("owner")).map((o) => o.id)).toEqual([t.org.id]);
    // A closed workspace is left alone, and a restored one gets new days.
    expect(await t.run(91)).toEqual({ mails: 0, deleted: 0, left: 0 });
    expect(await t.store.restoreOrg(t.org.id, "owner")).toBe(true);
    await t.run(92);
    expect((await t.run(151)).mails).toBe(0);
    expect((await t.run(152)).mails).toBe(1);
  });

  it("two runs at once send one email", async () => {
    const t = await setup();
    await t.run(0);
    const both = await Promise.all([t.run(60), t.run(60)]);
    expect(both[0].mails + both[1].mails).toBe(1);
    expect(t.sent).toHaveLength(1);
  });

  it("tries an email the mail service refused again the next day, and does not delete without it", async () => {
    const t = await setup();
    await t.run(0);
    // The first email is refused until past day 83: it still goes out first, and the last one after it.
    expect((await t.run(60, false)).mails).toBe(0);
    expect((await t.run(83, false)).mails).toBe(0);
    expect((await t.run(84)).mails).toBe(1);
    expect(t.sent.at(-1)).toMatchObject({ which: "first", deleteOn: at(92) });
    expect(await t.run(95, false)).toEqual({ mails: 0, deleted: 0, left: 0 });
    expect((await t.run(96)).mails).toBe(1);
    expect(t.sent.at(-1)).toMatchObject({ which: "last", deleteOn: at(103) });
    expect((await t.run(102)).deleted).toBe(0);
    expect((await t.run(103)).deleted).toBe(1);
  });

  it("gives the email back when the mail service throws", async () => {
    const t = await setup();
    await t.run(0);
    const boom = keepReadOnlyWorkspaces({ store: t.store, webAppUrl: "x", now: () => T0 + 60 * DAY, send: async () => Promise.reject(new Error("down")) });
    await expect(boom).rejects.toThrow("down");
    expect((await t.run(60)).mails).toBe(1);
  });

  it("a new plan stops the days, and a plan that ends later starts them from the top", async () => {
    const t = await setup();
    await t.run(0);
    await t.set("active", "sub_2");
    expect(await t.run(100)).toEqual({ mails: 0, deleted: 0, left: 0 });
    await t.set("canceled", "sub_2");
    await t.run(101);
    expect(await t.run(160)).toEqual({ mails: 0, deleted: 0, left: 0 });
    expect((await t.run(161)).mails).toBe(1);
  });

  it("a dispute that opened and closed between two runs starts the days from the top", async () => {
    const t = await setup();
    await t.run(0);
    expect(await t.store.setOrgDispute(t.org.id, { id: "evt_d1", type: "test" }, async () => ({ id: "dp_1", open: true }))).toBe("saved");
    expect(await t.store.setOrgDispute(t.org.id, { id: "evt_d2", type: "test" }, async () => ({ id: "dp_1", open: false }))).toBe("saved");
    await t.run(50);
    expect(await t.run(109)).toEqual({ mails: 0, deleted: 0, left: 0 });
    expect((await t.run(110)).mails).toBe(1);
  });

  it("a plan that came on and ended again between two runs starts the days from the top", async () => {
    const t = await setup();
    await t.run(0);
    expect(await t.store.updateOrgBilling(t.org.id, { id: "evt_on", type: "test" }, async () => plan("active"))).toBe("saved");
    expect(await t.store.updateOrgBilling(t.org.id, { id: "evt_off", type: "test" }, async () => plan("canceled"))).toBe("saved");
    await t.run(50);
    expect(await t.run(109)).toEqual({ mails: 0, deleted: 0, left: 0 });
    expect((await t.run(110)).mails).toBe(1);
  });

  it("does nothing for a plan that is on, and for a workspace its Owner deleted", async () => {
    const on = await setup("active");
    expect(await on.run(500)).toEqual({ mails: 0, deleted: 0, left: 0 });
    const t = await setup();
    await t.run(0);
    await t.store.closeOrg(t.org.id, "owner", "fizz");
    expect(await t.run(500)).toEqual({ mails: 0, deleted: 0, left: 0 });
  });

  it("stops at its time budget and says how many are left", async () => {
    const store = new MemoryPapaStore(createTestEnvelopeVault());
    for (const slug of ["a1", "b1", "c1"]) {
      const org = await store.createOrg(`o-${slug}`, `${slug}@example.test`, { name: slug, slug });
      await store.updateOrgBilling(org.id, { id: `evt_${(events += 1)}`, type: "test" }, async () => plan("canceled"));
    }
    const now = T0;
    const first = await keepReadOnlyWorkspaces({ store, webAppUrl: "x", send: async () => true, now: () => now });
    expect(first.left).toBe(0);
    let calls = 0;
    const res = await keepReadOnlyWorkspaces({
      store,
      webAppUrl: "x",
      now: () => T0 + 60 * DAY + (calls++ > 1 ? READ_ONLY_KEEP_BUDGET_MS : 0),
      send: async () => true,
    });
    expect(res.left).toBeGreaterThan(0);
  });

  it("only the schedule's event starts it, never a web request", () => {
    expect(isReadOnlyKeepEvent({ readOnlyKeep: true })).toBe(true);
    expect(isReadOnlyKeepEvent({ readOnlyKeep: true, requestContext: {} })).toBe(false);
    expect(isReadOnlyKeepEvent({ readOnlyKeep: "true" })).toBe(false);
    expect(isReadOnlyKeepEvent(null)).toBe(false);
  });
});

describe("the email to the Owner of a read-only workspace", () => {
  const mail: ReadOnlyMail = { to: "o@example.test", workspaceName: "Fizz <b>\n& co", which: "first", deleteOn: at(90), link: "https://app.example.test" };

  it("names the workspace, the day and the way to keep it, and escapes the name", () => {
    const first = renderReadOnlyMail(mail);
    expect(first.subject).toBe("Your Papa. workspace will be deleted on 1 April 2027");
    expect(first.text).toContain("It is deleted on 1 April 2027.");
    expect(first.text).toContain("start a plan again in Settings");
    expect(first.text).toContain("https://app.example.test");
    expect(first.html).toContain("Fizz &lt;b&gt;");
    expect(first.html).not.toContain("<b>");
    expect(renderReadOnlyMail({ ...mail, which: "last" }).subject).toBe("Your Papa. workspace is deleted on 1 April 2027");
  });
});

describe("migration 0028", () => {
  it("shows the daily step only plans that ended or whose days run, and gives it no write", () => {
    const file = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../db/migrations/0028_read_only_keep.sql"), "utf8");
    expect(file).toContain("current_setting('app.read_only_keep', true) = 'on'");
    expect(file).toContain("status IN ('canceled', 'unpaid', 'paused') OR read_only_since IS NOT NULL");
    expect(file.match(/CREATE POLICY/g)).toHaveLength(1);
    expect(file).toContain("FOR SELECT");
  });
});
