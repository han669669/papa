import { Sha256 } from "@aws-crypto/sha256-js";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";
import { createDataApiDb } from "./db/rls.js";
import { createAwsKmsVault } from "./security/kms-vault.js";
import { PgPapaStore, type PapaStore, type SearchOutboxRecord } from "./store/repository.js";

const MAX_ATTEMPTS = 5;

export interface SearchIndexSink {
  upsertDocument(index: string, docId: string, body: Record<string, unknown>): Promise<void>;
  deleteDocument(index: string, docId: string): Promise<void>;
  deleteOrgDocuments?(index: string, orgId: string): Promise<void>;
}

export interface SearchIndexerDeps {
  store: PapaStore;
  sink: SearchIndexSink;
  indexName?: string;
}

export interface SearchOutboxMessage {
  orgId: string;
  outboxId?: string;
  purgeOrg?: boolean;
}

/**
 * Deterministic, tenant-scoped document ID preventing cross-tenant overwrites.
 */
export function buildSearchDocId(rec: Pick<SearchOutboxRecord, "orgId" | "entityType" | "entityId">): string {
  return `${rec.orgId}:${rec.entityType}:${rec.entityId}`;
}

/**
 * Strips any accidental credential-like keys so OpenSearch stays strictly privacy-minimised.
 */
export function sanitizeSearchDocument(rec: SearchOutboxRecord): Record<string, unknown> {
  const safe: Record<string, unknown> = {
    org_id: rec.orgId,
    entity_type: rec.entityType,
    entity_id: rec.entityId,
    updated_at: rec.createdAt,
  };
  for (const [k, v] of Object.entries(rec.payload)) {
    if (/key|secret|token|password|credential/i.test(k)) continue;
    safe[k] = v;
  }
  return safe;
}

/**
 * SigV4-signed OpenSearch Serverless (`aoss`) HTTP sink for upsert and delete propagation.
 */
export function createOpenSearchSink(endpoint: string, region: string): SearchIndexSink {
  const baseUrl = new URL(endpoint);
  const signer = new SignatureV4({
    credentials: defaultProvider(),
    region,
    service: "aoss",
    sha256: Sha256,
  });

  async function signedRequest(
    method: "PUT" | "POST" | "DELETE",
    path: string,
    body?: string,
    contentType = "application/json",
  ): Promise<Response> {
    const req = {
      method,
      protocol: baseUrl.protocol,
      hostname: baseUrl.hostname,
      port: baseUrl.port ? Number(baseUrl.port) : undefined,
      path,
      headers: {
        host: baseUrl.host,
        ...(body ? { "content-type": contentType } : {}),
      },
      body,
    };
    const signed = await signer.sign(req);
    const res = await fetch(`${baseUrl.origin}${path}`, {
      method,
      headers: signed.headers as Record<string, string>,
      body,
    });
    if (!res.ok && !(method === "DELETE" && res.status === 404)) {
      throw new Error(`OpenSearch ${method} ${path} failed with HTTP ${res.status}`);
    }
    return res;
  }

  return {
    async upsertDocument(index, docId, body) {
      await signedRequest(
        "PUT",
        `/${encodeURIComponent(index)}/_doc/${encodeURIComponent(docId)}`,
        JSON.stringify(body),
      );
    },
    async deleteDocument(index, docId) {
      await signedRequest("DELETE", `/${encodeURIComponent(index)}/_doc/${encodeURIComponent(docId)}`);
    },
    async deleteOrgDocuments(index, orgId) {
      // OpenSearch Serverless does not support _delete_by_query; search IDs and bulk-delete instead.
      const encodedIndex = encodeURIComponent(index);
      for (let page = 0; page <= 20; page += 1) {
        const res = await signedRequest(
          "POST",
          `/${encodedIndex}/_search`,
          JSON.stringify({
            size: 100,
            _source: false,
            query: {
              bool: {
                should: [{ term: { "org_id.keyword": orgId } }, { term: { org_id: orgId } }],
                minimum_should_match: 1,
              },
            },
          }),
        );
        const data = (await res.json()) as {
          hits?: { hits?: Array<{ _id?: string }> };
        };
        const ids = (data.hits?.hits ?? [])
          .map((h) => h._id)
          .filter((id): id is string => typeof id === "string" && id.length > 0);
        if (ids.length === 0) return;
        if (page === 20) {
          throw new Error("OpenSearch org purge hit page limit before clearing all documents");
        }
        const ndjson = ids
          .map((id) => JSON.stringify({ delete: { _index: index, _id: id } }))
          .join("\n") + "\n";
        const bulkRes = await signedRequest("POST", "/_bulk", ndjson, "application/x-ndjson");
        const bulkData = (await bulkRes.json()) as {
          errors?: boolean;
          items?: Array<{ delete?: { status?: number } }>;
        };
        if (bulkData.errors) {
          const failed = (bulkData.items ?? []).filter((item) => {
            const status = item.delete?.status ?? 500;
            return status >= 400 && status !== 404;
          });
          if (failed.length > 0) {
            throw new Error(`OpenSearch bulk delete had ${failed.length} failed item(s)`);
          }
        }
        if (ids.length < 100) return;
      }
    },
  };
}

