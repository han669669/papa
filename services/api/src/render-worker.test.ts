import { describe, expect, it } from "vitest";
import { labelDefects, mayRenderAgain, SECOND_RENDER_BEFORE_MS } from "./render-worker.js";

describe("labelDefects", () => {
  const photo = "Front of pack";

  it("asks for label words when none are saved", () => {
    const [d] = labelDefects(null, null, photo);
    expect(d).toMatchObject({ code: "LABEL_UNCHECKED", severity: "warning" });
    expect(d?.message).toContain("No label words are saved");
  });

  it("asks for a check by eye when the read failed", () => {
    const [d] = labelDefects("a\nb\nc", { ok: false, error: "The label could not be read: TimeoutExpired." }, photo);
    expect(d).toMatchObject({ code: "LABEL_UNCHECKED", severity: "warning" });
    expect(d?.message).toContain("could not read the label this time");
  });

  it("says when the saved words are too few to check", () => {
    const [d] = labelDefects("Oat", { ok: true, verdict: "too_few", read: 0, total: 1 }, photo);
    expect(d?.code).toBe("LABEL_UNCHECKED");
    expect(d?.message).toContain("too few to check");
  });

  it("gives no defect for a label that reads right", () => {
    expect(labelDefects("x", { ok: true, verdict: "pass", read: 6, total: 6 }, photo)).toEqual([]);
  });

  it("warns when Papa found none of the words", () => {
    const [d] = labelDefects("x", { ok: true, verdict: "not_found", read: 0, total: 6 }, photo);
    expect(d).toMatchObject({ code: "LABEL_PARTLY_READ", severity: "warning" });
    expect(d?.message).toContain("0 of 6");
  });

  it("names the wrong words, cut to fit a defect", () => {
    const [named] = labelDefects("x", { ok: true, verdict: "mismatch", respelled: [["integrity", "integnty"]], at_end: [] }, photo);
    expect(named).toMatchObject({ code: "LABEL_TEXT_MISMATCH", severity: "critical" });
    expect(named!.message).toContain('"integnty" for "integrity"');
    expect(named!.message).toContain("after 2 renders");
    const long = "y".repeat(400);
    const [cut] = labelDefects("x", { ok: true, verdict: "mismatch", respelled: [["x".repeat(400), long]], at_end: [] }, photo);
    // Each word is cut to 24 characters, so a defect stays short.
    expect(cut!.message).toContain(`"${"y".repeat(24)}" for "${"x".repeat(24)}"`);
    expect(cut!.message).not.toContain("y".repeat(25));
    expect(cut!.message.length).toBeLessThanOrEqual(300);
  });

  it("says when there was no time for a second render", () => {
    const [d] = labelDefects("x", { ok: true, verdict: "mismatch", respelled: [["blemish", "biemish"]], at_end: [] }, photo, 1);
    expect(d!.message).toContain("after 1 render (no time for a second)");
  });
});

describe("mayRenderAgain", () => {
  it("allows a second render only when the first finished within the time limit", () => {
    expect(mayRenderAgain(0, SECOND_RENDER_BEFORE_MS)).toBe(true);
    expect(mayRenderAgain(0, SECOND_RENDER_BEFORE_MS + 1)).toBe(false);
  });
});
