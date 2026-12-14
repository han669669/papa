import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore } from "../store/repository.js";
import { billingFromSubscription, subscriptionIdOf, trialCardHash, verifyStripeSignature, type StripeSubscription } from "./stripe.js";

/*
 * The ways this route can fail, each with a test below:
 * 1. A stranger posts a message: no signature, a wrong one, or a real one replayed later.
 * 2. Stripe sends one message twice.
 * 3. Messages arrive in the wrong order.
 * 4. The workspace is unknown or removed for good.
 * 4b. A late message about an old subscription arrives after the workspace started a new one.
 * 5. A message from the live account reaches a11-dev.
 * 6. Stripe cannot be read: the message must come again, not be lost.
 * 7. The stage has no Stripe secret.
 * 8. One card starts a second free trial: on another workspace, at the same moment, by a message that comes
 *    again, or while Stripe cannot end the trial.
 */

const SECRET = "whsec_test_secret_for_unit_tests";
const URL_ = "https://api.example.test/v1/stripe/webhook";
const NOW = 1_800_000_000;

function sign(body: string, at = NOW, secret = SECRET) {
  return `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${body}`).digest("hex")}`;
}

function subscription(orgId: string, over: Partial<StripeSubscription> = {}): StripeSubscription {
  return {
    id: "sub_1",
    status: "trialing",
    customer: "cus_1",
    livemode: false,
    cancel_at_period_end: false,
    trial_end: NOW + 30 * 86_400,
    metadata: { papa_org_id: orgId },
    items: { data: [{ quantity: 1, current_period_end: NOW + 30 * 86_400, price: { lookup_key: "papa_solo_monthly_usd" } }] },
    ...over,
  };
}

async function setup(options: { noStripe?: boolean; stage?: string } = {}) {
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner-sub", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const stripeSide = new Map<string, StripeSubscription>();
  let reads = 0;
  let down = false;
  let cannotEnd = false;
  const ended: string[] = [];
  const app = createApp({
    stage: options.stage ?? "dev",
    region: "ap-southeast-2",
    store,
    stripe: options.noStripe
      ? undefined
      : {
          now: () => NOW * 1000,
          webhookSecret: async () => SECRET,
          fetchSubscription: async (id) => {
            reads += 1;
            if (down) throw new Error("stripe is down");
            return stripeSide.get(id) ?? null;
          },
          fetchDispute: async () => null,
          endTrial: async (id) => {
            if (cannotEnd) throw new Error("stripe is down");
            ended.push(id);
            const now = stripeSide.get(id);
            if (now) stripeSide.set(id, { ...now, status: "active", trial_end: NOW });
          },
        },
  });
  const post = (event: unknown, signature?: string | null) => {
    const body = JSON.stringify(event);
    const header = signature === undefined ? sign(body) : signature;
    return app.request(URL_, { method: "POST", body, headers: header ? { "stripe-signature": header } : {} });
  };
  return { store, org, stripeSide, post, reads: () => reads, setDown: (v: boolean) => (down = v), ended, setCannotEnd: (v: boolean) => (cannotEnd = v) };
}

const subEvent = (id: string, type = "customer.subscription.updated", subId = "sub_1") => ({
  id,
  type,
  livemode: false,
  data: { object: { object: "subscription", id: subId, status: "something the message says" } },
});

describe("the Stripe signature", () => {
  const body = new TextEncoder().encode('{"id":"evt_1"}');
  const header = sign('{"id":"evt_1"}');
  it("accepts a message Stripe signed", () => {
    expect(verifyStripeSignature(body, header, SECRET, NOW * 1000)).toBe(true);
  });
  it("accepts one good signature among several (Stripe sends two while a secret is replaced)", () => {
    expect(verifyStripeSignature(body, `${header},v1=${"0".repeat(64)}`, SECRET, NOW * 1000)).toBe(true);
  });
  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["no time", header.replace(/t=\d+,/, "")],
    ["a wrong signature", `t=${NOW},v1=${"a".repeat(64)}`],
    ["a signature that is not hex", `t=${NOW},v1=zz`],
    ["another secret", sign('{"id":"evt_1"}', NOW, "whsec_other")],
    ["an old scheme only", header.replace("v1=", "v0=")],
  ])("refuses %s", (_name, value) => {
    expect(verifyStripeSignature(body, value, SECRET, NOW * 1000)).toBe(false);
  });
  it("refuses a changed body", () => {
    expect(verifyStripeSignature(new TextEncoder().encode('{"id":"evt_2"}'), header, SECRET, NOW * 1000)).toBe(false);
  });
  it("refuses a message older than 5 minutes, or from the future", () => {
    expect(verifyStripeSignature(body, header, SECRET, (NOW + 301) * 1000)).toBe(false);
    expect(verifyStripeSignature(body, header, SECRET, (NOW - 301) * 1000)).toBe(false);
    expect(verifyStripeSignature(body, header, SECRET, (NOW + 299) * 1000)).toBe(true);
  });
});

describe("what a message is about", () => {
  it("finds the subscription in a subscription, a Checkout and an invoice message", () => {
    expect(subscriptionIdOf({ id: "e", type: "t", data: { object: { object: "subscription", id: "sub_a" } } })).toBe("sub_a");
    expect(subscriptionIdOf({ id: "e", type: "t", data: { object: { object: "checkout.session", id: "cs_1", subscription: "sub_b" } } })).toBe("sub_b");
    expect(
      subscriptionIdOf({ id: "e", type: "t", data: { object: { object: "invoice", id: "in_1", parent: { subscription_details: { subscription: "sub_c" } } } } }),
    ).toBe("sub_c");
    expect(subscriptionIdOf({ id: "e", type: "t", data: { object: { object: "invoice", id: "in_1", subscription: "sub_d" } } })).toBe("sub_d");
  });
  it("finds none in any other message, or in a value that is not a subscription id", () => {
    expect(subscriptionIdOf({ id: "e", type: "t", data: { object: { object: "customer", id: "cus_1" } } })).toBeNull();
    expect(subscriptionIdOf({ id: "e", type: "t", data: { object: { object: "checkout.session", id: "cs_1", subscription: null } } })).toBeNull();
    expect(subscriptionIdOf({ id: "e", type: "t", data: { object: { object: "subscription", id: "../customers/cus_1" } } })).toBeNull();
    expect(subscriptionIdOf({ id: "e", type: "t" })).toBeNull();
  });
});

describe("what Papa. keeps of a subscription", () => {
  const org = "11111111-1111-4111-8111-111111111111";
  it("reads the plan from the lookup key and the extra brands from their quantity", () => {
    const out = billingFromSubscription(
      subscription(org, {
        status: "active",
        trial_end: null,
        items: {
          data: [
            { quantity: 1, current_period_end: NOW + 100, price: { lookup_key: "papa_team_monthly_usd" } },
            { quantity: 4, current_period_end: NOW + 100, price: { lookup_key: "papa_extra_brand_monthly_usd" } },
          ],
        },
      }),
    );
    expect(out).toEqual({
      orgId: org,
      billing: {
        stripeCustomerId: "cus_1",
        stripeSubscriptionId: "sub_1",
        plan: "team",
        status: "active",
        extraBrands: 4,
        trialEnd: null,
        currentPeriodEnd: new Date((NOW + 100) * 1000).toISOString(),
        cancelAtPeriodEnd: false,
        pending: null,
      },
    });
    // Customer Portal / flexible billing sets `cancel_at` while leaving `cancel_at_period_end` false.
    const cancelingByCancelAt = billingFromSubscription(
      subscription(org, {
        status: "trialing",
        cancel_at_period_end: false,
        cancel_at: NOW + 86_400 * 30,
      }),
    );
    expect(cancelingByCancelAt?.billing.cancelAtPeriodEnd).toBe(true);
  });
  it.each([
    ["no workspace id", { metadata: {} }],
    ["a workspace id that is not a UUID", { metadata: { papa_org_id: "fizz" } }],
    ["no plan Papa. knows", { items: { data: [{ quantity: 1, current_period_end: NOW, price: { lookup_key: "something_else" } }] } }],
    ["two plans", { items: { data: ["papa_solo_monthly_usd", "papa_team_monthly_usd"].map((k) => ({ quantity: 1, current_period_end: NOW, price: { lookup_key: k } })) } }],
  ])("keeps nothing of a subscription with %s", (_name, over) => {
    expect(billingFromSubscription(subscription(org, over as Partial<StripeSubscription>))).toBeNull();
  });
});

describe("POST /v1/stripe/webhook", () => {
  it("1. refuses a message with no signature, a wrong one or an old one, and reads nothing", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id));
    const event = subEvent("evt_1");
    const body = JSON.stringify(event);
    for (const header of [null, `t=${NOW},v1=${"a".repeat(64)}`, sign(body, NOW - 301), sign(body, NOW, "whsec_other")]) {
      const res = await t.post(event, header);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_signature" });
    }
    expect(t.reads()).toBe(0);
    expect(await t.store.getOrgBilling(t.org.id)).toBeNull();
  });

  it("refuses a signed body that is not a Stripe message", async () => {
    const t = await setup();
    expect((await t.post({ hello: "there" })).status).toBe(400);
    expect((await t.post({ id: "not-an-event", type: "x" })).status).toBe(400);
  });

  it("keeps what Stripe says now, not what the message says", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id));
    const res = await t.post(subEvent("evt_1", "customer.subscription.created"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(await t.store.getOrgBilling(t.org.id)).toMatchObject({ plan: "solo", status: "trialing", extraBrands: 0, stripeSubscriptionId: "sub_1" });
  });

  it("2. handles one message once", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id));
    expect((await t.post(subEvent("evt_1"))).status).toBe(200);
    t.stripeSide.set("sub_1", subscription(t.org.id, { status: "active" }));
    expect((await t.post(subEvent("evt_1"))).status).toBe(200);
    // One message reads Stripe twice: once to find the workspace, once inside its lock.
    expect(t.reads()).toBe(2);
    expect(await t.store.getOrgBilling(t.org.id)).toMatchObject({ status: "trialing" });
  });

  it("3. messages in the wrong order end in the state Stripe has", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id, { status: "canceled" }));
    // "deleted" arrives first, the older "created" after it. Both read Stripe, which says canceled.
    await t.post(subEvent("evt_2", "customer.subscription.deleted"));
    await t.post(subEvent("evt_1", "customer.subscription.created"));
    expect(await t.store.getOrgBilling(t.org.id)).toMatchObject({ status: "canceled" });
  });

  it("4. answers 200 and keeps nothing for a workspace that does not exist", async () => {
    const t = await setup();
    const gone = "99999999-9999-4999-8999-999999999999";
    t.stripeSide.set("sub_1", subscription(gone));
    expect((await t.post(subEvent("evt_1"))).status).toBe(200);
    expect(await t.store.getOrgBilling(gone)).toBeNull();
    // And for a subscription Stripe no longer has, or one that is not Papa.'s.
    expect((await t.post(subEvent("evt_2", "customer.subscription.updated", "sub_unknown"))).status).toBe(200);
    t.stripeSide.set("sub_3", subscription(t.org.id, { metadata: {} }));
    expect((await t.post(subEvent("evt_3", "customer.subscription.updated", "sub_3"))).status).toBe(200);
    expect(await t.store.getOrgBilling(t.org.id)).toBeNull();
  });

  it("4. keeps nothing for a workspace that was removed for good, and still updates a closed one", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id));
    expect((await t.store.closeOrg(t.org.id, "owner-sub", "fizz")).ok).toBe(true);
    // A cancel after a close must be kept: the workspace can be opened again inside 30 days.
    expect((await t.post(subEvent("evt_1"))).status).toBe(200);
    expect(await t.store.getOrgBilling(t.org.id)).toMatchObject({ status: "trialing" });
    expect((await t.store.beginOrgRemoval(t.org.id, "owner-sub", "fizz")).ok).toBe(true);
    expect(await t.store.removeExpiredOrg(t.org.id)).toBe(true);
    expect(await t.store.getOrgBilling(t.org.id)).toBeNull();
    expect((await t.post(subEvent("evt_2"))).status).toBe(200);
    expect(await t.store.getOrgBilling(t.org.id)).toBeNull();
  });

  it("4b. a late message about an ended subscription does not replace the workspace's new one", async () => {
    const t = await setup();
    t.stripeSide.set("sub_old", subscription(t.org.id, { id: "sub_old", status: "canceled" }));
    t.stripeSide.set("sub_new", subscription(t.org.id, { id: "sub_new", status: "active" }));
    await t.post(subEvent("evt_1", "customer.subscription.created", "sub_new"));
    await t.post(subEvent("evt_2", "customer.subscription.deleted", "sub_old"));
    expect(await t.store.getOrgBilling(t.org.id)).toMatchObject({ stripeSubscriptionId: "sub_new", status: "active" });
    // The other way round: the old one ended first, then the new one starts and replaces it.
    const u = await setup();
    u.stripeSide.set("sub_old", subscription(u.org.id, { id: "sub_old", status: "canceled" }));
    u.stripeSide.set("sub_new", subscription(u.org.id, { id: "sub_new", status: "active" }));
    await u.post(subEvent("evt_2", "customer.subscription.deleted", "sub_old"));
    expect(await u.store.getOrgBilling(u.org.id)).toMatchObject({ stripeSubscriptionId: "sub_old", status: "canceled" });
    await u.post(subEvent("evt_1", "customer.subscription.created", "sub_new"));
    expect(await u.store.getOrgBilling(u.org.id)).toMatchObject({ stripeSubscriptionId: "sub_new", status: "active" });
    // And the end of the current subscription itself is kept.
    u.stripeSide.set("sub_new", subscription(u.org.id, { id: "sub_new", status: "canceled" }));
    await u.post(subEvent("evt_3", "customer.subscription.deleted", "sub_new"));
    expect(await u.store.getOrgBilling(u.org.id)).toMatchObject({ stripeSubscriptionId: "sub_new", status: "canceled" });
  });

  it("the state kept is the one Stripe has inside the lock, not the one of the first read", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id));
    const original = t.store.updateOrgBilling.bind(t.store);
    t.store.updateOrgBilling = async (orgId, event, next) => {
      // Stripe changes between the first read and the lock.
      t.stripeSide.set("sub_1", subscription(t.org.id, { status: "active" }));
      return original(orgId, event, next);
    };
    await t.post(subEvent("evt_1"));
    expect(await t.store.getOrgBilling(t.org.id)).toMatchObject({ status: "active" });
  });

  it("2b. two copies of one message at the same moment write once", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id));
    const original = t.store.updateOrgBilling.bind(t.store);
    const outcomes: string[] = [];
    t.store.updateOrgBilling = async (...args) => {
      const out = await original(...args);
      outcomes.push(out);
      return out;
    };
    // Both pass the first check before either is marked.
    const [a, b] = await Promise.all([t.post(subEvent("evt_1")), t.post(subEvent("evt_1"))]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(outcomes.filter((o) => o === "saved")).toHaveLength(1);
  });

  it("5. a11-dev ignores a message or a subscription from the live account", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id));
    expect((await t.post({ ...subEvent("evt_1"), livemode: true })).status).toBe(200);
    expect(t.reads()).toBe(0);
    t.stripeSide.set("sub_1", subscription(t.org.id, { livemode: true }));
    expect((await t.post(subEvent("evt_2"))).status).toBe(200);
    expect(await t.store.getOrgBilling(t.org.id)).toBeNull();
  });

  it("5b. production ignores a message from the sandbox", async () => {
    const t = await setup({ stage: "prod" });
    t.stripeSide.set("sub_1", subscription(t.org.id));
    expect((await t.post(subEvent("evt_1"))).status).toBe(200);
    expect(t.reads()).toBe(0);
  });

  it("6. answers 500 when Stripe cannot be read, and handles the same message when it comes again", async () => {
    const t = await setup();
    t.stripeSide.set("sub_1", subscription(t.org.id));
    t.setDown(true);
    expect((await t.post(subEvent("evt_1"))).status).toBe(500);
    expect(await t.store.getOrgBilling(t.org.id)).toBeNull();
    t.setDown(false);
    expect((await t.post(subEvent("evt_1"))).status).toBe(200);
    expect(await t.store.getOrgBilling(t.org.id)).toMatchObject({ plan: "solo" });
  });

  it("a message about something else is answered and kept once, and reads nothing", async () => {
    const t = await setup();
    const event = { id: "evt_9", type: "customer.created", livemode: false, data: { object: { object: "customer", id: "cus_1" } } };
    expect((await t.post(event)).status).toBe(200);
    expect(t.reads()).toBe(0);
    expect(await t.store.hasStripeEvent("evt_9")).toBe(true);
  });

  it("7. answers 503 on a stage with no Stripe secret", async () => {
    const t = await setup({ noStripe: true });
    expect((await t.post(subEvent("evt_1"))).status).toBe(503);
  });

  // The row rule itself (forced row level security) is checked against the real database by the live test.
  it("the row is kept under its own workspace only", async () => {
    const t = await setup();
    const other = await t.store.createOrg("other-sub", "other@example.test", { name: "Pop", slug: "pop" });
    t.stripeSide.set("sub_1", subscription(t.org.id));
    await t.post(subEvent("evt_1"));
    expect(await t.store.getOrgBilling(other.id)).toBeNull();
  });
});

describe("one free trial per card", () => {
  const card = (fingerprint: string) => ({ default_payment_method: { card: { fingerprint } } });
  async function two() {
    const ctx = await setup();
    const other = await ctx.store.createOrg("other-sub", "other@example.test", { name: "Pop", slug: "pop" });
    return { ...ctx, other };
  }

  it("keeps a hash of the fingerprint, never the fingerprint, and none when Stripe shows no card", () => {
    const hash = trialCardHash(subscription("o", card("fp_abc")));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain("fp_abc");
    expect(trialCardHash(subscription("o", card("fp_abc")))).toBe(hash);
    expect(trialCardHash(subscription("o", card("fp_other")))).not.toBe(hash);
    expect(trialCardHash(subscription("o"))).toBeNull();
    expect(trialCardHash(subscription("o", { default_payment_method: "pm_1" }))).toBeNull();
    expect(trialCardHash(subscription("o", { default_payment_method: { card: null } }))).toBeNull();
  });

  it("lets the first trial of a card run", async () => {
    const { org, stripeSide, post, store, ended } = await setup();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    expect((await post(subEvent("evt_1", "customer.subscription.created"))).status).toBe(200);
    expect(ended).toEqual([]);
    expect((await store.getOrgBilling(org.id))?.status).toBe("trialing");
  });

  it("does not end a trial because a second message about the same subscription comes", async () => {
    const { org, stripeSide, post, store, ended } = await setup();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    expect((await post(subEvent("evt_1", "customer.subscription.created"))).status).toBe(200);
    expect((await post(subEvent("evt_2"))).status).toBe(200);
    const checkout = { id: "evt_3", type: "checkout.session.completed", livemode: false, data: { object: { object: "checkout.session", id: "cs_1", subscription: "sub_1" } } };
    expect((await post(checkout)).status).toBe(200);
    expect(ended).toEqual([]);
    expect((await store.getOrgBilling(org.id))?.status).toBe("trialing");
  });

  it("ends the trial of a card that had one on another workspace, and keeps what Stripe says after", async () => {
    const { org, other, stripeSide, post, store, ended } = await two();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", ...card("fp_a") }));
    await post(subEvent("evt_1", "customer.subscription.created"));
    await post(subEvent("evt_2", "customer.subscription.created", "sub_2"));
    expect(ended).toEqual(["sub_2"]);
    expect((await store.getOrgBilling(other.id))?.status).toBe("active");
    expect((await store.getOrgBilling(org.id))?.status).toBe("trialing");
  });

  it("another card on another workspace gets its trial", async () => {
    const { org, other, stripeSide, post, store, ended } = await two();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", ...card("fp_b") }));
    expect((await post(subEvent("evt_1", "customer.subscription.created"))).status).toBe(200);
    expect((await post(subEvent("evt_2", "customer.subscription.created", "sub_2"))).status).toBe(200);
    expect(ended).toEqual([]);
    expect((await store.getOrgBilling(org.id))?.status).toBe("trialing");
    expect((await store.getOrgBilling(other.id))?.status).toBe("trialing");
  });

  it("of two trials with one card at the same moment, exactly one runs", async () => {
    // The handler's part. The database's part, one first trial per card under any timing, is a unique index
    // (migration 0022) that the live test proves on the real database.
    const { org, other, stripeSide, post, store, ended } = await two();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", ...card("fp_a") }));
    const answers = await Promise.all([post(subEvent("evt_1", "customer.subscription.created")), post(subEvent("evt_2", "customer.subscription.created", "sub_2"))]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(ended).toHaveLength(1);
    expect([(await store.getOrgBilling(org.id))?.status, (await store.getOrgBilling(other.id))?.status].sort()).toEqual(["active", "trialing"]);
  });

  it("a trial that was cancelled before its first message came still uses up the card", async () => {
    const { org, other, stripeSide, post, store, ended } = await two();
    stripeSide.set("sub_1", subscription(org.id, { status: "canceled", ...card("fp_a") }));
    expect((await post(subEvent("evt_1", "customer.subscription.deleted"))).status).toBe(200);
    expect(ended).toEqual([]);
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", ...card("fp_a") }));
    expect((await post(subEvent("evt_2", "customer.subscription.created", "sub_2"))).status).toBe(200);
    expect(ended).toEqual(["sub_2"]);
    expect((await store.getOrgBilling(other.id))?.status).toBe("active");
  });

  it("a repeat card whose trial is over is not ended again", async () => {
    const { org, other, stripeSide, post, ended } = await two();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", ...card("fp_a") }));
    await post(subEvent("evt_1", "customer.subscription.created"));
    await post(subEvent("evt_2", "customer.subscription.created", "sub_2"));
    expect((await post(subEvent("evt_3", "customer.subscription.updated", "sub_2"))).status).toBe(200);
    expect((await post({ id: "evt_4", type: "invoice.paid", livemode: false, data: { object: { object: "invoice", id: "in_1", subscription: "sub_2" } } })).status).toBe(200);
    expect(ended).toEqual(["sub_2"]);
  });

  it("the card is still used after its first trial was cancelled or its workspace was removed for good", async () => {
    const { org, other, stripeSide, post, store, ended } = await two();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    await post(subEvent("evt_1", "customer.subscription.created"));
    stripeSide.set("sub_1", subscription(org.id, { status: "canceled", ...card("fp_a") }));
    await post(subEvent("evt_2", "customer.subscription.deleted"));
    expect((await store.closeOrg(org.id, "owner-sub", "fizz")).ok).toBe(true);
    expect((await store.beginOrgRemoval(org.id, "owner-sub", "fizz")).ok).toBe(true);
    expect(await store.removeExpiredOrg(org.id)).toBe(true);
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", ...card("fp_a") }));
    await post(subEvent("evt_3", "customer.subscription.created", "sub_2"));
    expect(ended).toEqual(["sub_2"]);
  });

  it("when Stripe cannot end the trial the message comes again, and the trial ends then", async () => {
    const { org, other, stripeSide, post, store, ended, setCannotEnd } = await two();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", ...card("fp_a") }));
    await post(subEvent("evt_1", "customer.subscription.created"));
    setCannotEnd(true);
    expect((await post(subEvent("evt_2", "customer.subscription.created", "sub_2"))).status).toBe(500);
    expect(await store.getOrgBilling(other.id)).toBeNull();
    setCannotEnd(false);
    expect((await post(subEvent("evt_2", "customer.subscription.created", "sub_2"))).status).toBe(200);
    expect(ended).toEqual(["sub_2"]);
    expect((await store.getOrgBilling(other.id))?.status).toBe("active");
    // The first workspace keeps its trial: a later message about it is not a repeat of its own card.
    await post(subEvent("evt_4"));
    expect(ended).toEqual(["sub_2"]);
  });

  it("a plan with no trial is never touched, whatever its card", async () => {
    const { org, other, stripeSide, post, store, ended } = await two();
    stripeSide.set("sub_1", subscription(org.id, card("fp_a")));
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2", status: "active", trial_end: null, ...card("fp_a") }));
    expect((await post(subEvent("evt_1", "customer.subscription.created"))).status).toBe(200);
    expect((await post(subEvent("evt_2", "customer.subscription.created", "sub_2"))).status).toBe(200);
    expect(ended).toEqual([]);
    expect((await store.getOrgBilling(other.id))?.status).toBe("active");
    expect((await store.getOrgBilling(org.id))?.status).toBe("trialing");
  });

  it("a trial whose card Stripe does not show runs, and is not kept as a card", async () => {
    const { org, other, stripeSide, post, store, ended } = await two();
    stripeSide.set("sub_1", subscription(org.id));
    stripeSide.set("sub_2", subscription(other.id, { id: "sub_2", customer: "cus_2" }));
    expect((await post(subEvent("evt_1", "customer.subscription.created"))).status).toBe(200);
    expect((await post(subEvent("evt_2", "customer.subscription.created", "sub_2"))).status).toBe(200);
    expect(ended).toEqual([]);
    expect((await store.getOrgBilling(org.id))?.status).toBe("trialing");
    expect((await store.getOrgBilling(other.id))?.status).toBe("trialing");
  });
});
