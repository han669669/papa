import { randomUUID } from "node:crypto";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { deriveQaStatus, QaDefectSchema, type QaDefect } from "@papa/domain";
import { createDataApiDb } from "./db/rls.js";
import { createFalClient, FalKeyRefusedError, type FalClient } from "./providers/fal.js";
import { buildDraftPrompt, buildFinalPrompt, sceneKey } from "./recipe/house.js";
import { createAwsKmsVault } from "./security/kms-vault.js";
import { briefOf, finalIsOfCurrentDraft, PgPapaStore, type PapaStore } from "./store/repository.js";

const MAX_IMAGE_BYTES = 12_000_000;

export interface RenderQueueMessage {
  orgId: string;
  jobId: string;
  creativeId: string;
}

export interface RenderWorkerDeps {
  store: PapaStore;
  falClient: FalClient;
  uploadMedia(key: string, body: Uint8Array, contentType: string): Promise<void>;
  deleteMedia?(key: string): Promise<void>;
  readMedia(key: string): Promise<{ bytes: Uint8Array; contentType: string }>;
  invokePixels(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  fetchImageBytes(url: string): Promise<{ bytes: Uint8Array; contentType: string }>;
  /** The clock, in milliseconds. Tests set it. */
  now?(): number;
}

async function defaultFetchImageBytes(url: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") {
    throw new Error("Render image URL must use HTTPS.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`Image download failed (${res.status}).`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`Image size ${buf.byteLength} exceeds safe limit.`);
    }
    const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
    return { bytes: buf, contentType };
  } finally {
    clearTimeout(timer);
  }
}

/** The product's name for the prompt. Customer text, so it only names the product and adds no instruction of its own. */
async function productName(deps: RenderWorkerDeps, orgId: string, brandId: string, productId: string): Promise<string> {
  const found = (await deps.store.listProducts(orgId, brandId)).find((p) => p.id === productId);
  return found?.name.replace(/\s+/g, " ").trim() || "the product in the photo";
}

/** Renders of one ad, at most, when its real label cannot be found or still differs after the label lock. */
const LABEL_ATTEMPTS = 2;
/**
 * The worker has 240 seconds. A second render starts only when the first try took less than this, so the second
 * try, the finish, the words and the checks still fit. Otherwise the first try's defect stands and the ad fails.
 */
const SECOND_TRY_BEFORE_MS = 90_000;

