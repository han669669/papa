import { randomUUID } from "node:crypto";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { ACCENT_COLOUR_MISSING, COPY_EXCLUDED, copyForReview, copyIsExcluded, deriveQaStatus, matchingAccentWord, QaDefectSchema, type QaDefect } from "@papa/domain";
import { createDataApiDb } from "./db/rls.js";
import { createFalClient, FalContentRefusedError, FalKeyRefusedError, type FalClient } from "./providers/fal.js";
import { buildDraftPrompt, RENDER_SYSTEM_PROMPT } from "./recipe/house.js";
import { createAwsKmsVault } from "./security/kms-vault.js";
import { briefOf, copyOf, finalIsOfCurrentDraft, PgPapaStore, RenderRefusedError, sourceForFinal, type PapaStore } from "./store/repository.js";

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

/** The product's name and label lines for the prompt. Customer text, so it only names the product and its print. */
async function productText(deps: RenderWorkerDeps, orgId: string, brandId: string, productId: string): Promise<{ productName: string; labelText: string | null }> {
  const found = (await deps.store.listProducts(orgId, brandId)).find((p) => p.id === productId);
  return { productName: found?.name.replace(/\s+/g, " ").trim() || "the product in the photo", labelText: found?.labelText ?? null };
}

/** Renders made for one draft at most: the first, and one more when Papa reads wrong words on its label. */
const LABEL_ATTEMPTS = 2;
/**
 * A render at fal.ai can take up to 150 s and the worker has 240 s in all. A second render for a wrong label starts
 * only when the first one finished within this time, so the finish, the words and the checks still fit.
 */
export const SECOND_RENDER_BEFORE_MS = 90_000;

/** Whether a wrong label may be rendered once more, measured from the first render's start. */
export function mayRenderAgain(startedAt: number, now: number): boolean {
  return now - startedAt <= SECOND_RENDER_BEFORE_MS;
}

/** Words of the label read result, cut to the normalised letters Papa compares (tools/label_read.py). */
function wordPairs(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .slice(0, 4)
    .flatMap((pair) => (Array.isArray(pair) && pair.length === 2 ? [`"${String(pair[1]).slice(0, 24)}" for "${String(pair[0]).slice(0, 24)}"`] : []))
    .join(", ");
}

/**
 * What the label read means for the draft (docs/plans/2026-12-05-engine-port.md, Nano Banana 3 port, step 4).
 * Wrong words after the second render are critical. A label Papa could not read in full, or could not check,
 * is a warning: a person checks it at full size.
 */
export function labelDefects(
  labelText: string | null,
  label: Record<string, unknown> | null,
  photoLabel: string,
  renders: number = LABEL_ATTEMPTS,
): QaDefect[] {
  return labelVerdict(labelText, label, photoLabel, renders).map((d) => ({ ...d, message: d.message.slice(0, 300) }));
}

