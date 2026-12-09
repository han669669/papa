import { describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createTestEnvelopeVault } from "../security/kms-vault.js";
import { MemoryPapaStore, type OrgBillingInput } from "../store/repository.js";
import { StripeCustomerGoneError, type StripeBilling } from "./checkout.js";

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
 */

const NOW = 1_800_000_000_000;

function fakeStripe() {
  const calls: Array<{ what: string; args: unknown }> = [];
  const sessions = new Map<string, "open" | "complete" | "expired">();
  const gone = new Set<string>();
  let n = 0;
  const stripe: StripeBilling = {
    async createCustomer(input) {
      calls.push({ what: "customer", args: input });
      return `cus_${++n}`;
    },
    async createCheckoutSession(input) {
      calls.push({ what: "session", args: input });
      if (gone.has(input.customerId)) throw new StripeCustomerGoneError();
      const id = `cs_${++n}`;
      sessions.set(id, "open");
      return { id, url: `https://checkout.stripe.test/${id}`, expiresAt: Math.floor(NOW / 1000) + 1800 };
    },
    async closeCheckoutSession(id) {
      calls.push({ what: "close", args: id });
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
  return { stripe, calls, sessions, gone };
}

async function setup(options: { off?: boolean; mfa?: boolean } = {}) {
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
    hasMfa: options.mfa ? async () => false : undefined,
    billing: options.off ? undefined : { stripe: fake.stripe, now: () => NOW },
  });
  const call = (method: string, path: string, who: string | null, body?: unknown) =>
    app.request(`https://api.example.test/v1/orgs/${path}`, {
      method,
      headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${who}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const buy = (plan: unknown = "solo", who: string | null = "owner", orgId = org.id) => call("POST", `${orgId}/billing/checkout`, who, { plan });
  return { store, org, other, app, call, buy, ...fake };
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
          expiresAt: Math.floor(NOW / 1000) + 1800,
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
    const t = await setup();
    await save(t, plan({ status: "canceled" }));
    expect((await t.buy("solo")).status).toBe(200);
    expect(t.calls.at(-1)).toMatchObject({ what: "session", args: { plan: "solo", trialDays: 0 } });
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
    const res = await t.call("POST", `${t.org.id}/billing/portal`, "owner", { customerId: "cus_evil" });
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
  });

  it("answers 409 for a workspace that never had a plan, or whose customer Stripe deleted", async () => {
    const t = await setup();
    expect(await errorOf(await t.call("POST", `${t.org.id}/billing/portal`, "owner"))).toBe("no_plan");
    await save(t, plan());
    t.gone.add("cus_live");
    expect(await errorOf(await t.call("POST", `${t.org.id}/billing/portal`, "owner"))).toBe("no_plan");
  });
});

describe("GET /v1/orgs/:orgId/billing", () => {
  it("7. shows the plan and its state to a person of the workspace, with no Stripe id", async () => {
    const t = await setup();
    expect(await (await t.call("GET", `${t.org.id}/billing`, "owner")).json()).toEqual({ billing: null });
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
      },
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
