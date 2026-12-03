import { randomUUID } from "node:crypto";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { DeleteObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { QaDefect } from "@papa/domain";
import { deriveQaStatus } from "@papa/domain";
import { createDataApiDb } from "./db/rls.js";
import { createFalClient, type FalClient } from "./providers/fal.js";
import { createAwsKmsVault } from "./security/kms-vault.js";
import { PgPapaStore, type PapaStore } from "./store/repository.js";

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

export async function processRenderMessage(
  deps: RenderWorkerDeps,
  msg: RenderQueueMessage,
  options?: { rethrowOnError?: boolean },
): Promise<void> {
  const claimed = await deps.store.claimRenderJob(msg.orgId, msg.jobId);
  if (!claimed) return;

  const record = await deps.store.getCreativeWithBatch(msg.orgId, msg.creativeId);
  if (!record) return;

  const falKey = await deps.store.getDecryptedByokKey(msg.orgId, "fal");
  if (!falKey) {
    await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "Missing fal.ai BYOK API key.");
    return;
  }

  const rawKey = `obj/${randomUUID()}.png`;
  const finalKey = `obj/${randomUUID()}.png`;
  try {
    const headlineNote =
      record.creative.treatment === "headline" && record.batch.headline
        ? ` Include clean, high-contrast editorial headline text: "${record.batch.headline}"${record.batch.subline ? ` with subline "${record.batch.subline}"` : ""}.`
        : "";
    const rendered = await deps.falClient.renderFourByFive(falKey, {
      prompt: `${record.batch.prompt}${headlineNote}`,
      stage: record.creative.stage,
    });
    const { bytes, contentType } = await deps.fetchImageBytes(rendered.imageUrl);
    await deps.uploadMedia(rawKey, bytes, contentType);

    await deps.invokePixels({ action: "verify_s3_4x5", key: rawKey });
    await deps.invokePixels({ action: "photo_finish_s3", key: rawKey, output_key: finalKey });
    if (deps.deleteMedia) {
      await deps.deleteMedia(rawKey).catch(() => {});
    }

    const defects: QaDefect[] = [];
    if (record.creative.treatment === "headline") {
      const contrast = await deps.invokePixels({
        action: "check_headline_contrast",
        key: finalKey,
        zone: "top",
      });
      if (contrast.passes_lc40 !== true) {
        const lc = typeof contrast.apca_lc === "number" ? contrast.apca_lc : 0;
        defects.push({
          code: "APCA_LOW_CONTRAST",
          severity: "critical",
          message: `Headline APCA contrast Lc ${lc.toFixed(1)} is below the required 40.0 minimum.`,
        });
      }
    }

    const productLockRef = await deps.store.getProductLockReference(msg.orgId, record.batch.productId);
    if (productLockRef) {
      const lockCheck = await deps.invokePixels({
        action: "check_product_lock_s3",
        key: finalKey,
        reference_key: productLockRef.mediaKey,
      });
      if (lockCheck.passes_product_lock !== true) {
        defects.push({
          code: "PRODUCT_LOCK_MISMATCH",
          severity: "critical",
          message: `Rendered creative failed deterministic product-lock proportion check against "${productLockRef.label}".`,
        });
      }
    }

    await deps.store.completeRenderJob(
      msg.orgId,
      msg.jobId,
      msg.creativeId,
      finalKey,
      defects,
      deriveQaStatus(defects),
    );
    // A new render replaces the image, so the old object must not stay in storage.
    const previousKey = record.creative.mediaKey;
    if (deps.deleteMedia && previousKey && previousKey !== finalKey) {
      await deps.deleteMedia(previousKey).catch(() => {});
    }
  } catch (err) {
    if (deps.deleteMedia) {
      await Promise.all([rawKey, finalKey].map((key) => deps.deleteMedia!(key).catch(() => {})));
    }
    await deps.store.failRenderJob(msg.orgId, msg.jobId, msg.creativeId, "Creative render pipeline failed.");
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