export async function processRenderMessage(
  deps: RenderWorkerDeps,
  msg: RenderQueueMessage,
  options?: { rethrowOnError?: boolean },
): Promise<void> {
  const claimed = await deps.store.claimRenderJob(msg.orgId, msg.jobId);
  if (!claimed) return;

  const rawKey = `obj/${randomUUID()}.png`;
  const finishedKey = `obj/${randomUUID()}.png`;
  const finalKey = `obj/${randomUUID()}.png`;
  const labelKey = `obj/${randomUUID()}.png`;
  // Every step after the claim is inside this block. An error outside it would leave the job "running".
  try {
    const record = await deps.store.getCreativeWithBatch(msg.orgId, msg.creativeId);
    if (!record) {
      await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "The ad was removed before its image was made.");
      return;
    }

    // Read now: the store may hand back the same record after the job completes, with the new image on it.
    const replacedKey = record.creative.mediaKey;

    const falKey = await deps.store.getDecryptedByokKey(msg.orgId, "fal");
    if (!falKey) {
      await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "Missing fal.ai BYOK API key.");
      return;
    }

    // The scene model must work from the real product. No photograph, no render.
    const productLockRef = await deps.store.getProductLockReference(msg.orgId, record.batch.productId);
    if (!productLockRef?.mediaKey) {
      await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "Add and verify a product photo first.");
      return;
    }

    const isHeadline = record.creative.treatment === "headline";
    // A final is made from its own draft, the one a person approved: from its scene image, and with its words.
    // A final from before finals named their draft has none on record: the approved draft of the brief is used.
    const { sourceDraftId } = record.creative;
    const approvedDraft =
      record.creative.stage === "final"
        ? (await deps.store.listCreatives(msg.orgId, record.batch.id)).find((c) =>
            sourceDraftId ? c.id === sourceDraftId : c.stage === "draft" && c.approvalState === "approved" && c.mediaKey,
          )
        : undefined;
    // The ad's own revised scene and words, from its refinement round, come before the brief.
    const brief = briefOf(approvedDraft ?? record.creative, record.batch);
    if (isHeadline) {
      // Ask before the paid call: a headline the font cannot draw or fit would waste the scene.
      const copy = await deps.invokePixels({
        action: "check_copy",
        headline: brief.headline,
        ...(brief.subline ? { subline: brief.subline } : {}),
      });
      if (copy.placeable !== true) {
        await deps.store.failRenderJob(
          msg.orgId,
          msg.jobId,
          msg.creativeId,
          "The headline has a character or a word that cannot be placed. Change it, then make the image again.",
        );
        return;
      }
    }
    // House recipe (a11-adgen creative-playbook §7.1): a draft starts from the product photo; a final starts from
    // the scene of the draft a person approved, and keeps it. A draft made before scenes were kept has none:
    // its final starts from the product photo with the draft prompt, as before.
    const draftPrompt = buildDraftPrompt({
      treatment: record.creative.treatment,
      look: brief.look,
      productName: await productName(deps, msg.orgId, record.batch.brandId, record.batch.productId),
      scene: brief.scene,
      copy: isHeadline ? [brief.headline, brief.subline] : [],
    });
    let reference = await deps.readMedia(productLockRef.mediaKey);
    let prompt = draftPrompt;
    if (record.creative.stage === "final") {
      const scene = approvedDraft ? await deps.readMedia(sceneKey(approvedDraft.id)).catch(() => null) : null;
      // Asked again after the scene is read, and before the paid call: a draft that changed since the final
      // was queued no longer shows the image a person approved.
      if (sourceDraftId) {
        const draftNow = (await deps.store.listCreatives(msg.orgId, record.batch.id)).find((c) => c.id === sourceDraftId);
        if (!finalIsOfCurrentDraft(record.creative, draftNow)) {
          await deps.store.failRenderJob(
            msg.orgId,
            msg.jobId,
            msg.creativeId,
            "The draft of this final has changed. Make a new final from the draft.",
          );
          return;
        }
      }
      if (scene) {
        reference = scene;
        prompt = buildFinalPrompt({ treatment: record.creative.treatment, look: brief.look });
      }
    }
    // The model redraws small print, so the real label goes back by code (tools/label_lock.py). A scene whose
    // label cannot be found, or whose print or shape still differs after the lock, is made once more before anyone
    // sees it (owner, 11-12-2026: "Hide it and make it again"); if it fails again, the ad shows as failed with the reason.
    let bytes: Uint8Array = new Uint8Array();
    let contentType = "image/png";
    let label: Record<string, unknown> = {};
    const clock = deps.now ?? Date.now;
    const triesStarted = clock();
    for (let attempt = 1; attempt <= LABEL_ATTEMPTS; attempt += 1) {
      const rendered = await deps.falClient.renderFourByFive(falKey, {
        prompt,
        stage: record.creative.stage,
        productImage: `data:${reference.contentType};base64,${Buffer.from(reference.bytes).toString("base64")}`,
      });
      ({ bytes, contentType } = await deps.fetchImageBytes(rendered.imageUrl));
      await deps.uploadMedia(rawKey, bytes, contentType);
      await deps.invokePixels({ action: "verify_s3_4x5", key: rawKey });
      label = await deps.invokePixels({
        action: "label_lock_s3",
        key: rawKey,
        reference_key: productLockRef.mediaKey,
        output_key: labelKey,
      });
      if (label.label !== "not_found" && label.label !== "mismatch") break;
      if (clock() - triesStarted > SECOND_TRY_BEFORE_MS) break;
    }
    await deps.invokePixels({ action: "photo_finish_s3", key: labelKey, output_key: finishedKey });

    // Copy and logo are placed by code. The model never draws them.
    // This product's logo first, then a brand-wide logo. Never another product's logo: the ad gets none
    // and a LOGO_MISSING warning instead.
    const logos = (await deps.store.listVisualReferences(msg.orgId, record.batch.brandId)).filter(
      (ref) => ref.kind === "logo" && ref.status === "verified" && ref.mediaKey,
    );
    const logoRef =
      logos.find((ref) => ref.productId === record.batch.productId) ??
      logos.find((ref) => !ref.productId);
    const fontFamily = isHeadline
      ? ((await deps.store.listBrands(msg.orgId)).find((b) => b.id === record.batch.brandId)?.fontFamily ?? null)
      : null;
    const composed = await deps.invokePixels({
      action: "compose_s3",
      key: finishedKey,
      output_key: finalKey,
      ...(isHeadline ? { headline: brief.headline, subline: brief.subline || undefined } : {}),
      ...(fontFamily ? { font_family: fontFamily } : {}),
      ...(logoRef?.mediaKey ? { logo_key: logoRef.mediaKey } : {}),
    });

    // The pixel step (tools/headline.py) refuses words it cannot set cleanly: low contrast, a hard edge through them,
    // no fit. Each refusal comes back as a defect. A critical one blocks the final.
    const defects: QaDefect[] = (Array.isArray(composed.defects) ? composed.defects : []).flatMap((d) => {
      const parsed = QaDefectSchema.safeParse(d);
      return parsed.success ? [parsed.data] : [];
    });
    if (isHeadline && composed.copy_exact !== true && !defects.some((d) => d.severity === "critical")) {
      defects.push({ code: "COPY_MISMATCH", severity: "critical", message: "The text on the ad does not match your words." });
    }
    if (label.label === "not_found") {
      defects.push({
        code: "LABEL_NOT_VERIFIED",
        severity: "critical",
        message: `Papa could not find the real label of "${productLockRef.label}" in this scene, so its print is not verified. Make the image again.`,
      });
    }
    if (label.label === "none") {
      // Too little print on the product photo to find in a scene: a plain product, or a label too small to check.
      defects.push({
        code: "LABEL_UNCHECKED",
        severity: "warning",
        message: `The photo of "${productLockRef.label}" has too little print for Papa to check its label. If it has a label, check it at full size.`,
      });
    }
    if (label.label === "mismatch") {
      const printMatch = typeof label.print_match_after === "number" ? Math.round(label.print_match_after * 100) : null;
      const shape = typeof label.shape_change === "number" ? Math.round(label.shape_change * 1000) / 10 : null;
      const tile = typeof label.worst_tile === "number" ? Math.round(label.worst_tile * 100) : null;
      defects.push({
        code: "LABEL_MISMATCH",
        severity: "critical",
        message: `The label or shape of "${productLockRef.label}" still differs from its photo after Papa put the real print back (print match ${printMatch ?? "?"}%, weakest part ${tile ?? "?"}%, shape ${shape ?? "?"}%). Make the image again.`,
      });
    }
    if (!logoRef) {
      defects.push({ code: "LOGO_MISSING", severity: "warning", message: "No verified logo is saved for this brand, so none was placed." });
    }

    {
      const lockCheck = await deps.invokePixels({
        action: "check_product_lock_s3",
        // The scene before copy and logo: placed text must not count as part of the product.
        key: finishedKey,
        reference_key: productLockRef.mediaKey,
      });
      if (lockCheck.passes_product_lock !== true && lockCheck.measured === false) {
        // A staged scene: the surface and the props run out of the picture, so code cannot tell the product from them.
        defects.push({
          code: "PRODUCT_LOCK_UNMEASURED",
          severity: "warning",
          message: `Papa could not measure the product's shape in this scene. Check it against "${productLockRef.label}" at full size.`,
        });
      } else if (lockCheck.passes_product_lock !== true) {
        defects.push({
          code: "PRODUCT_LOCK_MISMATCH",
          severity: "critical",
          message: `Rendered creative failed deterministic product-lock proportion check against "${productLockRef.label}".`,
        });
      }
    }

    if (record.creative.stage === "draft") {
      // The scene with the real label, before the finish, the words and the logo: the final starts from it.
      const locked = await deps.readMedia(labelKey);
      await deps.uploadMedia(sceneKey(record.creative.id), locked.bytes, locked.contentType);
    }
    if (deps.deleteMedia) {
      await Promise.all([rawKey, labelKey, finishedKey].map((key) => deps.deleteMedia!(key).catch(() => {})));
    }
    const { previousMediaKey: keptKey } = await deps.store.completeRenderJob(
      msg.orgId,
      msg.jobId,
      msg.creativeId,
      finalKey,
      defects,
      deriveQaStatus(defects),
    );
    // A new render replaces the image, so the old object must not stay in storage.
    // The image from before a refinement round is the one exception: it is kept to compare.
    // keptKey comes from the step that completed the job, so a round that started meanwhile keeps its Before.
    if (deps.deleteMedia && replacedKey && replacedKey !== finalKey && replacedKey !== keptKey) {
      await deps.deleteMedia(replacedKey).catch(() => {});
    }
  } catch (err) {
    if (deps.deleteMedia) {
      await Promise.all([rawKey, labelKey, finishedKey, finalKey].map((key) => deps.deleteMedia!(key).catch(() => {})));
    }
    await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "Creative render pipeline failed.");
    // A key that fal.ai refuses is the workspace's to put right. The job is marked failed above; the run does not
    // fail, so no alarm calls the operator for it.
    if (err instanceof FalKeyRefusedError) {
      console.log("fal_key_refused");
      return;
    }
    if (options?.rethrowOnError) {
      throw err;
    }
  }
}

