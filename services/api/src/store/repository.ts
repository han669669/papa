import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  canPromoteToFinal,
  deriveQaStatus,
  OUTPUT_TARGETS,
  type AddBrandFactInput,
  type ApprovalState,
  type CreateAgentGrantInput,
  type CreateBatchInput,
  type CreateBrandInput,
  type CreateOrgInput,
  type CreateProductInput,
  type CreativeStage,
  type OrgRole,
  type ProductionState,
  type ProviderName,
  type QaDefect,
  type QaStatus,
  type RecordQaResultInput,
  type SetApprovalInput,
  type StoreByokKeyInput,
  type Treatment,
} from "@papa/domain";
import { withTenantTx, type PapaDb } from "../db/rls.js";
import {
  agentGrants,
  auditEvents,
  brandFacts,
  brandProducts,
  brands,
  creativeBatches,
  creatives,
  organisations,
  orgMemberships,
  providerCredentials,
} from "../db/schema.js";
import type { EncryptedEnvelope, KmsEnvelopeVault } from "../security/kms-vault.js";

export interface OrgRecord {
  id: string;
  name: string;
  slug: string;
  planTier: string;
  status: string;
  role: OrgRole;
  createdAt: string;
}

export interface MembershipRecord {
  orgId: string;
  userSub: string;
  email: string;
  role: OrgRole;
  status: string;
}

export interface BrandRecord {
  id: string;
  orgId: string;
  name: string;
  slug: string;
  status: string;
  createdAt: string;
}

export interface ProductRecord {
  id: string;
  orgId: string;
  brandId: string;
  name: string;
  slug: string;
  productUrl: string | null;
  summary: string;
  status: string;
  createdAt: string;
}

export interface BrandFactRecord {
  id: string;
  orgId: string;
  brandId: string;
  productId: string | null;
  claim: string;
  sourceUrl: string | null;
  sourceQuote: string | null;
  verified: boolean;
  createdAt: string;
}

export interface ByokKeySummary {
  provider: ProviderName;
  keyHint: string;
  status: string;
  updatedAt: string;
}

