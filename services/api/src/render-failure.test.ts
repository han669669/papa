import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { withStore } from "./db/test-store.js";
import { handler, recordRenderFailure } from "./render-worker.js";
import { createTestEnvelopeVault } from "./security/kms-vault.js";
import { MemoryPapaStore, PgPapaStore, type CreatedBatch, type PapaStore, type RenderJobRecord } from "./store/repository.js";

async function checkFailure(store: PapaStore) {
  const { id: orgId } = await store.createOrg("owner", "owner@example.test", { name: "Studio", slug: "studio" });
  const { id: brandId } = await store.createBrand(orgId, "owner", { name: "Tea", slug: "tea" });
  const product = await store.createProduct(orgId, "owner", { brandId, name: "Tea", slug: "tea", summary: "Tea" });
  const { draft } = await store.createBatch(orgId, "owner", {
    brandId, productId: product!.id, treatment: "wild", title: "Tea", prompt: "A carton", verifiedFactIds: [],
  }) as CreatedBatch;
  const queue = async () => {
    const job = await store.queueRenderJob(orgId, "owner", draft.id) as RenderJobRecord;
    expect(job.status).toBe("queued");
    return { orgId, jobId: job.id, creativeId: draft.id };
  };
  const read = async () => (await store.getCreativeWithBatch(orgId, draft.id))!.creative;
  const timedOut = await queue();
  await recordRenderFailure(store, { ...timedOut, creativeId: randomUUID() });
  expect(await store.claimRenderJob(orgId, timedOut.jobId)).toBe(true);
  await recordRenderFailure(store, timedOut);
  await recordRenderFailure(store, timedOut);
  expect(await read()).toMatchObject({ productionState: "failed", failureReason: "Papa. could not finish the image. Try making it again." });
  expect((await store.listAuditEvents(orgId, 100)).filter((event) => event.action === "creative.render_failed")).toHaveLength(1);
  await expect(store.completeRenderJob(orgId, timedOut.jobId, draft.id, "late.png", [], "pass")).rejects.toThrow("no longer active");
  const stale = await queue();
  expect(await store.claimRenderJob(orgId, stale.jobId)).toBe(true);
  const started = Date.now.bind(Date);
  const clock = vi.spyOn(Date, "now").mockImplementation(() => started() + 16 * 60_000);
  try {
    const retried = await queue();
    const queued = structuredClone(await read());
    expect(queued.productionState).toBe("queued");
    await recordRenderFailure(store, stale);
    expect(await read()).toEqual(queued);
    expect(await store.claimRenderJob(orgId, retried.jobId)).toBe(true);
    expect((await store.listAuditEvents(orgId, 100)).filter((event) => event.action === "creative.render_failed")).toHaveLength(1);
    await store.completeRenderJob(orgId, retried.jobId, draft.id, "new.png", [], "pass");
    await recordRenderFailure(store, retried);
    expect(await read()).toMatchObject({ productionState: "review_ready", mediaKey: "new.png", failureReason: null });
    await store.setCreativeApproval(orgId, "owner", draft.id, { approvalState: "approved", reviewedMediaKey: "new.png" });
    await recordRenderFailure(store, await queue());
    expect(await read()).toMatchObject({ productionState: "review_ready", approvalState: "approved", mediaKey: "new.png", failureReason: null });
  } finally {
    clock.mockRestore();
  }
}

it("records a render failure once and protects a newer or approved image", () => checkFailure(new MemoryPapaStore(createTestEnvelopeVault())));
it("applies the same guards under PostgreSQL row locks", () => withStore(checkFailure), 20000);

it("handles a failed execution without starting another render or passing through error details", async () => {
  const fail = vi.spyOn(PgPapaStore.prototype, "failRenderJob").mockResolvedValue();
  const claim = vi.spyOn(PgPapaStore.prototype, "claimRenderJob").mockResolvedValue(false);
  try {
    for (const name of ["DB_CLUSTER_ARN", "DB_SECRET_ARN", "BYOK_KMS_KEY_ARN"]) vi.stubEnv(name, "test");
    const event = { orgId: randomUUID(), jobId: randomUUID(), creativeId: randomUUID(), recordFailure: true, error: { Cause: "internal detail" } };
    await handler(event);
    expect(fail).toHaveBeenCalledWith(event.orgId, event.jobId, event.creativeId, "Papa. could not finish the image. Try making it again.");
    expect(claim).not.toHaveBeenCalled();
    fail.mockRejectedValueOnce(new Error("internal detail"));
    await expect(handler(event)).rejects.toThrow(/^Creative render execution failed\.$/);
  } finally {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});
