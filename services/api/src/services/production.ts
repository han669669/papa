// Production steps that the web routes and the MCP tools both run. One place, so the two cannot drift.
import { randomUUID } from "node:crypto";
import { COPY_EXCLUDED, copyForReview, copyIsExcluded } from "@papa/domain";
import type { CreateBatchInput, CreateExportInput, CreateVisualReferenceInput, ImportVisualReferenceInput, RefineCreativeInput } from "@papa/domain";
import type { ExportStorage } from "../app.js";
import { BriefLimitError, briefLimitMessage } from "../billing/limits.js";
import type { ParallelClient } from "../providers/parallel.js";
import { fetchPublicImage, ImportRefusedError, type FetchedImage } from "./image-import.js";
import {
  briefOf,
  copyOf,
  refinedWords,
  sourceForFinal,
  type CreativeRecord,
  type ExportRequester,
  type ExportSummary,
  type PapaStore,
  type RefineRefusal,
  type RenderJobRecord,
  type VisualReferenceRecord,
  withoutEarlierFinals,
} from "../store/repository.js";

/** A browser asks for a link and uses it at once, so its link is short. */
export const BROWSER_LINK_SECONDS = 60;
/** An AI app often fetches a link a step later, after it has thought. */
export const AGENT_LINK_SECONDS = 300;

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

/**
 * Check each distinct pair in its final case, with the brief's words where the idea has none.
 * An ad with no headline (wild) places no words, so nothing is checked.
 * "unavailable" when the check itself could not run.
 */
export async function briefCopyIsPlaceable(
  input: Pick<CreateBatchInput, "treatment" | "headline" | "subline" | "ideas">,
  check: (headline: string, subline?: string | null) => Promise<boolean>,
): Promise<"ok" | "not_placeable" | "unavailable"> {
  if (input.treatment !== "headline") return "ok";
  const pairs = new Map<string, [string, string | undefined]>();
  for (const idea of input.ideas ?? [undefined]) {
    const { headline, subline } = copyForReview(
      { headline: idea?.headline ?? input.headline, subline: idea?.subline ?? input.subline },
      idea?.headlineCase, idea?.sublineCase,
    );
    if (headline) pairs.set(`${headline}\n${subline}`, [headline, subline || undefined]);
  }
  try {
    const answers = await Promise.all([...pairs.values()].map(([headline, subline]) => check(headline, subline)));
    return answers.every(Boolean) ? "ok" : "not_placeable";
  } catch {
    return "unavailable";
  }
}

const fail = (status: Failure["status"], error: string, message?: string): Failure => ({ ok: false, status, error, message });

