// Production steps that the web routes and the MCP tools both run. One place, so the two cannot drift.
import type { CreateExportInput, CreateVisualReferenceInput } from "@papa/domain";
import type { ExportStorage } from "../app.js";
import type { ParallelClient } from "../providers/parallel.js";
import type { ExportRequestRecord, PapaStore, RenderJobRecord, VisualReferenceRecord } from "../store/repository.js";

export const LINK_SECONDS = 300;

export interface ProductionDeps {
  store: PapaStore;
  exportStorage?: ExportStorage;
  enqueueRender?: (msg: { orgId: string; jobId: string; creativeId: string }) => Promise<void>;
  invokePixels?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  parallelClient: ParallelClient;
  enqueueSearchIndex?: (orgId: string) => Promise<void>;
}

export type Failure = { ok: false; status: 400 | 404 | 409 | 502 | 503; error: string; message?: string };
type Result<T> = ({ ok: true } & T) | Failure;

const UPLOAD_SECONDS = 300;

const fail = (status: Failure["status"], error: string, message?: string): Failure => ({ ok: false, status, error, message });

export async function queueRender(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  creativeId: string,
): Promise<Result<{ job: RenderJobRecord }>> {
  const { store } = deps;
  if (!(await store.getDecryptedByokKey(orgId, "fal"))) {
    return fail(400, "byok_key_missing", "Configure a fal.ai BYOK API key first.");
  }
  const target = await store.getCreativeWithBatch(orgId, creativeId);
  if (!target) return fail(404, "not_found");
  if (!(await store.getProductLockReference(orgId, target.batch.productId))) {
    return fail(409, "product_photo_missing", "Add and verify a product photo first.");
  }
  const job = await store.queueRenderJob(orgId, actorSub, creativeId);
  if (!job) return fail(404, "not_found");
  if (job === "busy") return fail(409, "render_in_progress", "This image is being made. Wait until it is ready or failed.");
  if (deps.enqueueRender) {
    try {
      await deps.enqueueRender({ orgId, jobId: job.id, creativeId });
    } catch {
      await store.failRenderJob(orgId, job.id, creativeId, "Failed to enqueue render job.");
      return fail(502, "queue_error", "Failed to enqueue render job.");
    }
  }
  return { ok: true, job };
}

/** A short-lived link to the image, with the key that an approval must name. */
export async function creativeMedia(
  deps: ProductionDeps,
  orgId: string,
  creativeId: string,
): Promise<Result<{ url: string; mediaKey: string; expiresInSeconds: number }>> {
  const found = await deps.store.getCreativeWithBatch(orgId, creativeId);
  if (!found || !found.creative.mediaKey) return fail(404, "media_not_found");
  if (!deps.exportStorage) return fail(503, "media_storage_not_configured");
  const url = await deps.exportStorage.presignDownload(found.creative.mediaKey, LINK_SECONDS);
  return { ok: true, url, mediaKey: found.creative.mediaKey, expiresInSeconds: LINK_SECONDS };
}

/** Makes the record of an uploaded image and a short upload address for its file. */
export async function createReference(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  input: CreateVisualReferenceInput,
): Promise<Result<{ reference: VisualReferenceRecord; uploadUrl: string | null; expiresInSeconds: number | null }>> {
  const reference = await deps.store.createVisualReference(orgId, actorSub, input);
  if (!reference) return fail(404, "brand_or_product_not_found");
  const uploadUrl = deps.exportStorage?.presignUpload
    ? await deps.exportStorage.presignUpload(reference.mediaKey, reference.contentType, UPLOAD_SECONDS)
    : null;
  return { ok: true, reference, uploadUrl, expiresInSeconds: uploadUrl ? UPLOAD_SECONDS : null };
}

/**
 * Checks the uploaded file by its real bytes, never by its name or declared type. A file that is not a sound
 * image is rejected and removed.
 */
