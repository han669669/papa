import { describe, expect, it } from "vitest";
import { createInitialDemoState } from "./seed.js";
import {
  countAdsByFilter,
  demoReducer,
  filterAds,
  getBrandAds,
  isValidHttpsUrl,
} from "./state.js";

describe("demo workspace state", () => {
  it("seeds Kopi Lab as default brand with 6 ads and switches cleanly across all 3 brands", () => {
    const initial = createInitialDemoState();
    const activeBrand = initial.brands.find((b) => b.id === initial.activeBrandId);
    expect(activeBrand?.name).toBe("Kopi Lab");
    expect(getBrandAds(initial)).toHaveLength(6);
    expect(initial.studioFilter).toBe("all");

    const sora = demoReducer(initial, { type: "SELECT_BRAND", brandId: "brand-sora" });
    expect(getBrandAds(sora)).toHaveLength(4);
    expect(sora.studioFilter).toBe("all");

    const sungrain = demoReducer(sora, { type: "SELECT_BRAND", brandId: "brand-sungrain" });
    expect(getBrandAds(sungrain)).toHaveLength(3);
  });

  it("handles review decisions, refinement, and blocks final promotion when QA checks fail", () => {
    let state = createInitialDemoState();
    const targetId = "ad-kopi-1";

    // Approve draft
    state = demoReducer(state, { type: "APPROVE_AD", adId: targetId });
    expect(state.ads.find((a) => a.id === targetId)?.status).toBe("approved");
    expect(state.edited).toBe(true);
    expect(state.activities[0]?.summary).toContain("Approved");

    // Simulate failed QA -> promotion to final MUST be blocked
    state = demoReducer(state, { type: "TOGGLE_QA_FAILURE", adId: targetId });
    expect(state.ads.find((a) => a.id === targetId)?.qaPassed).toBe(false);
    const blocked = demoReducer(state, { type: "PROMOTE_TO_FINAL", adId: targetId });
    expect(blocked.ads.find((a) => a.id === targetId)?.status).toBe("approved");

    // Restore passing QA -> promotion to final succeeds
    state = demoReducer(state, { type: "TOGGLE_QA_FAILURE", adId: targetId });
    state = demoReducer(state, { type: "PROMOTE_TO_FINAL", adId: targetId });
    expect(state.ads.find((a) => a.id === targetId)?.status).toBe("final");

    // Request changes & refine
    state = demoReducer(state, {
      type: "REQUEST_CHANGES",
      adId: targetId,
      tags: ["Tighten copy"],
      note: "Shorten headline",
    });
    expect(state.ads.find((a) => a.id === targetId)?.status).toBe("needs_changes");

    state = demoReducer(state, { type: "REFINE_AD", adId: targetId });
    const refined = state.ads.find((a) => a.id === targetId);
    expect(refined?.version).toBe(2);
    expect(refined?.status).toBe("to_review");
    expect(refined?.qaPassed).toBe(true);
  });

  it("creates new brief drafts with sourced facts and updates filter counts", () => {
    const initial = createInitialDemoState();
    const next = demoReducer(initial, {
      type: "CREATE_BRIEF",
      briefName: "Weekend Cold Brew",
      productId: "prod-coldbrew",
      treatment: "headline",
      count: 4,
      factId: "fact-kopi-1",
    });
    const kopiAds = getBrandAds(next);
    expect(kopiAds).toHaveLength(10);
    const counts = countAdsByFilter(kopiAds);
    expect(counts.all).toBe(10);
    expect(counts.to_review).toBe(6);
    expect(filterAds(kopiAds, "to_review")).toHaveLength(6);
    expect(next.activities[0]?.summary).toContain("Created 4 drafts");
  });

  it("validates https:// URLs on sourced facts, manages share links/exports, and resets cleanly", () => {
    expect(isValidHttpsUrl("https://example.com/spec")).toBe(true);
    expect(isValidHttpsUrl("http://example.com/spec")).toBe(false);
    expect(isValidHttpsUrl("javascript:alert(1)")).toBe(false);

    let state = createInitialDemoState();
    const invalidFact = demoReducer(state, {
      type: "ADD_FACT",
      claim: "Bad link",
      sourceUrl: "http://example.com/insecure",
    });
    expect(invalidFact.facts).toHaveLength(state.facts.length);

    state = demoReducer(state, {
      type: "ADD_FACT",
      claim: "Roasted weekly in Singapore.",
      sourceUrl: "https://example.com/roast-log",
    });
    expect(state.facts).toHaveLength(createInitialDemoState().facts.length + 1);

    state = demoReducer(state, { type: "CREATE_SHARE_LINK", title: "Week 13 review" });
    const newShare = state.shares[0]!;
    expect(newShare.active).toBe(true);
    state = demoReducer(state, { type: "TOGGLE_SHARE_LINK", shareId: newShare.id });
    expect(state.shares.find((s) => s.id === newShare.id)?.active).toBe(false);

    state = demoReducer(state, { type: "CREATE_EXPORT" });
    expect(state.exports.length).toBeGreaterThan(createInitialDemoState().exports.length);

    const reset = demoReducer(state, { type: "RESET_DEMO" });
    expect(reset.edited).toBe(false);
    expect(getBrandAds(reset)).toHaveLength(6);
  });
});