export interface AgentGrantRecord {
  id: string;
  orgId: string;
  clientIdUrl: string;
  scopeMode: string;
  status: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface AuditEventRecord {
  id: string;
  orgId: string;
  action: string;
  targetType: string;
  targetId: string;
  outcome: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface CreativeBatchRecord {
  id: string;
  orgId: string;
  brandId: string;
  productId: string;
  treatment: Treatment;
  title: string;
  headline: string | null;
  subline: string | null;
  prompt: string;
  verifiedFactIds: string[];
  productionState: ProductionState;
  createdAt: string;
}

export interface CreativeRecord {
  id: string;
  orgId: string;
  batchId: string;
  stage: CreativeStage;
  treatment: Treatment;
  width: number;
  height: number;
  mediaKey: string | null;
  productionState: ProductionState;
  approvalState: ApprovalState;
  approvalNote: string | null;
  qaStatus: QaStatus;
  qaDefects: QaDefect[];
  createdAt: string;
  updatedAt: string;
}

export class SlugConflictError extends Error {
  constructor(slug: string) {
    super(`Organisation slug already exists: ${slug}`);
    this.name = "SlugConflictError";
  }
}

export interface PapaStore {
  getMembership(orgId: string, userSub: string): Promise<MembershipRecord | null>;
  listUserOrgs(userSub: string): Promise<OrgRecord[]>;
  createOrg(ownerSub: string, ownerEmail: string, input: CreateOrgInput): Promise<OrgRecord>;

  listBrands(orgId: string): Promise<BrandRecord[]>;
  createBrand(orgId: string, actorSub: string, input: CreateBrandInput): Promise<BrandRecord>;

  listProducts(orgId: string, brandId?: string): Promise<ProductRecord[]>;
  createProduct(orgId: string, actorSub: string, input: CreateProductInput): Promise<ProductRecord | null>;

  listFacts(orgId: string, brandId: string): Promise<BrandFactRecord[]>;
  addFact(orgId: string, actorSub: string, input: AddBrandFactInput): Promise<BrandFactRecord | null>;

  listByokKeys(orgId: string): Promise<ByokKeySummary[]>;
  storeByokKey(orgId: string, actorSub: string, input: StoreByokKeyInput): Promise<ByokKeySummary>;
  deleteByokKey(orgId: string, actorSub: string, provider: ProviderName): Promise<boolean>;
  getDecryptedByokKey(orgId: string, provider: ProviderName): Promise<string | null>;

  listAgentGrants(orgId: string): Promise<AgentGrantRecord[]>;
  findActiveAgentGrant(orgId: string, grantIdOrClientUrl?: string): Promise<AgentGrantRecord | null>;
  createAgentGrant(orgId: string, actorSub: string, input: CreateAgentGrantInput): Promise<AgentGrantRecord>;
  revokeAgentGrant(orgId: string, actorSub: string, grantId: string): Promise<boolean>;

  listBatches(orgId: string, brandId?: string): Promise<CreativeBatchRecord[]>;
  createBatch(
    orgId: string,
    actorSub: string,
    input: CreateBatchInput,
  ): Promise<{ batch: CreativeBatchRecord; draft: CreativeRecord } | null>;
  listCreatives(orgId: string, batchId?: string): Promise<CreativeRecord[]>;
  recordQaResult(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: RecordQaResultInput,
  ): Promise<CreativeRecord | null>;
  setCreativeApproval(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: SetApprovalInput,
  ): Promise<CreativeRecord | null>;
  promoteToFinal(
    orgId: string,
    actorSub: string,
    creativeId: string,
  ): Promise<{ ok: true; finalCreative: CreativeRecord } | { ok: false; reason: string }>;

  listAuditEvents(orgId: string, limit?: number): Promise<AuditEventRecord[]>;
}

/**
 * In-memory tenant-scoped store for deterministic unit & HTTP/MCP E2E tests.
 */
export class MemoryPapaStore implements PapaStore {
  private orgs = new Map<string, Omit<OrgRecord, "role">>();
  private memberships: MembershipRecord[] = [];
  private brands: BrandRecord[] = [];
  private products: ProductRecord[] = [];
  private facts: BrandFactRecord[] = [];
  private byok = new Map<string, EncryptedEnvelope & { provider: ProviderName; status: string; updatedAt: string }>();
  private grants: AgentGrantRecord[] = [];
  private batches: CreativeBatchRecord[] = [];
  private creativesList: CreativeRecord[] = [];
  private audits: AuditEventRecord[] = [];

  constructor(private readonly vault: KmsEnvelopeVault) {}

  private logAudit(orgId: string, action: string, targetType: string, targetId: string, outcome: string, metadata: Record<string, unknown> = {}) {
    this.audits.unshift({
      id: randomUUID(),
      orgId,
      action,
      targetType,
      targetId,
      outcome,
      metadata,
      createdAt: new Date().toISOString(),
    });
  }

  async getMembership(orgId: string, userSub: string): Promise<MembershipRecord | null> {
    return (
      this.memberships.find((m) => m.orgId === orgId && m.userSub === userSub && m.status === "active") ?? null
    );
  }

  async listUserOrgs(userSub: string): Promise<OrgRecord[]> {
    const out: OrgRecord[] = [];
    for (const m of this.memberships) {
      if (m.userSub === userSub && m.status === "active") {
        const org = this.orgs.get(m.orgId);
        if (org) out.push({ ...org, role: m.role });
      }
    }
    return out;
  }

  async createOrg(ownerSub: string, ownerEmail: string, input: CreateOrgInput): Promise<OrgRecord> {
    for (const existing of this.orgs.values()) {
      if (existing.slug === input.slug) {
        throw new SlugConflictError(input.slug);
      }
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const org = { id, name: input.name, slug: input.slug, planTier: "byok", status: "active", createdAt: now };
    this.orgs.set(id, org);
    this.memberships.push({ orgId: id, userSub: ownerSub, email: ownerEmail, role: "owner", status: "active" });
    this.logAudit(id, "org.create", "organisation", id, "ok", { actorSub: ownerSub, slug: input.slug });
    return { ...org, role: "owner" };
  }

  async addMembershipForTest(record: MembershipRecord) {
    this.memberships.push(record);
  }

  async listBrands(orgId: string): Promise<BrandRecord[]> {
    return this.brands.filter((b) => b.orgId === orgId);
  }

  async createBrand(orgId: string, actorSub: string, input: CreateBrandInput): Promise<BrandRecord> {
    const rec: BrandRecord = {
      id: randomUUID(),
      orgId,
      name: input.name,
      slug: input.slug,
      status: "active",
      createdAt: new Date().toISOString(),
    };
    this.brands.push(rec);
    this.logAudit(orgId, "brand.create", "brand", rec.id, "ok", { actorSub, slug: rec.slug });
    return rec;
  }

  async listProducts(orgId: string, brandId?: string): Promise<ProductRecord[]> {
    return this.products.filter((p) => p.orgId === orgId && (!brandId || p.brandId === brandId));
  }

  async createProduct(orgId: string, actorSub: string, input: CreateProductInput): Promise<ProductRecord | null> {
    const brandExists = this.brands.some((b) => b.orgId === orgId && b.id === input.brandId);
    if (!brandExists) return null;
    const rec: ProductRecord = {
      id: randomUUID(),
      orgId,
      brandId: input.brandId,
      name: input.name,
      slug: input.slug,
      productUrl: input.productUrl ?? null,
      summary: input.summary,
      status: "active",
      createdAt: new Date().toISOString(),
    };
    this.products.push(rec);
    this.logAudit(orgId, "product.create", "product", rec.id, "ok", { actorSub, brandId: input.brandId });
    return rec;
  }

  async listFacts(orgId: string, brandId: string): Promise<BrandFactRecord[]> {
    return this.facts.filter((f) => f.orgId === orgId && f.brandId === brandId);
  }

  async addFact(orgId: string, actorSub: string, input: AddBrandFactInput): Promise<BrandFactRecord | null> {
    const brandExists = this.brands.some((b) => b.orgId === orgId && b.id === input.brandId);
    if (!brandExists) return null;
    if (input.productId && !this.products.some((p) => p.orgId === orgId && p.brandId === input.brandId && p.id === input.productId)) {
      return null;
    }
    const rec: BrandFactRecord = {
      id: randomUUID(),
      orgId,
      brandId: input.brandId,
      productId: input.productId ?? null,
      claim: input.claim,
      sourceUrl: input.sourceUrl ?? null,
      sourceQuote: input.sourceQuote ?? null,
      verified: Boolean(input.verified && input.sourceUrl),
      createdAt: new Date().toISOString(),
    };
    this.facts.push(rec);
    this.logAudit(orgId, "brand_fact.add", "brand_fact", rec.id, "ok", { actorSub, verified: rec.verified });
    return rec;
  }

  async listByokKeys(orgId: string): Promise<ByokKeySummary[]> {
    const out: ByokKeySummary[] = [];
    for (const [key, val] of this.byok.entries()) {
      if (key.startsWith(`${orgId}:`) && val.status === "active") {
        out.push({ provider: val.provider, keyHint: val.keyHint, status: val.status, updatedAt: val.updatedAt });
      }
    }
    return out;
  }

  async storeByokKey(orgId: string, actorSub: string, input: StoreByokKeyInput): Promise<ByokKeySummary> {
    const envelope = await this.vault.encrypt(orgId, input.provider, input.apiKey);
    const updatedAt = new Date().toISOString();
    this.byok.set(`${orgId}:${input.provider}`, { ...envelope, provider: input.provider, status: "active", updatedAt });
    this.logAudit(orgId, "byok.store", "provider_credential", input.provider, "ok", {
      actorSub,
      keyHint: envelope.keyHint,
    });
    return { provider: input.provider, keyHint: envelope.keyHint, status: "active", updatedAt };
  }

  async deleteByokKey(orgId: string, actorSub: string, provider: ProviderName): Promise<boolean> {
    const existed = this.byok.delete(`${orgId}:${provider}`);
    if (existed) {
      this.logAudit(orgId, "byok.delete", "provider_credential", provider, "ok", { actorSub });
    }
    return existed;
  }

  async listAgentGrants(orgId: string): Promise<AgentGrantRecord[]> {
    return this.grants.filter((g) => g.orgId === orgId);
  }

  async findActiveAgentGrant(orgId: string, grantIdOrClientUrl?: string): Promise<AgentGrantRecord | null> {
    return (
      this.grants.find(
        (g) =>
          g.orgId === orgId &&
          g.status === "active" &&
          g.revokedAt === null &&
          (!grantIdOrClientUrl || g.id === grantIdOrClientUrl || g.clientIdUrl === grantIdOrClientUrl),
      ) ?? null
    );
  }

  async createAgentGrant(orgId: string, actorSub: string, input: CreateAgentGrantInput): Promise<AgentGrantRecord> {
    const rec: AgentGrantRecord = {
      id: randomUUID(),
      orgId,
      clientIdUrl: input.clientIdUrl,
      scopeMode: input.scopeMode,
      status: "active",
      createdAt: new Date().toISOString(),
      revokedAt: null,
    };
    this.grants.push(rec);
    this.logAudit(orgId, "agent_grant.create", "agent_grant", rec.id, "ok", {
      actorSub,
      clientIdUrl: rec.clientIdUrl,
    });
    return rec;
  }

  async revokeAgentGrant(orgId: string, actorSub: string, grantId: string): Promise<boolean> {
    const grant = this.grants.find((g) => g.orgId === orgId && g.id === grantId && g.status === "active");
    if (!grant) return false;
    grant.status = "revoked";
    grant.revokedAt = new Date().toISOString();
    this.logAudit(orgId, "agent_grant.revoke", "agent_grant", grantId, "ok", { actorSub });
    return true;
  }

  async getDecryptedByokKey(orgId: string, provider: ProviderName): Promise<string | null> {
    const entry = this.byok.get(`${orgId}:${provider}`);
    if (!entry) return null;
    return this.vault.decrypt(orgId, provider, entry);
  }

  async listBatches(orgId: string, brandId?: string): Promise<CreativeBatchRecord[]> {
    return this.batches.filter((b) => b.orgId === orgId && (!brandId || b.brandId === brandId));
  }

  async createBatch(
    orgId: string,
    actorSub: string,
    input: CreateBatchInput,
  ): Promise<{ batch: CreativeBatchRecord; draft: CreativeRecord } | null> {
    const product = this.products.find(
      (p) => p.orgId === orgId && p.id === input.productId && p.brandId === input.brandId,
    );
    if (!product) return null;
    if (input.verifiedFactIds.length > 0) {
      const uniqueIds = Array.from(new Set(input.verifiedFactIds));
      for (const fid of uniqueIds) {
        const fact = this.facts.find(
          (f) =>
            f.orgId === orgId &&
            f.id === fid &&
            f.brandId === input.brandId &&
            f.verified === true &&
            (!f.productId || f.productId === input.productId),
        );
        if (!fact) return null;
      }
    }
    const now = new Date().toISOString();
    const batch: CreativeBatchRecord = {
      id: randomUUID(),
      orgId,
      brandId: input.brandId,
      productId: input.productId,
      treatment: input.treatment,
      title: input.title,
      headline: input.headline ?? null,
      subline: input.subline ?? null,
      prompt: input.prompt,
      verifiedFactIds: input.verifiedFactIds,
      productionState: "review_ready",
      createdAt: now,
    };
    const draft: CreativeRecord = {
      id: randomUUID(),
      orgId,
      batchId: batch.id,
      stage: "draft",
      treatment: input.treatment,
      width: OUTPUT_TARGETS.draft.width,
      height: OUTPUT_TARGETS.draft.height,
      mediaKey: null,
      productionState: "review_ready",
      approvalState: "pending",
      approvalNote: null,
      qaStatus: "pending",
      qaDefects: [],
      createdAt: now,
      updatedAt: now,
    };
    this.batches.unshift(batch);
    this.creativesList.unshift(draft);
    this.logAudit(orgId, "batch.create", "creative_batch", batch.id, "ok", {
      actorSub,
      treatment: input.treatment,
      draftId: draft.id,
    });
    return { batch, draft };
  }

  async listCreatives(orgId: string, batchId?: string): Promise<CreativeRecord[]> {
    return this.creativesList.filter((c) => c.orgId === orgId && (!batchId || c.batchId === batchId));
  }

  async recordQaResult(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: RecordQaResultInput,
  ): Promise<CreativeRecord | null> {
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!creative) return null;
    const defects = [...input.defects];
    if (creative.treatment === "headline") {
      if (typeof input.apcaLc !== "number") {
        defects.push({
          code: "APCA_MISSING",
          severity: "critical",
          message: "HEADLINE creative requires a measured APCA contrast score (apcaLc >= 40.0).",
        });
      } else if (input.apcaLc < 40) {
        defects.push({
          code: "APCA_LOW_CONTRAST",
          severity: "critical",
          message: `Headline APCA contrast Lc ${input.apcaLc.toFixed(1)} is below the required 40.0 minimum.`,
        });
      }
    }
    creative.qaDefects = defects;
    creative.qaStatus = deriveQaStatus(defects);
    creative.updatedAt = new Date().toISOString();
    this.logAudit(orgId, "creative.qa", "creative", creativeId, creative.qaStatus, {
      actorSub,
      defectCount: defects.length,
    });
    return creative;
  }

  async setCreativeApproval(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: SetApprovalInput,
  ): Promise<CreativeRecord | null> {
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!creative) return null;
    creative.approvalState = input.approvalState;
    creative.approvalNote = input.note ?? null;
    creative.updatedAt = new Date().toISOString();
    this.logAudit(orgId, "creative.approval", "creative", creativeId, input.approvalState, { actorSub });
    return creative;
  }

  async promoteToFinal(
    orgId: string,
    actorSub: string,
    creativeId: string,
  ): Promise<{ ok: true; finalCreative: CreativeRecord } | { ok: false; reason: string }> {
    const source = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!source) return { ok: false, reason: "Creative not found in active organisation." };
    if (source.stage !== "draft") return { ok: false, reason: "Only draft creatives can be promoted to final." };
    const existingFinal = this.creativesList.find(
      (c) => c.orgId === orgId && c.batchId === source.batchId && c.stage === "final",
    );
    if (existingFinal) return { ok: false, reason: "Final creative already exists for this batch." };
    if (
      !canPromoteToFinal({
        productionState: source.productionState,
        qaStatus: source.qaStatus,
        approvalState: source.approvalState,
      })
    ) {
      return {
        ok: false,
        reason: `Final promotion blocked (production=${source.productionState}, qa=${source.qaStatus}, approval=${source.approvalState}).`,
      };
    }
    const now = new Date().toISOString();
    const finalCreative: CreativeRecord = {
      id: randomUUID(),
      orgId,
      batchId: source.batchId,
      stage: "final",
      treatment: source.treatment,
      width: OUTPUT_TARGETS.final.width,
      height: OUTPUT_TARGETS.final.height,
      mediaKey: null,
      productionState: "completed",
      approvalState: "approved",
      approvalNote: source.approvalNote,
      qaStatus: "pass",
      qaDefects: [],
      createdAt: now,
      updatedAt: now,
    };
    this.creativesList.unshift(finalCreative);
    this.logAudit(orgId, "creative.promote_final", "creative", finalCreative.id, "ok", {
      actorSub,
      sourceDraftId: source.id,
    });
    return { ok: true, finalCreative };
  }