function labelVerdict(labelText: string | null, label: Record<string, unknown> | null, photoLabel: string, renders: number): QaDefect[] {
  const byEye = `Check every word on "${photoLabel}" against its photo at full size.`;
  if (!labelText) {
    return [{ code: "LABEL_UNCHECKED", severity: "warning", message: `No label words are saved on this product, so Papa could not read the label. ${byEye}` }];
  }
  if (!label || label.ok !== true) {
    return [{ code: "LABEL_UNCHECKED", severity: "warning", message: `Papa could not read the label this time. ${byEye}` }];
  }
  const read = Number(label.read) || 0;
  const total = Number(label.total) || 0;
  switch (label.verdict) {
    case "pass":
      return [];
    case "mismatch": {
      const pairs = wordPairs(label.respelled) || wordPairs(label.at_end);
      return [
        {
          code: "LABEL_TEXT_MISMATCH",
          severity: "critical",
          message: `The label has wrong words after ${renders === 1 ? "1 render (no time for a second)" : `${renders} renders`}${pairs ? `: Papa read ${pairs}` : ""}.`,
        },
      ];
    }
    case "too_few":
      return [
        {
          code: "LABEL_UNCHECKED",
          severity: "warning",
          message: `The saved label words are too few to check: Papa needs 3 words of 4 letters or more. ${byEye}`,
        },
      ];
    default:
      return [{ code: "LABEL_PARTLY_READ", severity: "warning", message: `Papa read ${read} of ${total} label words. ${byEye}` }];
  }
}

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
  // Every step after the claim is inside this block. An error outside it would leave the job "running".
  try {
    const record = await deps.store.getCreativeWithBatch(msg.orgId, msg.creativeId);
    if (!record) {
      await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "The ad was removed before its image was made.");
      return;
    }

    // Read now: the store may hand back the same record after the job completes, with the new image on it.
    const replacedKey = record.creative.mediaKey;

    // The picked draft is the final (owner, 12-12-2026): the final keeps the exact image a person approved, with
    // its checks, so it needs no new render and no new charge.
    if (record.creative.stage === "final") {
      const drafts = await deps.store.listCreatives(msg.orgId, record.batch.id);
      const { sourceDraftId } = record.creative;
      const draft = sourceForFinal(record.creative, drafts);
      if (sourceDraftId && !finalIsOfCurrentDraft(record.creative, draft)) {
        await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "The draft of this final has changed. Make a new final from the draft.");
        return;
      }
      if (!draft?.mediaKey) {
        await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "The draft of this final has no image. Make the draft's image first.");
        return;
      }
      const placedCopy = draft.treatment === "headline" ? copyOf(draft, record.batch) : undefined;
      if (placedCopy && copyIsExcluded(record.brand.excludedPhrases, placedCopy.headline, placedCopy.subline)) {
        await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, COPY_EXCLUDED);
        return;
      }
      const image = await deps.readMedia(draft.mediaKey);
      await deps.uploadMedia(finalKey, image.bytes, image.contentType);
      const { previousMediaKey: keptKey } = await deps.store.completeRenderJob(
        msg.orgId,
        msg.jobId,
        msg.creativeId,
        finalKey,
        draft.qaDefects,
        deriveQaStatus(draft.qaDefects),
        placedCopy ? { brandId: record.batch.brandId, copy: placedCopy } : undefined,
      );
      if (deps.deleteMedia && replacedKey && replacedKey !== finalKey && replacedKey !== keptKey) {
        await deps.deleteMedia(replacedKey).catch(() => {});
      }
      return;
    }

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
    // The ad's own revised scene and words, from its refinement round, come before the brief.
    const brief = briefOf(record.creative, record.batch);
    const { ideaHeadlineCase, ideaSublineCase, ideaAccentWord, ideaAccentColour } = record.creative;
    const words = copyForReview(brief, ideaHeadlineCase, ideaSublineCase);
    // A refinement can remove the accented word. Never colour a replacement by position.
    const accent = ideaAccentWord && matchingAccentWord(words.headline, ideaAccentWord);
    if (isHeadline) {
      // The brand can change while this job waits in the queue.
      if (copyIsExcluded(record.brand.excludedPhrases, words.headline, words.subline)) {
        await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, COPY_EXCLUDED);
        return;
      }
      if (accent && !ideaAccentColour) {
        await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, ACCENT_COLOUR_MISSING);
        return;
      }
      // Ask before the paid call: a headline the font cannot draw or fit would waste the scene.
      const copy = await deps.invokePixels({
        action: "check_copy",
        headline: words.headline,
        ...(words.subline ? { subline: words.subline } : {}),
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
    // House recipe: a draft starts from the verified product photo, which the model is asked to copy exactly.
    const product = await productText(deps, msg.orgId, record.batch.brandId, record.batch.productId);
    const prompt = buildDraftPrompt({
      treatment: record.creative.treatment,
      look: brief.look,
      ...product,
      scene: brief.scene,
      copy: isHeadline ? [brief.headline, brief.subline] : [],
    });
    const reference = await deps.readMedia(productLockRef.mediaKey);
    const productImage = `data:${reference.contentType};base64,${Buffer.from(reference.bytes).toString("base64")}`;
    // The model draws the product from the photo; Papa never pastes or repairs it (owner, 12-12-2026). Papa reads the
    // label's words by code. A label with wrong words is made once more, then fails (owner: "Hide it and make it again").
    let label: Record<string, unknown> | null = null;
    let renders = 0;
    const rendersStarted = Date.now();
    for (let attempt = 1; attempt <= LABEL_ATTEMPTS; attempt += 1) {
      renders = attempt;
      const rendered = await deps.falClient.renderFourByFive(falKey, {
        prompt,
        systemPrompt: RENDER_SYSTEM_PROMPT,
        stage: record.creative.stage,
        productImage,
      });
      const { bytes, contentType } = await deps.fetchImageBytes(rendered.imageUrl);
      await deps.uploadMedia(rawKey, bytes, contentType);
      await deps.invokePixels({ action: "verify_s3_4x5", key: rawKey });
      await deps.invokePixels({ action: "photo_finish_s3", key: rawKey, output_key: finishedKey });
      if (!product.labelText) break;
      label = await deps.invokePixels({ action: "read_label_s3", key: finishedKey, label_text: product.labelText });
      if (label.verdict !== "mismatch") break;
      if (!mayRenderAgain(rendersStarted, Date.now())) break;
    }

    // The brand can change during a slow image call. Check again before placing copy or a saved logo.
    const latest = await deps.store.getCreativeWithBatch(msg.orgId, msg.creativeId);
    if (!latest) throw new RenderRefusedError("The ad was removed during rendering.");
    if (isHeadline && copyIsExcluded(latest.brand.excludedPhrases, words.headline, words.subline)) {
      throw new RenderRefusedError(COPY_EXCLUDED);
    }
    const { noLogo } = latest.brand;
    const logos = noLogo ? [] : (await deps.store.listVisualReferences(msg.orgId, record.batch.brandId)).filter(
      (ref) => ref.kind === "logo" && ref.status === "verified" && ref.mediaKey,
    );
    const logoRef =
      logos.find((ref) => ref.productId === record.batch.productId) ??
      logos.find((ref) => !ref.productId);
    const fontFamily = isHeadline ? latest.brand.fontFamily : null;
    const composed = await deps.invokePixels({
      action: "compose_s3",
      key: finishedKey,
      output_key: finalKey,
      ...(isHeadline ? {
        headline: brief.headline, subline: brief.subline || undefined,
        headline_case: ideaHeadlineCase ?? "auto", subline_case: ideaSublineCase ?? "auto",
        ...(accent ? { accent_word: ideaAccentWord, accent_colour: ideaAccentColour } : {}),
      } : {}),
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
    defects.push(...labelDefects(product.labelText, label, productLockRef.label, renders));
    if (!noLogo && !logoRef) {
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

    if (deps.deleteMedia) {
      await Promise.all([rawKey, finishedKey].map((key) => deps.deleteMedia!(key).catch(() => {})));
    }
    const { previousMediaKey: keptKey } = await deps.store.completeRenderJob(
      msg.orgId,
      msg.jobId,
      msg.creativeId,
      finalKey,
      defects,
      deriveQaStatus(defects),
      { brandId: record.batch.brandId, noLogo, copy: isHeadline ? words : undefined },
    );
    // A new render replaces the image, so the old object must not stay in storage.
    // The image from before a refinement round is the one exception: it is kept to compare.
    // keptKey comes from the step that completed the job, so a round that started meanwhile keeps its Before.
    if (deps.deleteMedia && replacedKey && replacedKey !== finalKey && replacedKey !== keptKey) {
      await deps.deleteMedia(replacedKey).catch(() => {});
    }
  } catch (err) {
    if (deps.deleteMedia) {
      await Promise.all([rawKey, finishedKey, finalKey].map((key) => deps.deleteMedia!(key).catch(() => {})));
    }
    if (err instanceof RenderRefusedError) {
      await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, err.message);
      return;
    }
    const reason =
      err instanceof FalContentRefusedError
        ? "The image model's content check refused this render, most often for a word in the scene. Reword the scene, then make the image again. If every scene is refused, check the product photo."
        : "Creative render pipeline failed.";
    await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, reason);
    // A key that fal.ai refuses is the workspace's to put right. The job is marked failed above; the run does not
    // fail, so no alarm calls the operator for it.
    if (err instanceof FalKeyRefusedError) {
      console.log("fal_key_refused");
      return;
    }
    // A refused brief is the writer's to reword, like a refused key: no alarm for the operator.
    if (err instanceof FalContentRefusedError) {
      console.log("fal_content_refused");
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