export async function handler(event: {
  Records?: Array<{ body?: string }>;
  orgId?: string;
  jobId?: string;
  creativeId?: string;
}): Promise<{ ok: true }> {
  const region = process.env.AWS_REGION ?? "ap-southeast-2";
  const dbClusterArn = process.env.DB_CLUSTER_ARN;
  const dbSecretArn = process.env.DB_SECRET_ARN;
  const dbName = process.env.DB_NAME ?? "papa";
  const byokKmsKeyArn = process.env.BYOK_KMS_KEY_ARN;
  const mediaBucket = process.env.MEDIA_BUCKET;
  const pixelFunctionName = process.env.PIXEL_FUNCTION_NAME;
  if (!dbClusterArn || !dbSecretArn || !byokKmsKeyArn || !mediaBucket || !pixelFunctionName) {
    throw new Error("Render worker environment is incomplete.");
  }

  const s3 = new S3Client({ region });
  const lambda = new LambdaClient({ region });
  const deps: RenderWorkerDeps = {
    store: new PgPapaStore(
      createDataApiDb({ resourceArn: dbClusterArn, secretArn: dbSecretArn, database: dbName, region }),
      createAwsKmsVault({ keyArn: byokKmsKeyArn, region }),
    ),
    falClient: createFalClient(),
    fetchImageBytes: defaultFetchImageBytes,
    async uploadMedia(key, body, contentType) {
      await s3.send(
        new PutObjectCommand({
          Bucket: mediaBucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ServerSideEncryption: "aws:kms",
          SSEKMSKeyId: byokKmsKeyArn,
        }),
      );
    },
    async readMedia(key) {
      const out = await s3.send(new GetObjectCommand({ Bucket: mediaBucket, Key: key }));
      if (!out.Body) throw new Error("Media object is empty.");
      // The length is known before the body is read, so an oversized object is never buffered.
      if (out.ContentLength === undefined || out.ContentLength > MAX_IMAGE_BYTES) {
        throw new Error("Product photo is too large.");
      }
      return { bytes: await out.Body.transformToByteArray(), contentType: out.ContentType ?? "image/png" };
    },
    async deleteMedia(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: mediaBucket, Key: key }));
    },
    async invokePixels(payload) {
      const out = await lambda.send(
        new InvokeCommand({
          FunctionName: pixelFunctionName,
          Payload: new TextEncoder().encode(JSON.stringify(payload)),
        }),
      );
      if (out.FunctionError) throw new Error("Pixel Lambda execution failed.");
      const decoded = out.Payload ? new TextDecoder().decode(out.Payload) : "{}";
      return JSON.parse(decoded) as Record<string, unknown>;
    },
  };

  if (event.orgId && event.jobId && event.creativeId) {
    await processRenderMessage(
      deps,
      {
        orgId: event.orgId,
        jobId: event.jobId,
        creativeId: event.creativeId,
      },
      { rethrowOnError: true },
    );
    return { ok: true };
  }

  for (const rec of event.Records ?? []) {
    if (!rec.body) continue;
    const msg = JSON.parse(rec.body) as RenderQueueMessage;
    await processRenderMessage(deps, msg);
  }
  return { ok: true };
}