  async listAuditEvents(orgId: string, limit = 50): Promise<AuditEventRecord[]> {
    return this.audits.filter((a) => a.orgId === orgId).slice(0, limit);
  }
}

/**
 * Aurora PostgreSQL + Drizzle + RLS store. Every tenant query runs inside withTenantTx.
 */
export class PgPapaStore implements PapaStore {
  constructor(
    private readonly db: PapaDb,
    private readonly vault: KmsEnvelopeVault,
  ) {}

  async getMembership(orgId: string, userSub: string): Promise<MembershipRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(orgMemberships)
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.userSub, userSub), eq(orgMemberships.status, "active")))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      return {
        orgId: row.orgId,
        userSub: row.userSub,
        email: row.email,
        role: row.role as OrgRole,
        status: row.status,
      };
    });
  }

  async listUserOrgs(userSub: string): Promise<OrgRecord[]> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      const rows = await tx
        .select({
          id: organisations.id,
          name: organisations.name,
          slug: organisations.slug,
          planTier: organisations.planTier,
          status: organisations.status,
          role: orgMemberships.role,
          createdAt: organisations.createdAt,
        })
        .from(orgMemberships)
        .innerJoin(organisations, eq(organisations.id, orgMemberships.orgId))
        .where(and(eq(orgMemberships.userSub, userSub), eq(orgMemberships.status, "active")));
      return rows.map((r) => ({
        ...r,
        role: r.role as OrgRole,
        createdAt: r.createdAt.toISOString(),
      }));
    });
  }

  async createOrg(ownerSub: string, ownerEmail: string, input: CreateOrgInput): Promise<OrgRecord> {
    const orgId = randomUUID();
    return withTenantTx(this.db, orgId, async (tx) => {
      const [org] = await tx
        .insert(organisations)
        .values({ id: orgId, name: input.name, slug: input.slug, planTier: "byok" })
        .returning();
      await tx.insert(orgMemberships).values({
        orgId,
        userSub: ownerSub,
        email: ownerEmail,
        role: "owner",
      });
      await tx.insert(auditEvents).values({
        orgId,
        action: "org.create",
        targetType: "organisation",
        targetId: orgId,
        outcome: "ok",
        metadata: { actorSub: ownerSub, slug: input.slug },
      });
      return {
        id: org!.id,
        name: org!.name,
        slug: org!.slug,
        planTier: org!.planTier,
        status: org!.status,
        role: "owner",
        createdAt: org!.createdAt.toISOString(),
      };
    });
  }

  async listBrands(orgId: string): Promise<BrandRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx.select().from(brands).where(eq(brands.orgId, orgId)).orderBy(desc(brands.createdAt));
      return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    });
  }

  async createBrand(orgId: string, actorSub: string, input: CreateBrandInput): Promise<BrandRecord> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx.insert(brands).values({ orgId, name: input.name, slug: input.slug }).returning();
      await tx.insert(auditEvents).values({
        orgId,
        action: "brand.create",
        targetType: "brand",
        targetId: row!.id,
        outcome: "ok",
        metadata: { actorSub, slug: row!.slug },
      });
      return { ...row!, createdAt: row!.createdAt.toISOString() };
    });
  }

  async listProducts(orgId: string, brandId?: string): Promise<ProductRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const cond = brandId
        ? and(eq(brandProducts.orgId, orgId), eq(brandProducts.brandId, brandId))
        : eq(brandProducts.orgId, orgId);
      const rows = await tx.select().from(brandProducts).where(cond).orderBy(desc(brandProducts.createdAt));
      return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    });
  }

  async createProduct(orgId: string, actorSub: string, input: CreateProductInput): Promise<ProductRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const brandRows = await tx
        .select({ id: brands.id })
        .from(brands)
        .where(and(eq(brands.orgId, orgId), eq(brands.id, input.brandId)))
        .limit(1);
      if (!brandRows[0]) return null;
      const [row] = await tx
        .insert(brandProducts)
        .values({
          orgId,
          brandId: input.brandId,
          name: input.name,
          slug: input.slug,
          productUrl: input.productUrl ?? null,
          summary: input.summary,
        })
        .returning();
      await tx.insert(auditEvents).values({
        orgId,
        action: "product.create",
        targetType: "product",
        targetId: row!.id,
        outcome: "ok",
        metadata: { actorSub, brandId: input.brandId },
      });
      return { ...row!, createdAt: row!.createdAt.toISOString() };
    });
  }

  async listFacts(orgId: string, brandId: string): Promise<BrandFactRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(brandFacts)
        .where(and(eq(brandFacts.orgId, orgId), eq(brandFacts.brandId, brandId)))
        .orderBy(desc(brandFacts.createdAt));
      return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    });
  }

  async addFact(orgId: string, actorSub: string, input: AddBrandFactInput): Promise<BrandFactRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const brandRows = await tx
        .select({ id: brands.id })
        .from(brands)
        .where(and(eq(brands.orgId, orgId), eq(brands.id, input.brandId)))
        .limit(1);
      if (!brandRows[0]) return null;
      if (input.productId) {
        const prodRows = await tx
          .select({ id: brandProducts.id })
          .from(brandProducts)
          .where(and(eq(brandProducts.orgId, orgId), eq(brandProducts.brandId, input.brandId), eq(brandProducts.id, input.productId)))
          .limit(1);
        if (!prodRows[0]) return null;
      }
      const verified = Boolean(input.verified && input.sourceUrl);
      const [row] = await tx
        .insert(brandFacts)
        .values({
          orgId,
          brandId: input.brandId,
          productId: input.productId ?? null,
          claim: input.claim,
          sourceUrl: input.sourceUrl ?? null,
          sourceQuote: input.sourceQuote ?? null,
          verified,
        })
        .returning();
      await tx.insert(auditEvents).values({
        orgId,
        action: "brand_fact.add",
        targetType: "brand_fact",
        targetId: row!.id,
        outcome: "ok",
        metadata: { actorSub, verified },
      });
      return { ...row!, createdAt: row!.createdAt.toISOString() };
    });
  }

  async listByokKeys(orgId: string): Promise<ByokKeySummary[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select({
          provider: providerCredentials.provider,
          keyHint: providerCredentials.keyHint,
          status: providerCredentials.status,
          updatedAt: providerCredentials.updatedAt,
        })
        .from(providerCredentials)
        .where(and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.status, "active")));
      return rows.map((r) => ({
        provider: r.provider as ProviderName,
        keyHint: r.keyHint,
        status: r.status,
        updatedAt: r.updatedAt.toISOString(),
      }));
    });
  }

  async storeByokKey(orgId: string, actorSub: string, input: StoreByokKeyInput): Promise<ByokKeySummary> {
    const envelope = await this.vault.encrypt(orgId, input.provider, input.apiKey);
    return withTenantTx(this.db, orgId, async (tx) => {
      const now = new Date();
      await tx
        .insert(providerCredentials)
        .values({
          orgId,
          provider: input.provider,
          encryptedKeyB64: envelope.encryptedKeyB64,
          encryptedDataKeyB64: envelope.encryptedDataKeyB64,
          ivB64: envelope.ivB64,
          authTagB64: envelope.authTagB64,
          keyHint: envelope.keyHint,
          status: "active",
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [providerCredentials.orgId, providerCredentials.provider],
          set: {
            encryptedKeyB64: envelope.encryptedKeyB64,
            encryptedDataKeyB64: envelope.encryptedDataKeyB64,
            ivB64: envelope.ivB64,
            authTagB64: envelope.authTagB64,
            keyHint: envelope.keyHint,
            status: "active",
            updatedAt: now,
          },
        });
      await tx.insert(auditEvents).values({
        orgId,
        action: "byok.store",
        targetType: "provider_credential",
        targetId: input.provider,
        outcome: "ok",
        metadata: { actorSub, keyHint: envelope.keyHint },
      });
      return {
        provider: input.provider,
        keyHint: envelope.keyHint,
        status: "active",
        updatedAt: now.toISOString(),
      };
    });
  }

  async deleteByokKey(orgId: string, actorSub: string, provider: ProviderName): Promise<boolean> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const deleted = await tx
        .delete(providerCredentials)
        .where(and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.provider, provider)))
        .returning({ id: providerCredentials.id });
      if (deleted.length > 0) {
        await tx.insert(auditEvents).values({
          orgId,
          action: "byok.delete",
          targetType: "provider_credential",
          targetId: provider,
          outcome: "ok",
          metadata: { actorSub },
        });
        return true;
      }
      return false;
    });
  }

  async listAgentGrants(orgId: string): Promise<AgentGrantRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(agentGrants)
        .where(eq(agentGrants.orgId, orgId))
        .orderBy(desc(agentGrants.createdAt));
      return rows.map((r) => ({
        ...r,
        createdAt: r.createdAt.toISOString(),
        revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
      }));
    });
  }

  async findActiveAgentGrant(orgId: string, grantIdOrClientUrl?: string): Promise<AgentGrantRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(agentGrants)
        .where(and(eq(agentGrants.orgId, orgId), eq(agentGrants.status, "active")));
      const match = rows.find(
        (r) => r.revokedAt === null && (!grantIdOrClientUrl || r.id === grantIdOrClientUrl || r.clientIdUrl === grantIdOrClientUrl),
      );
      if (!match) return null;
      return {
        ...match,
        createdAt: match.createdAt.toISOString(),
        revokedAt: null,
      };
    });
  }

  async createAgentGrant(orgId: string, actorSub: string, input: CreateAgentGrantInput): Promise<AgentGrantRecord> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx
        .insert(agentGrants)
        .values({ orgId, clientIdUrl: input.clientIdUrl, scopeMode: input.scopeMode, status: "active" })
        .returning();
      await tx.insert(auditEvents).values({
        orgId,
        action: "agent_grant.create",
        targetType: "agent_grant",
        targetId: row!.id,
        outcome: "ok",
        metadata: { actorSub, clientIdUrl: row!.clientIdUrl },
      });
      return {
        ...row!,
        createdAt: row!.createdAt.toISOString(),
        revokedAt: null,
      };
    });
  }

  async revokeAgentGrant(orgId: string, actorSub: string, grantId: string): Promise<boolean> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const now = new Date();
      const updated = await tx
        .update(agentGrants)
        .set({ status: "revoked", revokedAt: now })
        .where(and(eq(agentGrants.orgId, orgId), eq(agentGrants.id, grantId), eq(agentGrants.status, "active")))
        .returning({ id: agentGrants.id });
      if (updated.length > 0) {
        await tx.insert(auditEvents).values({
          orgId,
          action: "agent_grant.revoke",
          targetType: "agent_grant",
          targetId: grantId,
          outcome: "ok",
          metadata: { actorSub },
        });
        return true;
      }
      return false;
    });
  }

  async getDecryptedByokKey(orgId: string, provider: ProviderName): Promise<string | null> {
    const row = await withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(providerCredentials)
        .where(and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.provider, provider)))
        .limit(1);
      return rows[0] ?? null;
    });
    if (!row) return null;
    return this.vault.decrypt(orgId, provider, {
      encryptedKeyB64: row.encryptedKeyB64,
      encryptedDataKeyB64: row.encryptedDataKeyB64,
      ivB64: row.ivB64,
      authTagB64: row.authTagB64,
      keyHint: row.keyHint,
    });
  }

  async listBatches(orgId: string, brandId?: string): Promise<CreativeBatchRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(creativeBatches)
        .where(
          brandId
            ? and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.brandId, brandId))
            : eq(creativeBatches.orgId, orgId),
        )
        .orderBy(desc(creativeBatches.createdAt));
      return rows.map((r) => ({
        ...r,
        treatment: r.treatment as Treatment,
        productionState: r.productionState as ProductionState,
        createdAt: r.createdAt.toISOString(),
      }));
    });
  }

  async createBatch(
    orgId: string,
    actorSub: string,
    input: CreateBatchInput,
  ): Promise<{ batch: CreativeBatchRecord; draft: CreativeRecord } | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const prod = await tx
        .select({ id: brandProducts.id })
        .from(brandProducts)
        .where(
          and(
            eq(brandProducts.orgId, orgId),
            eq(brandProducts.id, input.productId),
            eq(brandProducts.brandId, input.brandId),
          ),
        )
        .limit(1);
      if (prod.length === 0) return null;

      if (input.verifiedFactIds.length > 0) {
        const uniqueIds = Array.from(new Set(input.verifiedFactIds));
        const validFacts = await tx
          .select({ id: brandFacts.id, productId: brandFacts.productId })
          .from(brandFacts)
          .where(
            and(
              eq(brandFacts.orgId, orgId),
              eq(brandFacts.brandId, input.brandId),
              eq(brandFacts.verified, true),
              inArray(brandFacts.id, uniqueIds),
            ),
          );
        const matching = validFacts.filter((f) => !f.productId || f.productId === input.productId);
        if (matching.length !== uniqueIds.length) return null;
      }

      const [batchRow] = await tx
        .insert(creativeBatches)
        .values({
          orgId,
          brandId: input.brandId,
          productId: input.productId,
          treatment: input.treatment,
          title: input.title,
          headline: input.headline ?? null,
          subline: input.subline ?? null,
          prompt: input.prompt,
          verifiedFactIds: input.verifiedFactIds,
          productionState: "review_ready",
        })
        .returning();
      if (!batchRow) throw new Error("Failed to insert creative batch.");

      const [draftRow] = await tx
        .insert(creatives)
        .values({
          orgId,
          batchId: batchRow.id,
          stage: "draft",
          treatment: input.treatment,
          width: String(OUTPUT_TARGETS.draft.width),
          height: String(OUTPUT_TARGETS.draft.height),
          productionState: "review_ready",
          approvalState: "pending",
          qaStatus: "pending",
          qaDefects: [],
        })
        .returning();
      if (!draftRow) throw new Error("Failed to insert draft creative.");

      await tx.insert(auditEvents).values({
        orgId,
        action: "batch.create",
        targetType: "creative_batch",
        targetId: batchRow.id,
        outcome: "ok",
        metadata: { actorSub, treatment: input.treatment, draftId: draftRow.id },
      });

      return {
        batch: {
          ...batchRow,
          treatment: batchRow.treatment as Treatment,
          productionState: batchRow.productionState as ProductionState,
          createdAt: batchRow.createdAt.toISOString(),
        },
        draft: {
          ...draftRow,
          stage: draftRow.stage as CreativeStage,
          treatment: draftRow.treatment as Treatment,
          width: Number(draftRow.width),
          height: Number(draftRow.height),
          productionState: draftRow.productionState as ProductionState,
          approvalState: draftRow.approvalState as ApprovalState,
          qaStatus: draftRow.qaStatus as QaStatus,
          qaDefects: draftRow.qaDefects as QaDefect[],
          createdAt: draftRow.createdAt.toISOString(),
          updatedAt: draftRow.updatedAt.toISOString(),
        },
      };
    });
  }

  async listCreatives(orgId: string, batchId?: string): Promise<CreativeRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(creatives)
        .where(
          batchId
            ? and(eq(creatives.orgId, orgId), eq(creatives.batchId, batchId))
            : eq(creatives.orgId, orgId),
        )
        .orderBy(desc(creatives.createdAt));
      return rows.map((r) => ({
        ...r,
        stage: r.stage as CreativeStage,
        treatment: r.treatment as Treatment,
        width: Number(r.width),
        height: Number(r.height),
        productionState: r.productionState as ProductionState,
        approvalState: r.approvalState as ApprovalState,
        qaStatus: r.qaStatus as QaStatus,
        qaDefects: r.qaDefects as QaDefect[],
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      }));
    });
  }

  async recordQaResult(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: RecordQaResultInput,
  ): Promise<CreativeRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [existing] = await tx
        .select()
        .from(creatives)
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .limit(1);
      if (!existing) return null;

      const defects: QaDefect[] = [...input.defects];
      if (existing.treatment === "headline") {
        if (typeof input.apcaLc !== "number") {
          defects.push({
            code: "APCA_MISSING",
            severity: "critical",
            message: "HEADLINE creative requires a measured APCA contrast score (apcaLc >= 40.0).",
          });
        } else if (input.apcaLc < 40) {
          defects.push({
            code: "APCA_LOW_CONTRAST",
            severity: "critical",
            message: `Headline APCA contrast Lc ${input.apcaLc.toFixed(1)} is below the required 40.0 minimum.`,
          });
        }
      }
      const qaStatus = deriveQaStatus(defects);
      const [updated] = await tx
        .update(creatives)
        .set({ qaDefects: defects, qaStatus, updatedAt: new Date() })
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .returning();
      if (!updated) return null;

      await tx.insert(auditEvents).values({
        orgId,
        action: "creative.qa",
        targetType: "creative",
        targetId: creativeId,
        outcome: qaStatus,
        metadata: { actorSub, defectCount: defects.length },
      });

      return {
        ...updated,
        stage: updated.stage as CreativeStage,
        treatment: updated.treatment as Treatment,
        width: Number(updated.width),
        height: Number(updated.height),
        productionState: updated.productionState as ProductionState,
        approvalState: updated.approvalState as ApprovalState,
        qaStatus: updated.qaStatus as QaStatus,
        qaDefects: updated.qaDefects as QaDefect[],
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  async setCreativeApproval(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: SetApprovalInput,
  ): Promise<CreativeRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [updated] = await tx
        .update(creatives)
        .set({ approvalState: input.approvalState, approvalNote: input.note ?? null, updatedAt: new Date() })
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .returning();
      if (!updated) return null;

      await tx.insert(auditEvents).values({
        orgId,
        action: "creative.approval",
        targetType: "creative",
        targetId: creativeId,
        outcome: input.approvalState,
        metadata: { actorSub },
      });

      return {
        ...updated,
        stage: updated.stage as CreativeStage,
        treatment: updated.treatment as Treatment,
        width: Number(updated.width),
        height: Number(updated.height),
        productionState: updated.productionState as ProductionState,
        approvalState: updated.approvalState as ApprovalState,
        qaStatus: updated.qaStatus as QaStatus,
        qaDefects: updated.qaDefects as QaDefect[],
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      };
    });
  }

  async promoteToFinal(
    orgId: string,
    actorSub: string,
    creativeId: string,
  ): Promise<{ ok: true; finalCreative: CreativeRecord } | { ok: false; reason: string }> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [source] = await tx
        .select()
        .from(creatives)
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .for("update")
        .limit(1);
      if (!source) return { ok: false, reason: "Creative not found in active organisation." };
      if (source.stage !== "draft") return { ok: false, reason: "Only draft creatives can be promoted to final." };

      const existingFinals = await tx
        .select({ id: creatives.id })
        .from(creatives)
        .where(and(eq(creatives.orgId, orgId), eq(creatives.batchId, source.batchId), eq(creatives.stage, "final")))
        .limit(1);
      if (existingFinals.length > 0) {
        return { ok: false, reason: "Final creative already exists for this batch." };
      }

      if (
        !canPromoteToFinal({
          productionState: source.productionState as ProductionState,
          qaStatus: source.qaStatus as QaStatus,
          approvalState: source.approvalState as ApprovalState,
        })
      ) {
        return {
          ok: false,
          reason: `Final promotion blocked (production=${source.productionState}, qa=${source.qaStatus}, approval=${source.approvalState}).`,
        };
      }

      const [finalRow] = await tx
        .insert(creatives)
        .values({
          orgId,
          batchId: source.batchId,
          stage: "final",
          treatment: source.treatment,
          width: String(OUTPUT_TARGETS.final.width),
          height: String(OUTPUT_TARGETS.final.height),
          productionState: "completed",
          approvalState: "approved",
          approvalNote: source.approvalNote,
          qaStatus: "pass",
          qaDefects: [],
        })
        .returning();
      if (!finalRow) throw new Error("Failed to insert final creative.");

      await tx.insert(auditEvents).values({
        orgId,
        action: "creative.promote_final",
        targetType: "creative",
        targetId: finalRow.id,
        outcome: "ok",
        metadata: { actorSub, sourceDraftId: source.id },
      });

      return {
        ok: true,
        finalCreative: {
          ...finalRow,
          stage: finalRow.stage as CreativeStage,
          treatment: finalRow.treatment as Treatment,
          width: Number(finalRow.width),
          height: Number(finalRow.height),
          productionState: finalRow.productionState as ProductionState,
          approvalState: finalRow.approvalState as ApprovalState,
          qaStatus: finalRow.qaStatus as QaStatus,
          qaDefects: finalRow.qaDefects as QaDefect[],
          createdAt: finalRow.createdAt.toISOString(),
          updatedAt: finalRow.updatedAt.toISOString(),
        },
      };
    });
  }

  async listAuditEvents(orgId: string, limit = 50): Promise<AuditEventRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.orgId, orgId))
        .orderBy(desc(auditEvents.createdAt))
        .limit(limit);
      return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    });
  }
}