export async function queueRender(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  creativeId: string,
): Promise<Result<{ job: RenderJobRecord }>> {
  const { store } = deps;
  const target = await store.getCreativeWithBatch(orgId, creativeId);
  if (!target) return fail(404, "not_found");
  if (target.creative.treatment === "headline" && target.brand.excludedPhrases.length) {
    const draft = target.creative.stage === "final"
      ? sourceForFinal(target.creative, await store.listCreatives(orgId, target.batch.id))
      : target.creative;
    if (draft) {
      const words = copyOf(draft, target.batch);
      if (copyIsExcluded(target.brand.excludedPhrases, words.headline, words.subline)) {
        return fail(400, "copy_excluded", COPY_EXCLUDED);
      }
    }
  }
  // A final copies its draft's image with no new render (owner, 12-12-2026), so it needs no fal key or photo.
  if (target.creative.stage !== "final") {
    if (!(await store.getDecryptedByokKey(orgId, "fal"))) {
      return fail(400, "byok_key_missing", "Configure a fal.ai BYOK API key first.");
    }
    if (!(await store.getProductLockReference(orgId, target.batch.productId))) {
      return fail(409, "product_photo_missing", "Add and verify a product photo first.");
    }
  }
  let job: Awaited<ReturnType<typeof store.queueRenderJob>>;
  try {
    job = await store.queueRenderJob(orgId, actorSub, creativeId);
  } catch (err) {
    if (err instanceof BriefLimitError) return fail(409, "brief_limit", briefLimitMessage(err.limit));
    throw err;
  }
  if (!job) return fail(404, "not_found");
  if (job === "busy") return fail(409, "render_in_progress", "This image is being made. Wait until it is ready or failed.");
  // A final is made from the image of its draft that a person approved. That image stays as it is while it
  // has a final; once the draft has changed or is deleted, the final keeps the image it has.
  if (job === "final_made") return fail(409, "final_made", "This image has a final. To change it, change the draft; that makes a new image.");
  if (job === "earlier_final") return fail(409, "earlier_final", "The draft of this final has changed. Make a new final from the draft.");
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

const REFINE_REFUSED: Record<Exclude<RefineRefusal, "not_found">, [400 | 409, string]> = {
  not_draft: [409, "Only a draft can be refined. Refine the draft, approve it, then make the final again."],
  no_image: [409, "Make the image first. A round changes an image that exists."],
  round_used: [409, "This draft has had its round. Make its final first; then it can be changed once more."],
  busy: [409, "This image is being made. Wait until it is ready or failed."],
  no_headline: [400, "This kind of ad has no words. Change the scene."],
  change_request_not_found: [400, "Name only open change requests of this ad."],
};

/**
 * One refinement round on a draft. The same gates as a plain render (the workspace's own fal key, a verified
 * product photo), then the round and its image job are saved together.
 */
export async function refineCreative(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  creativeId: string,
  input: RefineCreativeInput,
): Promise<Result<{ job: RenderJobRecord; creative: CreativeRecord }>> {
  const { store } = deps;
  if (!(await store.getDecryptedByokKey(orgId, "fal"))) {
    return fail(400, "byok_key_missing", "Configure a fal.ai BYOK API key first.");
  }
  const target = await store.getCreativeWithBatch(orgId, creativeId);
  if (!target) return fail(404, "not_found");
  if (!(await store.getProductLockReference(orgId, target.batch.productId))) {
    return fail(409, "product_photo_missing", "Add and verify a product photo first.");
  }
  const brief = briefOf({ ...target.creative, ...refinedWords(input) }, target.batch);
  if (target.creative.treatment === "headline" && copyIsExcluded(target.brand.excludedPhrases, brief.headline, brief.subline)) {
    return fail(400, "copy_excluded", COPY_EXCLUDED);
  }
  // Ask before the round is used: words the font cannot draw or fit would waste it.
  if (deps.invokePixels && (input.headline !== undefined || input.subline !== undefined)) {
    const words = copyForReview(brief, target.creative.ideaHeadlineCase, target.creative.ideaSublineCase);
    if (words.headline) {
      let copy: Record<string, unknown>;
      try {
        copy = await deps.invokePixels({
          action: "check_copy",
          headline: words.headline,
          ...(words.subline ? { subline: words.subline } : {}),
        });
      } catch {
        return fail(503, "pixel_service_unavailable", "The words could not be checked. Try again.");
      }
      if (copy.placeable !== true) {
        return fail(400, "copy_not_placeable", "The headline has a character or a word that cannot be placed. Change it.");
      }
    }
  }
  // Read now: a store may hand out the live record, which the round changes.
  const dropped = target.creative.previousMediaKey;
  let refined: Awaited<ReturnType<typeof store.refineCreative>>;
  try {
    refined = await store.refineCreative(orgId, actorSub, creativeId, input);
  } catch (err) {
    // Nothing was written: the round is not used.
    if (err instanceof BriefLimitError) return fail(409, "brief_limit", briefLimitMessage(err.limit));
    throw err;
  }
  if (refined === "not_found") return fail(404, "not_found");
  if (typeof refined === "string") {
    const [status, message] = REFINE_REFUSED[refined];
    return fail(status, refined === "round_used" ? "refinement_used" : refined === "busy" ? "render_in_progress" : refined, message);
  }
  // A draft keeps one earlier image to compare. With a round after a final, the one before that has no
  // place left, so its file goes. A final names it (source_media_key) only as a mark, not as a file.
  if (dropped && dropped !== refined.creative.previousMediaKey && dropped !== refined.creative.mediaKey) {
    await deps.exportStorage?.deleteMediaKeys([dropped]).catch(() => {});
  }
  if (deps.enqueueRender) {
    try {
      await deps.enqueueRender({ orgId, jobId: refined.job.id, creativeId });
    } catch {
      // The round is saved. "Make the image again" then makes it from the revised scene and words.
      await store.failRenderJob(orgId, refined.job.id, creativeId, "Failed to enqueue render job.");
      return fail(502, "queue_error", "The round is saved, but the image did not start. Make the image again.");
    }
  }
  return { ok: true, ...refined };
}

/** A short-lived link to the image, with the key that an approval must name. "previous" is the image before the refinement round. */
export async function creativeMedia(
  deps: ProductionDeps,
  orgId: string,
  creativeId: string,
  version: "current" | "previous",
  linkSeconds: number,
): Promise<Result<{ url: string; mediaKey: string; expiresInSeconds: number }>> {
  const found = await deps.store.getCreativeWithBatch(orgId, creativeId);
  const mediaKey = version === "previous" ? found?.creative.previousMediaKey : found?.creative.mediaKey;
  if (!mediaKey) return fail(404, "media_not_found");
  if (!deps.exportStorage) return fail(503, "media_storage_not_configured");
  const url = await deps.exportStorage.presignDownload(mediaKey, linkSeconds);
  return { ok: true, url, mediaKey, expiresInSeconds: linkSeconds };
}

const FORMAT_TYPES: Record<string, string> = { PNG: "image/png", JPEG: "image/jpeg", WEBP: "image/webp" };

/** Makes the record of an uploaded image and a short upload address for its file. */
export async function createReference(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  input: CreateVisualReferenceInput,
): Promise<Result<{ reference: VisualReferenceRecord; uploadUrl: string; expiresInSeconds: number }>> {
  const storage = deps.exportStorage;
  if (!storage?.presignUpload) return fail(503, "media_storage_not_configured");
  const reference = await deps.store.createVisualReference(orgId, actorSub, input);
  if (!reference) return fail(404, "brand_or_product_not_found");
  try {
    const uploadUrl = await storage.presignUpload(reference.mediaKey, reference.contentType, UPLOAD_SECONDS);
    return { ok: true, reference, uploadUrl, expiresInSeconds: UPLOAD_SECONDS };
  } catch {
    // No address, no upload: a record that can never be filled must not stay.
    await deps.store.deleteVisualReference(orgId, actorSub, reference.id).catch(() => {});
    return fail(503, "upload_unavailable", "The upload could not start; please retry.");
  }
}

/** The shortest side a product photo needs, so the real pack and its label stay sharp; a logo needs less. */
export const IMPORT_MIN_SIDE = { product_lock: 800, other: 200 } as const;

/**
 * Fetches a product photo or a logo from a public https page and checks it as an upload is checked. For an AI app
 * that can read a brand's pages but cannot send a file. The address is untrusted (see `fetchPublicImage`); the bytes
 * are checked by the pixel service, and a product photo too small for a true pack is refused and removed.
 */
export async function importReference(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  input: ImportVisualReferenceInput,
  fetchImage: (url: string) => Promise<FetchedImage> = (url) => fetchPublicImage(url),
): Promise<Result<{ reference: VisualReferenceRecord; sourceUrl: string }>> {
  const storage = deps.exportStorage;
  if (!storage) return fail(503, "media_storage_not_configured");
  let image;
  try {
    image = await fetchImage(input.sourceUrl);
  } catch (err) {
    if (err instanceof ImportRefusedError) return fail(400, `import_${err.code}`, err.message);
    return fail(502, "import_fetch_failed", "The image could not be fetched; check the address, or ask the person for the file.");
  }
  const reference = await deps.store.createVisualReference(orgId, actorSub, {
    brandId: input.brandId,
    productId: input.productId,
    kind: input.kind,
    label: input.label,
    contentType: image.contentType,
  });
  if (!reference) return fail(404, "brand_or_product_not_found");
  // A refused import leaves nothing behind: neither the record nor the file it may have written.
  const discard = async (id: string, mediaKey: string) => {
    await deps.store.deleteVisualReference(orgId, actorSub, id).catch(() => {});
    await storage.deleteMediaKeys([mediaKey]).catch(() => {});
  };
  try {
    await storage.writeArtifact(reference.mediaKey, image.bytes, image.contentType);
  } catch {
    await discard(reference.id, reference.mediaKey);
    return fail(503, "media_storage_unavailable", "The image could not be stored just now; please retry.");
  }
  const verified = await verifyReference(deps, orgId, actorSub, reference.id);
  if (!verified.ok) {
    await discard(reference.id, reference.mediaKey);
    return verified;
  }
  const checked = verified.reference;
  if (checked.status !== "verified") {
    await discard(checked.id, reference.mediaKey);
    return fail(400, "import_not_an_image", "The file at that address is not a sound PNG, JPEG or WebP image. Ask the person for the file.");
  }
  const minSide = checked.kind === "product_lock" ? IMPORT_MIN_SIDE.product_lock : IMPORT_MIN_SIDE.other;
  if (Math.min(checked.width ?? 0, checked.height ?? 0) < minSide) {
    await discard(checked.id, reference.mediaKey);
    return fail(
      400,
      "import_too_small",
      `The image is ${checked.width} x ${checked.height}; a ${checked.kind === "product_lock" ? "product photo" : "logo"} needs at least ${minSide} pixels on its shortest side. Find a larger file on the brand's pages, or ask the person for one.`,
    );
  }
  return { ok: true, reference: checked, sourceUrl: image.finalUrl };
}

/**
 * Checks an uploaded file by its real bytes, never by its name or declared type, and decides it once.
 *
 * The upload address stays valid for some minutes and could write the file again after the check. So the file
 * is first copied to a new key that no upload address reaches; the check runs on that copy, and only that copy
 * is used in ads. A file that is not a sound image of the declared type is rejected and removed.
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
  if (existing.status !== "pending_upload") {
    return fail(409, "reference_already_checked", "This image was checked before. Start a new upload to replace it.");
  }
  const storage = deps.exportStorage;
  if (!deps.invokePixels) return fail(503, "pixel_service_not_configured");
  if (!storage?.sealUpload) return fail(503, "media_storage_not_configured");

  // Read now: a store may hand out the live record, which the update below changes.
  const { mediaKey: uploadKey, contentType } = existing;
  const sealedKey = `obj/${randomUUID()}${uploadKey.slice(uploadKey.lastIndexOf("."))}`;
  const discard = (keys: string[]) => storage.deleteMediaKeys(keys).catch(() => {});
  let uploaded: boolean;
  try {
    uploaded = await storage.sealUpload(uploadKey, sealedKey);
  } catch {
    return fail(503, "media_storage_unavailable", "The file could not be read just now; please retry.");
  }
  if (!uploaded) {
    return fail(409, "upload_not_found", "No file was found. Send the file to the upload address first, then retry.");
  }

  let out: Record<string, unknown>;
  try {
    out = await deps.invokePixels({ action: "verify_reference_s3", key: sealedKey });
  } catch {
    await discard([sealedKey]);
    return fail(503, "pixel_service_unavailable", "Reference verification is temporarily unavailable; please retry.");
  }
  const sound =
    out.ok === true &&
    typeof out.width === "number" &&
    typeof out.height === "number" &&
    typeof out.format === "string" &&
    FORMAT_TYPES[out.format] === contentType;
  const width = sound ? (out.width as number) : 0;
  const height = sound ? (out.height as number) : 0;

  const reference = await deps.store.verifyVisualReference(orgId, actorSub, refId, {
    width,
    height,
    aspectRatio: sound ? (typeof out.aspect_ratio === "string" ? out.aspect_ratio : (width / height).toFixed(4)) : "0",
    status: sound ? "verified" : "rejected",
    mediaKey: sound ? sealedKey : undefined,
  });
  if (!reference) {
    // Another check decided it first.
    await discard([sealedKey]);
    return fail(409, "reference_already_checked", "This image was checked before. Start a new upload to replace it.");
  }
  await discard(sound ? [uploadKey] : [uploadKey, sealedKey]);
  if (sound && deps.enqueueSearchIndex) await deps.enqueueSearchIndex(orgId).catch(() => {});
  return { ok: true, reference };
}

// Object keys are for the storage and pixel services. Keep them out of both customer manifests.
const privateMediaFields = new Set(["mediaKey", "previousMediaKey", "sourceMediaKey"]);

export async function createExport(
  deps: ProductionDeps,
  orgId: string,
  asked: ExportRequester,
  input: CreateExportInput,
  linkSeconds: number,
): Promise<Result<{ export: ExportSummary; downloadUrl: string }>> {
  const { store, exportStorage } = deps;
  if (!exportStorage) return fail(503, "export_storage_not_configured");
  // A pack holds finished images. Refuse before a record is made when there are none.
  let packItems: { key: string; name: string }[] = [];
  if (input.scope === "batch_pack") {
    if (!input.batchId) return fail(404, "batch_not_found");
    if (!deps.invokePixels) return fail(503, "pixel_service_not_configured");
    const creatives = await store.listCreatives(orgId, input.batchId);
    // Of each draft, only the newest final can go into a pack, and only when it passed its checks and a person
    // approved it. An earlier final never comes back in its place.
    packItems = withoutEarlierFinals(creatives)
      .filter((cr) => cr.stage === "final" && cr.mediaKey && cr.qaStatus === "pass" && cr.approvalState === "approved")
      .slice(0, 20)
      .map((cr, index) => ({ key: cr.mediaKey!, name: `final-${String(index + 1).padStart(2, "0")}` }));
    if (creatives.length === 0) return fail(404, "batch_not_found");
    if (packItems.length === 0) return fail(409, "no_finals_ready", "Approve at least one final image first.");
  }
  const pending = await store.beginExport(orgId, input);
  if (!pending) return fail(404, "batch_not_found");
  const key = pending.artifactKey;
  try {
    if (!key) throw new Error("Missing export destination.");
    const bundle = await store.buildExportBundle(orgId, input.scope, pending.batchId);
    const manifest = JSON.stringify(bundle, (field, value) => privateMediaFields.has(field) ? undefined : value, 2);
    if (input.scope === "batch_pack") {
      const packed = await deps.invokePixels!({ action: "pack_s3", items: packItems, manifest, output_key: key });
      if (packed.ok !== true) throw new Error("Pack failed.");
    } else {
      await exportStorage.writeArtifact(key, new TextEncoder().encode(manifest), "application/json");
    }
    const downloadUrl = await exportStorage.presignDownload(key, linkSeconds);
    if (!downloadUrl) throw new Error("Missing download link.");
    const completed = await store.finishExport(orgId, pending.id, asked, "ok");
    if (completed) return { ok: true, export: completed, downloadUrl };
  } catch {
    // An upload or commit can fail after reaching its destination. Never log storage errors or signed links.
  }

  // Only the caller that changed pending to failed may discard the file. A lost commit response
  // must not turn an already completed export into a broken link or give it a second outcome.
  const failed = await store.finishExport(orgId, pending.id, asked, "failed").catch(() => {
    console.error("export_audit_failed");
    return null;
  });
  if (failed) {
    try {
      if (key) await exportStorage.deleteMediaKeys([key]);
      await store.deleteFailedExport(orgId, pending.id);
    } catch {
      // Keep the hidden record for the workspace's file sweep if storage is unavailable.
      console.error("export_cleanup_failed");
    }
  }
  return input.scope === "batch_pack"
    ? fail(502, "pack_failed", "The pack could not be built. Try again.")
    : fail(502, "export_failed", "The export could not be made. Try again.");
}

export async function exportDownload(
  deps: ProductionDeps,
  orgId: string,
  exportId: string,
  linkSeconds: number,
  asked: ExportRequester,
): Promise<Result<{ downloadUrl: string; expiresInSeconds: number }>> {
  const exp = await deps.store.getExport(orgId, exportId);
  if (!exp) return fail(404, "export_not_found");
  let downloadUrl: string | undefined;
  if (exp.artifactKey && deps.exportStorage) {
    downloadUrl = await deps.exportStorage.presignDownload(exp.artifactKey, linkSeconds).catch(() => undefined);
  }
  // Never send a link without its Activity entry. A lost commit response is ambiguous, so do not
  // write a second, possibly contradictory outcome if recording the request throws.
  try {
    await deps.store.recordExportDownload(orgId, exportId, asked, downloadUrl ? "ok" : "failed");
  } catch {
    console.error("export_audit_failed");
    return fail(503, "export_audit_failed", "The link request could not be recorded. Try again.");
  }
  if (!exp.artifactKey) return fail(404, "export_not_found");
  if (!deps.exportStorage) return fail(503, "export_storage_not_configured");
  if (!downloadUrl) return fail(502, "download_failed", "The download link could not be made. Try again.");
  return { ok: true, downloadUrl, expiresInSeconds: linkSeconds };
}

/** Web research with the workspace's own Parallel key. The key never leaves the server. */
export async function research(
  deps: ProductionDeps,
  orgId: string,
  actorSub: string,
  query: string,
  maxResults: number,
): Promise<Result<{ response: Awaited<ReturnType<ParallelClient["search"]>> }>> {
  const apiKey = await deps.store.getDecryptedByokKey(orgId, "parallel");
  if (!apiKey) return fail(400, "byok_key_missing", "Configure a Parallel BYOK API key first.");
  // Record the request before spending credit. Keep the query and results out of Activity.
  await deps.store.recordResearchRequest(orgId, actorSub);
  try {
    return { ok: true, response: await deps.parallelClient.search(apiKey, query, maxResults) };
  } catch {
    return fail(502, "provider_error", "Parallel search request failed.");
  }
}
