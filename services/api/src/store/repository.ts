import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type {
  AddBrandFactInput,
  CreateAgentGrantInput,
  CreateBrandInput,
  CreateOrgInput,
  CreateProductInput,
  OrgRole,
  ProviderName,
  StoreByokKeyInput,
} from "@papa/domain";
import { withTenantTx, type PapaDb } from "../db/rls.js";
import {
  agentGrants,
  auditEvents,
  brandFacts,
  brandProducts,
  brands,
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

  listAgentGrants(orgId: string): Promise<AgentGrantRecord[]>;
  findActiveAgentGrant(orgId: string, grantIdOrClientUrl?: string): Promise<AgentGrantRecord | null>;
  createAgentGrant(orgId: string, actorSub: string, input: CreateAgentGrantInput): Promise<AgentGrantRecord>;
  revokeAgentGrant(orgId: string, actorSub: string, grantId: string): Promise<boolean>;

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
