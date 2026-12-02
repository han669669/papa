import { describe, expect, it } from "vitest";
import { canPromoteToFinal, OUTPUT_TARGETS } from "@papa/domain";
import { createApp } from "./app.js";

describe("Papa domain and API foundation", () => {
  it("enforces separate production, QA, and approval gates before final promotion", () => {
    expect(OUTPUT_TARGETS.draft).toEqual({ width: 1024, height: 1280, aspectRatio: "4:5" });
    expect(OUTPUT_TARGETS.final).toEqual({ width: 1536, height: 1920, aspectRatio: "4:5" });

    expect(
      canPromoteToFinal({ productionState: "review_ready", qaStatus: "pass", approvalState: "approved" }),
    ).toBe(true);
    expect(
      canPromoteToFinal({ productionState: "review_ready", qaStatus: "fail", approvalState: "approved" }),
    ).toBe(false);
    expect(
      canPromoteToFinal({ productionState: "review_ready", qaStatus: "pass", approvalState: "pending" }),
    ).toBe(false);
  });

  it("responds on /health and requires Bearer auth on POST /mcp", async () => {
    const app = createApp({ stage: "test", region: "ap-southeast-2" });

    const health = await app.request("/health");
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { ok: boolean; stage: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.stage).toBe("test");

    const unauth = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(unauth.status).toBe(401);

    const init = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    });
    expect(init.status).toBe(200);
    const initJson = (await init.json()) as { result: { protocolVersion: string } };
    expect(initJson.result.protocolVersion).toBe("2025-11-25");
  });
});
