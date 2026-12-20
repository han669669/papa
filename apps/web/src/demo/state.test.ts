import { describe, expect, it } from "vitest";
import { createInitialDemoState } from "./seed.js";
import {
  countAdsByFilter,
  demoReducer,
  filterAds,
  getBrandAds,
  isQaPassed,
  isValidHttpsUrl,
} from "./state.js";

describe("demo workspace reducer", () => {
  it("seeds Kopi Lab as the default brand with 6 ads and switches cleanly between all 3 brands", () => {
    const initial = createInitialDemoState();
    const active = initial.brands.find((b) => b.id === initial.activeBrandId);
    expect(active?.name).toBe("Kopi Lab");
    expect(getBrandAds(initial)).toHaveLength(6);

    const sora = demoReducer(initial, { type: "SELECT_BRAND", brandId: "brand-sora" });
    expect(sora.brands.find((b) => b.id === sora.activeBrandId)?.name).toBe("Sora Skin");
    expect(getBrandAds(sora)).toHaveLength(4);

    const sun = demoReducer(sora, { type: "SELECT_BRAND", brandId: "brand-sungrain" });
    expect(sun.brands.find((b) => b.id === sun.activeBrandId)?.name).toBe("Sungrain");
    expect(getBrandAds(sun)).toHaveLength(3);
  });

  it("supports approve, refine, QA failure gate blocking final promotion, final immutability, and non-empty change requests", () => {
    let state = createInitialDemoState();

    // Final ad cannot be demoted or mutated
    const finalBefore = state.ads.find((a) => a.id === "ad-kopi-4")!;
    expect(finalBefore.status).toBe("final");
    expect(demoReducer(state, { type: "APPROVE_AD", adId: "ad-kopi-4" })).toBe(state);
    expect(demoReducer(state, { type: "REQUEST_CHANGES", adId: "ad-kopi-4", tags: ["Tighten headline"], note: "test" })).toBe(state);
    expect(demoReducer(state, { type: "REJECT_AD", adId: "ad-kopi-4" })).toBe(state);
    expect(demoReducer(state, { type: "REFINE_AD", adId: "ad-kopi-4" })).toBe(state);
    expect(demoReducer(state, { type: "TOGGLE_QA_FAILURE", adId: "ad-kopi-4" })).toBe(state);

    // Failed QA draft is excluded from to_review filter & count
    state = demoReducer(state, { type: "TOGGLE_QA_FAILURE", adId: "ad-kopi-1" });
    const failedDraft = state.ads.find((a) => a.id === "ad-kopi-1")!;
    expect(isQaPassed(failedDraft)).toBe(false);
    expect(failedDraft.apcaScore).toBe(34);
    expect(filterAds(getBrandAds(state), "to_review").some((a) => a.id === "ad-kopi-1")).toBe(false);

    // Approve ad-kopi-1 while QA failed -> promotion to final is blocked
    state = demoReducer(state, { type: "APPROVE_AD", adId: "ad-kopi-1" });
    expect(state.ads.find((a) => a.id === "ad-kopi-1")?.status).toBe("approved");
    const blocked = demoReducer(state, { type: "PROMOTE_TO_FINAL", adId: "ad-kopi-1" });
    expect(blocked.ads.find((a) => a.id === "ad-kopi-1")?.status).toBe("approved");

    // Restore QA -> promotion to final succeeds
    state = demoReducer(state, { type: "TOGGLE_QA_FAILURE", adId: "ad-kopi-1" });
    expect(isQaPassed(state.ads.find((a) => a.id === "ad-kopi-1")!)).toBe(true);
    state = demoReducer(state, { type: "PROMOTE_TO_FINAL", adId: "ad-kopi-1" });
    expect(state.ads.find((a) => a.id === "ad-kopi-1")?.status).toBe("final");

    // Refine bumps version and resets to to_review with passing QA
    state = demoReducer(state, { type: "REFINE_AD", adId: "ad-kopi-6" });
    const refined = state.ads.find((a) => a.id === "ad-kopi-6")!;
    expect(refined.version).toBe(2);
    expect(refined.status).toBe("to_review");
    expect(isQaPassed(refined)).toBe(true);

    // Empty change request is ignored; non-empty change request applies
    expect(demoReducer(state, { type: "REQUEST_CHANGES", adId: "ad-kopi-2", tags: [], note: "   " })).toBe(state);
    state = demoReducer(state, {
      type: "REQUEST_CHANGES",
      adId: "ad-kopi-2",
      tags: ["Brighten product"],
      note: "Lift highlights on the bottle label",
    });
    const changed = state.ads.find((a) => a.id === "ad-kopi-2")!;
    expect(changed.status).toBe("needs_changes");
    expect(changed.changeTags).toEqual(["Brighten product"]);
  });

  it("creates new brief drafts with sourced facts on headline ads, omits facts on wild ads, and blocks products without photos", () => {
    const initial = createInitialDemoState();
    const next = demoReducer(initial, {
      type: "CREATE_BRIEF",
      briefName: "Weekend Drop",
      productId: "prod-coldbrew",
      treatment: "headline",
      count: 4,
      factId: "fact-kopi-1",
    });
    const kopiAds = getBrandAds(next);
    expect(kopiAds).toHaveLength(10);
    const created = kopiAds.filter((a) => a.briefName === "Weekend Drop");
    expect(created).toHaveLength(4);
    for (const draft of created) {
      expect(draft.factIds).toEqual(["fact-kopi-1"]);
    }
    const counts = countAdsByFilter(kopiAds);
    expect(counts.all).toBe(10);
    expect(counts.to_review).toBe(6);

    // Image-only (wild) brief never attaches factIds
    const wildNext = demoReducer(initial, {
      type: "CREATE_BRIEF",
      briefName: "Pure Frame",
      productId: "prod-coldbrew",
      treatment: "wild",
      count: 2,
      factId: "fact-kopi-1",
    });
    const wildCreated = getBrandAds(wildNext).filter((a) => a.briefName === "Pure Frame");
    expect(wildCreated).toHaveLength(2);
    for (const draft of wildCreated) {
      expect(draft.factIds).toEqual([]);
    }

    // Product without a photo cannot create a brief using another product's packaging
    const withNewProd = demoReducer(initial, {
      type: "ADD_PRODUCT",
      name: "Nitro Can",
      category: "RTD",
      packSize: "200ml",
    });
    const newProdId = withNewProd.products[withNewProd.products.length - 1]!.id;
    const blockedBrief = demoReducer(withNewProd, {
      type: "CREATE_BRIEF",
      briefName: "Should Not Fallback",
      productId: newProdId,
      treatment: "headline",
      count: 2,
    });
    expect(blockedBrief).toBe(withNewProd);
  });

  it("validates https:// sourced facts, counts only finals in exports, toggles shares, and resets completely to seed", () => {
    expect(isValidHttpsUrl("https://example.com/spec")).toBe(true);
    expect(isValidHttpsUrl("http://example.com/spec")).toBe(false);
    expect(isValidHttpsUrl("javascript:alert(1)")).toBe(false);

    let state = createInitialDemoState();
    const initialFactCount = state.facts.length;
    state = demoReducer(state, {
      type: "ADD_FACT",
      claim: "Invalid http source",
      sourceUrl: "http://example.com/no",
    });
    expect(state.facts).toHaveLength(initialFactCount);

    state = demoReducer(state, {
      type: "ADD_FACT",
      claim: "Zero refined sugar per serving",
      sourceUrl: "https://example.com/kopi-lab/nutrition",
    });
    expect(state.facts).toHaveLength(initialFactCount + 1);

    state = demoReducer(state, { type: "CREATE_SHARE_LINK", title: "Agency check" });
    const createdShare = state.shares[0]!;
    expect(createdShare.active).toBe(true);
    state = demoReducer(state, { type: "TOGGLE_SHARE_LINK", shareId: createdShare.id });
    expect(state.shares[0]!.active).toBe(false);

    // Export counts only final ads (Kopi Lab has 1 seeded final)
    state = demoReducer(state, { type: "CREATE_EXPORT" });
    expect(state.exports[0]!.fileCount).toBe(1);

    // Brand with 0 finals blocks export creation
    const soraState = demoReducer(state, { type: "SELECT_BRAND", brandId: "brand-sora" });
    const noFinalSora = {
      ...soraState,
      ads: soraState.ads.map((a) => (a.brandId === "brand-sora" && a.status === "final" ? { ...a, status: "approved" as const } : a)),
    };
    expect(demoReducer(noFinalSora, { type: "CREATE_EXPORT" })).toBe(noFinalSora);

    // Full reset matches fresh initial seed exactly
    const reset = demoReducer(state, { type: "RESET_DEMO" });
    expect(reset).toEqual(createInitialDemoState());
  });
});
