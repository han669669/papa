import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import { startCheckout, StripeCustomerGoneError, type StripeBilling } from "./checkout.js";

/*
 * The ways Checkout can go wrong, each with a test below:
 * 1. A person who is not the Owner, or an Owner on a device that is not proved, starts a purchase.
 * 2. A workspace buys twice: it has a plan, or two presses come at one moment.
 * 3. A second free trial for one workspace.
 * 4. The workspace named to Stripe comes from the browser.
 * 5. The Stripe customer of the workspace was deleted at Stripe.
 * 6. A Checkout was paid and Stripe's message has not come yet: a new Checkout would buy twice.
 * 7. A Stripe id or address leaks to a Member, or to another workspace.
 * 8. The switch is off.
 * 9. Stripe fails between the customer and the Checkout.
 * 10. Stripe made the Checkout and its answer is lost before Papa. keeps it.
 */

const NOW = 1_800_000_000_000;

function fakeStripe() {
  const calls: Array<{ what: string; args: unknown }> = [];
  const sessions = new Map<string, "open" | "complete" | "expired">();
  const gone = new Set<string>();
  const byKey = new Map<string, unknown>();
  const keys: string[] = [];
  const state = { down: false, noCustomers: false };
  let n = 0;
  const stripe: StripeBilling = {
    // As Stripe does: one object for one key.
    async createCustomer({ idempotencyKey, ...input }) {
      calls.push({ what: "customer", args: input });
      keys.push(idempotencyKey);
      if (state.noCustomers) throw new Error("Stripe is down");
      const kept = byKey.get(idempotencyKey) as string | undefined;
      if (kept) return kept;
      const id = `cus_${++n}`;
      byKey.set(idempotencyKey, id);
      return id;
    },
    async createCheckoutSession({ idempotencyKey, ...input }) {
      calls.push({ what: "session", args: input });
      keys.push(idempotencyKey);
      if (gone.has(input.customerId)) throw new StripeCustomerGoneError();
      if (state.down) throw new Error("Stripe is down");
      const kept = byKey.get(idempotencyKey) as { id: string; url: string; expiresAt: number } | undefined;
      if (kept) return kept;
      const id = `cs_${++n}`;
      sessions.set(id, "open");
      const made = { id, url: `https://checkout.stripe.test/${id}`, expiresAt: input.expiresAt };
      byKey.set(idempotencyKey, made);
      return made;
    },
    async closeCheckoutSession(id) {
      calls.push({ what: "close", args: id });
      if (state.down) throw new Error("Stripe is down");
      const status = sessions.get(id) ?? "expired";
      if (status === "open") sessions.set(id, "expired");
      return status === "complete" ? "complete" : "expired";
    },
    async createPortalSession(input) {
      calls.push({ what: "portal", args: input });
      if (gone.has(input.customerId)) throw new StripeCustomerGoneError();
      return "https://billing.stripe.test/p/session";
    },
  };
  return { stripe, calls, sessions, gone, keys, state };
}

