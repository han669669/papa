import { describe, expect, it } from "vitest";
import { briefCounts, inStudioFilter, type StudioItem } from "@papa/domain";

const draft = (over: Partial<StudioItem> = {}): StudioItem => ({
  stage: "draft",
  productionState: "review_ready",
  qaStatus: "pass",
  approvalState: "pending",
  hasImage: true,
  ...over,
});

describe("Studio views", () => {
  it("shows only drafts with an image, a passed check and no decision as To review", () => {
    expect(inStudioFilter(draft(), "ready")).toBe(true);
    expect(inStudioFilter(draft({ hasImage: false }), "ready")).toBe(false);
    expect(inStudioFilter(draft({ qaStatus: "fail" }), "ready")).toBe(false);
    expect(inStudioFilter(draft({ qaStatus: "pending" }), "ready")).toBe(false);
    expect(inStudioFilter(draft({ approvalState: "rejected" }), "ready")).toBe(false);
    expect(inStudioFilter(draft({ productionState: "generating" }), "ready")).toBe(false);
  });

  it("keeps a rejected draft out of Failed check", () => {
    expect(inStudioFilter(draft({ qaStatus: "fail" }), "failed")).toBe(true);
    expect(inStudioFilter(draft({ qaStatus: "fail", approvalState: "rejected" }), "failed")).toBe(false);
  });

  it("folds a brief as done only when every draft with an image has a decision", () => {
    expect(briefCounts([draft(), draft({ approvalState: "approved" })]).done).toBe(false);
    // A failed or still-rendering draft with an image keeps the brief open until a person decides it.
    expect(briefCounts([draft({ qaStatus: "fail" }), draft({ approvalState: "approved" })]).done).toBe(false);
    expect(briefCounts([draft({ productionState: "generating" }), draft({ approvalState: "approved" })]).done).toBe(false);
    expect(briefCounts([draft({ hasImage: false })]).done).toBe(false);
    const done = briefCounts([
      draft({ approvalState: "approved" }),
      draft({ approvalState: "rejected" }),
      draft({ hasImage: false }),
      draft({ stage: "final", approvalState: "approved" }),
    ]);
    expect(done).toMatchObject({ done: true, approved: 1, rejected: 1, drafts: 3, withImage: 2, finals: 1 });
  });
});