/**
 * Drains pending search_outbox entries for an organisation with idempotent indexing,
 * deletion propagation, retry tracking, and dead-letter transition.
 */
export async function processSearchOutboxForOrg(
  deps: SearchIndexerDeps,
  orgId: string,
): Promise<{ indexed: number; failed: number; deadLettered: number }> {
  const indexName = deps.indexName ?? "papa-workspace-v1";
  let indexed = 0;
  let failed = 0;
  let deadLettered = 0;

  for (let page = 0; page < 10; page += 1) {
    const pending = await deps.store.listPendingSearchOutbox(orgId, 50);
    if (pending.length === 0) break;
    let pageProgressed = 0;

    for (const rec of pending) {
      const docId = buildSearchDocId(rec);
      try {
        if (rec.operation === "delete") {
          await deps.sink.deleteDocument(indexName, docId);
        } else {
          await deps.sink.upsertDocument(indexName, docId, sanitizeSearchDocument(rec));
        }
        await deps.store.markSearchOutboxStatus(orgId, rec.id, "indexed", null);
        indexed += 1;
        pageProgressed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : "OpenSearch indexing failed.";
        const nextAttempts = rec.attempts + 1;
        if (nextAttempts >= MAX_ATTEMPTS) {
          await deps.store.markSearchOutboxStatus(orgId, rec.id, "dead_letter", msg);
          deadLettered += 1;
          pageProgressed += 1;
        } else {
          await deps.store.markSearchOutboxStatus(orgId, rec.id, "failed", msg);
          failed += 1;
        }
      }
    }

    if (pending.length < 50 || pageProgressed === 0) break;
  }

  return { indexed, failed, deadLettered };
}

function createNoopSink(): SearchIndexSink {
  return {
    async upsertDocument() {},
    async deleteDocument() {},
  };
}

export async function handler(event: {
  Records?: Array<{ body?: string }>;
  orgId?: string;
}): Promise<{ processed: number }> {
  const region = process.env.AWS_REGION ?? "ap-southeast-2";
  const dbClusterArn = process.env.DB_CLUSTER_ARN;
  const dbSecretArn = process.env.DB_SECRET_ARN;
  const dbName = process.env.DB_NAME ?? "papa";
  const byokKmsKeyArn = process.env.BYOK_KMS_KEY_ARN;
  if (!dbClusterArn || !dbSecretArn || !byokKmsKeyArn) {
    throw new Error("Search indexer environment is incomplete.");
  }

  const store = new PgPapaStore(
    createDataApiDb({ resourceArn: dbClusterArn, secretArn: dbSecretArn, database: dbName, region }),
    createAwsKmsVault({ keyArn: byokKmsKeyArn, region }),
  );
  const openSearchEndpoint = process.env.OPENSEARCH_ENDPOINT;
  const deps: SearchIndexerDeps = {
    store,
    sink: openSearchEndpoint ? createOpenSearchSink(openSearchEndpoint, region) : createNoopSink(),
    indexName: process.env.OPENSEARCH_INDEX ?? "papa-workspace-v1",
  };

  let processed = 0;
  if (event.orgId) {
    const out = await processSearchOutboxForOrg(deps, event.orgId);
    processed += out.indexed;
  }
  for (const rec of event.Records ?? []) {
    if (!rec.body) continue;
    const msg = JSON.parse(rec.body) as SearchOutboxMessage;
    if (msg.orgId && msg.purgeOrg && deps.sink.deleteOrgDocuments) {
      await deps.sink.deleteOrgDocuments(deps.indexName ?? "papa-workspace-v1", msg.orgId);
      processed += 1;
      continue;
    }
    if (msg.orgId) {
      const out = await processSearchOutboxForOrg(deps, msg.orgId);
      processed += out.indexed;
    }
  }
  return { processed };
}