async function setup(options: { off?: boolean; mfa?: boolean; saveFails?: boolean } = {}) {
  const mails: Array<{ kind: string; code?: string }> = [];
  const store = new MemoryPapaStore(createTestEnvelopeVault());
  const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
  const other = await store.createOrg("stranger", "stranger@example.test", { name: "Pop", slug: "pop" });
  const fake = fakeStripe();
  const app = createApp({
    stage: "dev",
    region: "ap-southeast-2",
    store,
    webAppUrl: "https://app.example.test",
    verifyToken: async (t) => ({ sub: t, scope: "papa/org", clientId: "web" }),
    webClientId: "web",
    hasMfa: options.mfa ? async () => false : undefined,
    mfaRecovery: {
      findUserSub: async () => null,
      switchOff: async () => undefined,
      findEmail: async () => "owner@example.test",
      signOutEverywhere: async () => undefined,
      lockOutStrangers: async () => true,
    },
    sendMfaMail: async (mail) => {
      mails.push(mail as { kind: string; code?: string });
      return true;
    },
    billing: options.off ? undefined : { stripe: fake.stripe, now: () => NOW },
  });
  const device: { token?: string } = {};
  const call = (method: string, path: string, who: string | null, body?: unknown) =>
    app.request(`https://api.example.test/v1/${path.startsWith("security/") ? "" : "orgs/"}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who}` } : {}), ...(device.token ? { "x-papa-device": device.token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const buy = (plan: unknown = "solo", who: string | null = "owner", orgId = org.id) => call("POST", `${orgId}/billing/checkout`, who, { plan });
    /** The Owner asks for the email code, types it, and the device is proved. */
  const proveDevice = async () => {
    await call("POST", "security/email-code", "owner");
    const res = await call("POST", "security/email-code/verify", "owner", { code: mails.at(-1)!.code });
    device.token = ((await res.json()) as { deviceToken: string }).deviceToken;
  };
  return { store, org, other, app, call, buy, proveDevice, ...fake };
}

const plan = (over: Partial<OrgBillingInput> = {}): OrgBillingInput => ({
  stripeCustomerId: "cus_live",
  stripeSubscriptionId: "sub_1",
  plan: "solo",
  status: "active",
  extraBrands: 0,
  trialEnd: null,
  currentPeriodEnd: new Date(NOW + 86_400_000).toISOString(),
  cancelAtPeriodEnd: false,
  ...over,
});
const save = (t: Awaited<ReturnType<typeof setup>>, billing: OrgBillingInput, eventId = "evt_1") =>
  t.store.updateOrgBilling(t.org.id, { id: eventId, type: "test" }, async () => billing);
const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;

describe("POST /v1/orgs/:orgId/billing/checkout", () => {
  it("sends the Owner to Stripe's Checkout: Solo with 30 days free, and the workspace named by the server", async () => {
    const t = await setup();
    const res = await t.buy("solo");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.test/cs_2" });
    expect(t.calls).toEqual([
      { what: "customer", args: { orgId: t.org.id, name: "Fizz" } },
      {
        what: "session",
        args: {
          orgId: t.org.id,
          customerId: "cus_1",
          plan: "solo",
          trialDays: 30,
          successUrl: `https://app.example.test/billing/return?workspace=${t.org.id}`,
          cancelUrl: "https://app.example.test/",
          expiresAt: Math.floor(NOW / 1000) + 600 + 1800 + 60,
        },
      },
    ]);
  });

  it("Team and Agency have no free days", async () => {
    for (const name of ["team", "agency"]) {
      const t = await setup();
      expect((await t.buy(name)).status).toBe(200);
      expect(t.calls.at(-1)).toMatchObject({ what: "session", args: { plan: name, trialDays: 0 } });
    }
  });

  it("1. only the Owner can, signed in, on a proved device", async () => {
    const t = await setup({ mfa: true });
    expect((await t.buy("solo", null)).status).toBe(401);
    expect((await t.buy("solo", "stranger")).status).toBe(403);
    const invite = await t.store.createInvite(t.org.id, "owner", { email: "member@example.test", role: "admin" });
    if (typeof invite === "string") throw new Error("no invite");
    await t.store.acceptInvite(invite.rawToken, "admin", "member@example.test");
    expect((await t.buy("solo", "admin")).status).toBe(403);
    const refused = await t.buy("solo", "owner");
    expect(refused.status).toBe(403);
    expect(await errorOf(refused)).toBe("email_code_required");
    expect(t.calls).toEqual([]);
    // With the email code typed, the same Owner gets through.
    await t.proveDevice();
    expect((await t.buy("solo", "owner")).status).toBe(200);
  });

  it("refuses a plan Papa. does not sell", async () => {
    const t = await setup();
    for (const bad of ["extra_brand", "house", "", null, 3, "constructor"]) expect((await t.buy(bad)).status).toBe(400);
    expect(t.calls).toEqual([]);
  });

  it("2. refuses a workspace that has a plan, in any state that is not over", async () => {
    for (const status of ["trialing", "active", "past_due", "unpaid", "incomplete", "paused"]) {
      const t = await setup();
      await save(t, plan({ status }));
      const res = await t.buy("team");
      expect(res.status, status).toBe(409);
      expect(await errorOf(res)).toBe("plan_exists");
      expect(t.calls).toEqual([]);
    }
  });

  it("2. two presses at one moment leave one open Checkout and one customer", async () => {
    const t = await setup();
    const [a, b] = await Promise.all([t.buy("solo"), t.buy("solo")]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(t.calls.filter((c) => c.what === "customer")).toHaveLength(1);
    expect([...t.sessions.values()].filter((s) => s === "open")).toHaveLength(1);
  });

  it("2. a new press closes the Checkout that was open, so a change of mind cannot buy two plans", async () => {
    const t = await setup();
    await t.buy("solo");
    const res = await t.buy("team");
    expect(res.status).toBe(200);
    expect(t.sessions.get("cs_2")).toBe("expired");
    expect([...t.sessions.values()].filter((s) => s === "open")).toHaveLength(1);
  });

  it("3. a workspace that had a plan before gets no free days again", async () => {
    for (const status of ["canceled", "incomplete_expired"]) {
      const t = await setup();
      await save(t, plan({ status }));
      expect((await t.buy("solo")).status, status).toBe(200);
      expect(t.calls.at(-1)).toMatchObject({ what: "session", args: { plan: "solo", trialDays: 0 } });
    }
  });

  it("4. the workspace comes from the address the Owner is checked for, never from the body", async () => {
    const t = await setup();
    const res = await t.call("POST", `${t.org.id}/billing/checkout`, "owner", { plan: "solo", orgId: t.other.id, customerId: "cus_evil", successUrl: "https://evil.test" });
    expect(res.status).toBe(200);
    expect(t.calls.at(-1)).toMatchObject({ args: { orgId: t.org.id, customerId: "cus_1", successUrl: `https://app.example.test/billing/return?workspace=${t.org.id}` } });
    expect((await t.buy("solo", "owner", t.other.id)).status).toBe(403);
  });

  it("5. makes a new customer when Stripe has deleted the old one", async () => {
    const t = await setup();
    await t.buy("solo");
    t.gone.add("cus_1");
    const res = await t.buy("solo");
    expect(res.status).toBe(200);
    expect(t.calls.at(-1)).toMatchObject({ what: "session", args: { customerId: "cus_3" } });
  });

  it("6. refuses while a paid Checkout waits for Stripe's message", async () => {
    const t = await setup();
    await t.buy("solo");
    t.sessions.set("cs_2", "complete");
    const res = await t.buy("solo");
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("checkout_in_progress");
    expect(t.calls.filter((c) => c.what === "session")).toHaveLength(1);
  });

  it("6. a workspace whose plan ended can buy again: Stripe's message cleared the paid Checkout", async () => {
    const t = await setup();
    await t.buy("solo");
    t.sessions.set("cs_2", "complete");
    await save(t, plan({ status: "trialing" }), "evt_made");
    expect(await errorOf(await t.buy("solo"))).toBe("plan_exists");
    await save(t, plan({ status: "canceled" }), "evt_ended");
    const res = await t.buy("team");
    expect(res.status).toBe(200);
    expect(t.calls.filter((c) => c.what === "close")).toEqual([]);
  });

  it("9. Stripe fails after the customer is made: the next try uses the same customer", async () => {
    const t = await setup();
    t.state.down = true;
    const failed = await t.buy("solo");
    expect(failed.status).toBe(502);
    expect(await errorOf(failed)).toBe("try_again");
    t.state.down = false;
    expect((await t.buy("solo")).status).toBe(200);
    expect(t.calls.filter((c) => c.what === "customer")).toHaveLength(1);
    expect(t.calls.at(-1)).toMatchObject({ what: "session", args: { customerId: "cus_1" } });
  });

  it("9. Stripe fails while the old Checkout is ended: it is kept, and no second one is made", async () => {
    const t = await setup();
    await t.buy("solo");
    t.state.down = true;
    const failed = await t.buy("team");
    expect(failed.status).toBe(502);
    expect(await errorOf(failed)).toBe("try_again");
    expect(t.calls.filter((c) => c.what === "session")).toHaveLength(1);
    t.state.down = false;
    expect((await t.buy("team")).status).toBe(200);
    expect(t.sessions.get("cs_2")).toBe("expired");
  });

  it("9. Stripe fails on the customer itself: the Owner is asked to try again, and a second try makes one customer", async () => {
    const t = await setup();
    t.state.noCustomers = true;
    const failed = await t.buy("solo");
    expect(failed.status).toBe(502);
    expect(await errorOf(failed)).toBe("try_again");
    t.state.noCustomers = false;
    expect((await t.buy("solo")).status).toBe(200);
    expect(t.keys[0]).toBe(t.keys[1]);
  });

  it("the Checkout never lives less than Stripe's 30 minutes, at any second of a window", async () => {
    for (const second of [0, 1, 299, 599]) {
      const fake = fakeStripe();
      const store = new MemoryPapaStore(createTestEnvelopeVault());
      const org = await store.createOrg("owner", "owner@example.test", { name: "Fizz", slug: "fizz" });
      const now = NOW + second * 1000;
      await startCheckout({ store, billing: { stripe: fake.stripe, now: () => now }, webAppUrl: "https://app.example.test" }, { orgId: org.id, orgName: "Fizz", plan: "team" });
      const life = (fake.calls.at(-1)!.args as { expiresAt: number }).expiresAt - now / 1000;
      expect(life, String(second)).toBeGreaterThanOrEqual(1860);
      expect(life).toBeLessThanOrEqual(2460);
    }
  });

  it("10. the answer is lost before Papa. keeps it: the same try again gets the same customer and Checkout", async () => {
    const t = await setup();
    const real = t.store.withOrgBillingLock.bind(t.store);
    let lose = true;
    // The save fails after Stripe answered, as when the database drops the transaction.
    t.store.withOrgBillingLock = (async (orgId: string, fn: Parameters<typeof real>[1]) =>
      real(orgId, async (state) => {
        const out = await fn(state);
        if (lose) throw new Error("the save failed");
        return out;
      })) as typeof t.store.withOrgBillingLock;
    expect((await t.buy("solo")).status).toBe(500);
    lose = false;
    const res = await t.buy("solo");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.test/cs_2" });
    expect(t.sessions.size).toBe(1);
    expect(t.keys[0]).toBe(t.keys[2]);
    expect(t.keys[1]).toBe(t.keys[3]);
    // A new press after that is a new try: the kept Checkout is ended and a new one is made.
    expect(await (await t.buy("solo")).json()).toEqual({ url: "https://checkout.stripe.test/cs_3" });
    expect(t.sessions.get("cs_2")).toBe("expired");
  });

  it("a closed workspace cannot buy", async () => {
    const t = await setup();
    await t.store.closeOrg(t.org.id, "owner", "fizz");
    expect((await t.buy("solo")).status).toBe(403);
    expect(t.calls).toEqual([]);
  });

  it("8. answers 503 while the switch is off", async () => {
    const t = await setup({ off: true });
    expect((await t.buy("solo")).status).toBe(503);
    expect((await t.call("POST", `${t.org.id}/billing/portal`, "owner")).status).toBe(503);
  });
});

describe("POST /v1/orgs/:orgId/billing/portal", () => {
  it("opens Stripe's page for the workspace's customer, for the Owner only", async () => {
    const t = await setup();
    await save(t, plan());
    const res = await t.call("POST", `${t.org.id}/billing/portal`, "owner", { customerId: "cus_evil", returnUrl: "https://other.example.test" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://billing.stripe.test/p/session" });
    expect(t.calls).toEqual([{ what: "portal", args: { customerId: "cus_live", returnUrl: "https://app.example.test/" } }]);
    expect((await t.call("POST", `${t.org.id}/billing/portal`, "stranger")).status).toBe(403);
    expect((await t.call("POST", `${t.org.id}/billing/portal`, null)).status).toBe(401);
  });

  it("asks for the email code on a device that is not proved", async () => {
    const t = await setup({ mfa: true });
    await save(t, plan());
    expect(await errorOf(await t.call("POST", `${t.org.id}/billing/portal`, "owner"))).toBe("email_code_required");
    await t.proveDevice();
    expect((await t.call("POST", `${t.org.id}/billing/portal`, "owner")).status).toBe(200);
  });

  it("answers 409 for a workspace that never had a plan, or whose customer Stripe deleted", async () => {
    const t = await setup();
    expect(await errorOf(await t.call("POST", `${t.org.id}/billing/portal`, "owner"))).toBe("no_plan");
    await save(t, plan());
    t.gone.add("cus_live");
    expect(await errorOf(await t.call("POST", `${t.org.id}/billing/portal`, "owner"))).toBe("no_plan");
  });
});

describe("the free plan from Papa.", () => {
  it("shows to the people of its workspace only, and never to another workspace", async () => {
    const t = await setup();
    t.store.setHousePlanByHand(t.org.id, { plan: "agency", brandLimit: 40 });
    expect(await (await t.call("GET", `${t.org.id}/billing`, "owner")).json()).toEqual({ billing: null, house: { plan: "agency", brandLimit: 40 }, locked: false, readOnly: false, disputed: false, trial: false, brands: { used: 0, limit: 40, paused: 0 }, briefs: { making: 0, limit: 25 } });
    expect((await t.call("GET", `${t.org.id}/billing`, "stranger")).status).toBe(403);
    expect(await (await t.call("GET", `${t.other.id}/billing`, "stranger")).json()).toEqual({ billing: null, house: null, locked: false, readOnly: false, disputed: false, trial: true, brands: { used: 0, limit: null, paused: 0 }, briefs: { making: 0, limit: 25 } });
  });

  it("cannot be asked for: no request of an Owner gives one, whatever its body or method", async () => {
    const t = await setup();
    const ask = { house: { plan: "agency", brandLimit: 9999 }, housePlan: "agency", plan: "house" };
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of ["billing", "billing/house", "house-plan", "billing/change", "billing/checkout"]) {
        await t.call(method, `${t.org.id}/${path}`, "owner", ask);
      }
    }
    expect(await t.store.getHousePlan(t.org.id)).toBeNull();
    expect(t.calls.filter((c) => c.what === "session")).toEqual([]);
  });

  it("stops Checkout, so a workspace on it is never charged", async () => {
    const t = await setup();
    t.store.setHousePlanByHand(t.org.id, { plan: "team", brandLimit: null });
    const res = await t.buy("solo");
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("plan_exists");
    expect(t.calls).toEqual([]);
  });

  it("is read under the lock of the purchase, and goes when its workspace is removed for good", async () => {
    const t = await setup();
    const real = t.store.withOrgBillingLock.bind(t.store);
    // The owner's script gives the plan after the route looked and before the purchase holds the lock.
    t.store.withOrgBillingLock = ((orgId: string, fn: never) => {
      t.store.setHousePlanByHand(orgId, { plan: "team", brandLimit: null });
      return real(orgId, fn);
    }) as never;
    expect(await errorOf(await t.buy("solo"))).toBe("plan_exists");
    expect(t.calls).toEqual([]);
    await t.store.closeOrg(t.org.id, "owner", "fizz");
    expect((await t.store.beginOrgRemoval(t.org.id, "owner", "fizz")).ok).toBe(true);
    expect(await t.store.removeExpiredOrg(t.org.id)).toBe(true);
    expect(await t.store.getHousePlan(t.org.id)).toBeNull();
  });

  it("a workspace that had one gets no free trial after it is taken away", async () => {
    const t = await setup();
    t.store.setHousePlanByHand(t.org.id, { plan: "team", brandLimit: null });
    t.store.setHousePlanByHand(t.org.id, null);
    expect((await t.buy("solo")).status).toBe(200);
    expect(t.calls.at(-1)).toMatchObject({ what: "session", args: { plan: "solo", trialDays: 0 } });
  });

  it("the Store has no way to write one", () => {
    const store: Record<string, unknown> = new MemoryPapaStore(createTestEnvelopeVault()) as never;
    const names = Object.getOwnPropertyNames(Object.getPrototypeOf(store)).filter((n) => /house/i.test(n));
    // Two reads, and `setHousePlanByHand`: the test's stand-in for the owner's script, not in the Store interface.
    expect(names.sort()).toEqual(["getHousePlan", "hadHousePlan", "setHousePlanByHand"]);
  });
});

describe("GET /v1/orgs/:orgId/billing", () => {
  it("7. shows the plan and its state to a person of the workspace, with no Stripe id", async () => {
    const t = await setup();
    expect(await (await t.call("GET", `${t.org.id}/billing`, "owner")).json()).toEqual({ billing: null, house: null, locked: false, readOnly: false, disputed: false, trial: true, brands: { used: 0, limit: null, paused: 0 }, briefs: { making: 0, limit: 25 } });
    await save(t, plan({ status: "trialing", trialEnd: new Date(NOW).toISOString() }));
    const res = await t.call("GET", `${t.org.id}/billing`, "owner");
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({
      billing: {
        plan: "solo",
        status: "trialing",
        extraBrands: 0,
        trialEnd: new Date(NOW).toISOString(),
        currentPeriodEnd: new Date(NOW + 86_400_000).toISOString(),
        cancelAtPeriodEnd: false,
        pending: null,
      },
      house: null,
      locked: false,
      readOnly: false,
      disputed: false,
      trial: false,
      brands: { used: 0, limit: 1, paused: 0 },
      briefs: { making: 0, limit: 25 },
    });
    expect(body).not.toMatch(/cus_|sub_|cs_/);
    expect((await t.call("GET", `${t.org.id}/billing`, "stranger")).status).toBe(403);
    expect((await t.call("GET", `${t.org.id}/billing`, null)).status).toBe(401);
  });

  it("works with the switch off: it reads only what Papa. keeps", async () => {
    const t = await setup({ off: true });
    expect((await t.call("GET", `${t.org.id}/billing`, "owner")).status).toBe(200);
  });
});
