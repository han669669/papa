import { describe, expect, it } from "vitest";
import { firstSteps } from "./first-steps.js";

describe("firstSteps", () => {
  it("starts with the key, then a brand, then the first drafts", () => {
    const steps = firstSteps({ hasKey: false, brands: 0, ads: 0 })!;
    expect(steps.map((s) => s.id)).toEqual(["key", "brand", "drafts"]);
    expect(steps.find((s) => !s.done)?.id).toBe("key");
  });

  it("moves on as each step is done", () => {
    expect(firstSteps({ hasKey: true, brands: 0, ads: 0 })!.find((s) => !s.done)?.id).toBe("brand");
    expect(firstSteps({ hasKey: true, brands: 2, ads: 0 })!.find((s) => !s.done)?.id).toBe("drafts");
    // A brand made before the key does not hide the key.
    expect(firstSteps({ hasKey: false, brands: 1, ads: 0 })!.find((s) => !s.done)?.id).toBe("key");
  });

  it("leaves the key out for a person who cannot read keys", () => {
    expect(firstSteps({ hasKey: null, brands: 0, ads: 0 })!.map((s) => s.id)).toEqual(["brand", "drafts"]);
  });

  it("is gone once the workspace has an ad", () => {
    expect(firstSteps({ hasKey: false, brands: 0, ads: 1 })).toBeNull();
  });
});