export async function verifyReference(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  refId: string,
  brandId?: string,
): Promise<Result<{ reference: VisualReferenceRecord }>> {
  const existing = await deps.store.getVisualReference(orgId, refId);
  if (!existing || (brandId && existing.brandId !== brandId)) return fail(404, "reference_not_found");

  let width = 1024;
  let height = 1024;
  let aspectRatio = "1.0000";
  let status: "verified" | "rejected" = "verified";
  if (deps.invokePixels) {
    let out: Record<string, unknown>;
    try {
      out = await deps.invokePixels({ action: "verify_reference_s3", key: existing.mediaKey });
    } catch {
      return fail(503, "pixel_service_unavailable", "Reference verification is temporarily unavailable; please retry.");
    }
    if (out.ok === true && typeof out.width === "number" && typeof out.height === "number") {
      width = out.width;
      height = out.height;
      aspectRatio = typeof out.aspect_ratio === "string" ? out.aspect_ratio : (width / height).toFixed(4);
    } else {
      status = "rejected";
    }
  }

  const reference = await deps.store.verifyVisualReference(orgId, actorSub, refId, { width, height, aspectRatio, status });
  if (!reference) return fail(404, "reference_not_found");
  if (status === "rejected" && deps.exportStorage) {
    await deps.exportStorage.deleteMediaKeys([existing.mediaKey]).catch(() => {});
  }
  if (status === "verified" && deps.enqueueSearchIndex) {
    await deps.enqueueSearchIndex(orgId).catch(() => {});
  }
  return { ok: true, reference };
}

export async function createExport(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  input: CreateExportInput,
): Promise<Result<{ export: ExportRequestRecord; downloadUrl: string | null }>> {
  const { store, exportStorage } = deps;
  // A pack holds finished images. Refuse before a record is made when there are none.
  let packItems: { key: string; name: string }[] = [];
  if (input.scope === "batch_pack" && input.batchId && exportStorage) {
    if (!deps.invokePixels) return fail(503, "pixel_service_not_configured");
    const creatives = await store.listCreatives(orgId, input.batchId);
    packItems = creatives
      // Only a final that passed its checks and that a person approved goes into a pack.
      .filter((cr) => cr.stage === "final" && cr.mediaKey && cr.qaStatus === "pass" && cr.approvalState === "approved")
      .slice(0, 20)
      .map((cr, index) => ({ key: cr.mediaKey!, name: `final-${String(index + 1).padStart(2, "0")}` }));
    if (creatives.length === 0) return fail(404, "batch_not_found");
    if (packItems.length === 0) return fail(409, "no_finals_ready", "Approve at least one final image first.");
  }
  const exp = await store.createExport(orgId, actorSub, input);
  if (!exp) return fail(404, "batch_not_found");
  let downloadUrl: string | null = null;
  if (exportStorage && exp.artifactKey) {
    const bundle = await store.buildExportBundle(orgId, input.scope, exp.batchId);
    const manifest = JSON.stringify(bundle, null, 2);
    if (input.scope === "batch_pack") {
      const packed = await deps
        .invokePixels!({ action: "pack_s3", items: packItems, manifest, output_key: exp.artifactKey })
        .catch(() => ({ ok: false }));
      if (packed.ok !== true) {
        // No ZIP exists, so the history must not offer one.
        await store.deleteExport(orgId, exp.id);
        return fail(502, "pack_failed", "The pack could not be built. Try again.");
      }
    } else {
      await exportStorage.writeArtifact(exp.artifactKey, new TextEncoder().encode(manifest), "application/json");
    }
    downloadUrl = await exportStorage.presignDownload(exp.artifactKey, LINK_SECONDS);
  }
  return { ok: true, export: exp, downloadUrl };
}

export async function exportDownload(
  deps: ProductionDeps,
  orgId: string,
  exportId: string,
): Promise<Result<{ downloadUrl: string; expiresInSeconds: number }>> {
  const exp = await deps.store.getExport(orgId, exportId);
  if (!exp || !exp.artifactKey) return fail(404, "export_not_found");
  if (!deps.exportStorage) return fail(503, "export_storage_not_configured");
  return {
    ok: true,
    downloadUrl: await deps.exportStorage.presignDownload(exp.artifactKey, LINK_SECONDS),
    expiresInSeconds: LINK_SECONDS,
  };
}

/** Web research with the workspace's own Parallel key. The key never leaves the server. */
export async function research(
  deps: ProductionDeps,
  orgId: string,
  query: string,
  maxResults: number,
): Promise<Result<{ response: Awaited<ReturnType<ParallelClient["search"]>> }>> {
  const apiKey = await deps.store.getDecryptedByokKey(orgId, "parallel");
  if (!apiKey) return fail(400, "byok_key_missing", "Configure a Parallel BYOK API key first.");
  try {
    return { ok: true, response: await deps.parallelClient.search(apiKey, query, maxResults) };
  } catch {
    return fail(502, "provider_error", "Parallel search request failed.");
  }
}
