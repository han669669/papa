import { describe, expect, it } from "vitest";
import { CATALOGUE, keyMode, plan } from "./stripe-catalogue.mjs";

const product = (item, over = {}) => ({
  id: `prod_${item.key}`,
  name: item.name,
  active: true,
  tax_code: "txcd_10103001",
  images: ["https://heypapa.pro/apple-touch-icon.png"],
  metadata: { papa_catalogue: item.key },
  ...over,
});
const price = (item, over = {}) => ({
  id: `price_${item.key}`,
  lookup_key: item.lookupKey,
  active: true,
  currency: "usd",
  unit_amount: item.amount,
  tax_behavior: "exclusive",
  recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
  product: `prod_${item.key}`,
  ...over,
});
const full = () => ({ products: CATALOGUE.map((i) => product(i)), prices: CATALOGUE.map((i) => price(i)) });

describe("the Stripe catalogue", () => {
  it("is Solo, Team, Agency and the extra brand, monthly, at the prices on the site", () => {
    expect(CATALOGUE.map((i) => [i.name, i.amount])).toEqual([
      ["Solo", 4900],
      ["Team", 12900],
      ["Agency", 29900],
      ["Extra brand", 2500],
    ]);
    expect(CATALOGUE.map((i) => [i.key, i.lookupKey])).toEqual([
      ["solo", "papa_solo_monthly_usd"],
      ["team", "papa_team_monthly_usd"],
      ["agency", "papa_agency_monthly_usd"],
      ["extra_brand", "papa_extra_brand_monthly_usd"],
    ]);
  });

  it("an empty account gets 4 products and 4 prices", () => {
    const { actions, conflicts } = plan({ products: [], prices: [] });
    expect(conflicts).toEqual([]);
    expect(actions).toEqual(
      CATALOGUE.flatMap((i) => [
        { type: "create-product", key: i.key, name: i.name },
        { type: "create-price", key: i.key, name: i.name, product: undefined },
      ]),
    );
  });

  it("a complete account gets nothing, so a second run changes nothing", () => {
    expect(plan(full())).toEqual({ actions: [], conflicts: [] });
  });

  it("only the missing price is made when its product exists", () => {
    const state = full();
    state.prices = state.prices.filter((p) => p.lookup_key !== CATALOGUE[1].lookupKey);
    const { actions } = plan(state);
    expect(actions).toEqual([expect.objectContaining({ type: "create-price", key: "team", product: "prod_team" })]);
  });

  it("a product with another name, tax code or image is corrected, never made twice", () => {
    const state = full();
    state.products[0] = product(CATALOGUE[0], { name: "Solo plan", tax_code: "txcd_99999999", images: [] });
    const { actions, conflicts } = plan(state);
    expect(conflicts).toEqual([]);
    expect(actions).toEqual([
      expect.objectContaining({
        type: "update-product",
        key: "solo",
        fields: { name: "Solo", tax_code: "txcd_10103001", "images[0]": "https://heypapa.pro/apple-touch-icon.png" },
      }),
    ]);
  });

  it.each([
    ["another amount", { unit_amount: 5900 }],
    ["another currency", { currency: "sgd" }],
    ["a yearly interval", { recurring: { interval: "year", interval_count: 1, usage_type: "licensed" } }],
    ["tax inside the price", { tax_behavior: "inclusive" }],
    ["an archived price", { active: false }],
    ["a product outside the catalogue", { product: "prod_other" }],
  ])("a price with the right lookup key but %s is a conflict, and nothing is changed", (_name, over) => {
    const state = full();
    state.prices[0] = price(CATALOGUE[0], over);
    const { actions, conflicts } = plan(state);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain("Solo");
    expect(actions).toEqual([]);
  });

  it("an archived catalogue product is a conflict", () => {
    const state = full();
    state.products[2] = product(CATALOGUE[2], { active: false });
    expect(plan(state).conflicts).toHaveLength(1);
  });

  it("two products with the same catalogue mark are a conflict", () => {
    const state = full();
    state.products.push(product(CATALOGUE[3], { id: "prod_twin" }));
    expect(plan(state).conflicts).toHaveLength(1);
  });

  it("a product with the same name but no catalogue mark is left alone", () => {
    const { actions } = plan({ products: [{ id: "prod_old", name: "Solo", active: true, metadata: {} }], prices: [] });
    expect(actions.filter((a) => a.type === "create-product")).toHaveLength(4);
  });
});

describe("the key", () => {
  const key = (prefix) => `${prefix}_${"x".repeat(24)}`;
  it("a sandbox key runs", () => {
    expect(keyMode(key("sk_test"))).toEqual({ ok: true, mode: "sandbox" });
    expect(keyMode(key("rk_test"))).toEqual({ ok: true, mode: "sandbox" });
  });
  it("every live key is refused without --live", () => {
    expect(keyMode(key("sk_live")).ok).toBe(false);
    expect(keyMode(key("rk_live")).ok).toBe(false);
  });
  it("--live accepts only a restricted live key", () => {
    expect(keyMode(key("rk_live"), { live: true })).toEqual({ ok: true, mode: "live" });
    expect(keyMode(key("sk_live"), { live: true }).ok).toBe(false);
    expect(keyMode(key("rk_test"), { live: true }).ok).toBe(false);
  });
  it("no key or something else is refused", () => {
    expect(keyMode(undefined).ok).toBe(false);
    expect(keyMode("pk_test_abc").ok).toBe(false);
  });
});
