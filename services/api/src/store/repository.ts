import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, exists, gt, ilike, inArray, isNull, isNotNull, gte, lt, or, sql } from "drizzle-orm";
import {
  briefCopyIsExcluded,
  canEditWorkspaceEntities,
  canPromoteToFinal,
  COPY_EXCLUDED,
  copyIsExcluded,
  CreateInviteInputSchema,
  deriveQaStatus,
  isRenderDefect,
  OUTPUT_TARGETS,
  type AddBrandFactInput,
  type ApprovalState,
  type CreateAgentGrantInput,
  type CreateBatchInput,
  type CopyCase,
  plannedDrafts,
  type PlannedDraft,
  type CreateCampaignInput,
  type UpdateCampaignInput,
  type TargetMarket,
  type CampaignStatus,
  type ChangeCategory,
  type ChangePoint,
  type ChangeRequestStatus,
  type CreateBrandInput,
  type UpdateBrandInput,
  type CreateExportInput,
  type CreateOrgInput,
  type CreateProductInput,
  type UpdateProductInput,
  type AssignableRole,
  type CreateInviteInput,
  type CreateShareLinkInput,
  type CreateVisualReferenceInput,
  type CreativeStage,
  type OrgRole,
  type ProductionState,
  type Look,
  type ProviderName,
  type QaDefect,
  type QaStatus,
  type RecordQaResultInput,
  type RefineCreativeInput,
  INCLUDED_REFINEMENT_ROUNDS,
  type SearchEntityType,
  type SearchQueryInput,
  type SetApprovalInput,
  type ShareDecisionInput,
  type StoreByokKeyInput,
  type Treatment,
  type VisualReferenceKind,
  type VisualReferenceStatus,
  canManageRole,
  canChangeRole,
} from "@papa/domain";
import { withTenantTx, type PapaDb } from "../db/rls.js";
import { BRIEFS_AT_A_TIME, BrandLimitError, BriefLimitError, brandLimitOf, type BrandHold, type BrandRef, type OpenBrandsResult } from "../billing/limits.js";
import { hasNoPlanYet, planHasEnded } from "../billing/lock.js";
import { READ_ONLY_FIRST_MAIL_DAY, READ_ONLY_KEEP_DAYS, READ_ONLY_LAST_MAIL_DAY, READ_ONLY_NOTICE_DAYS, readOnlyDeleteDay, readOnlyKeepAct, type ReadOnlyClock } from "../billing/keep.js";
import {
  accountDeletions,
  agentGrants,
  auditEvents,
  campaigns,
  changeRequests,
  brandFacts,
  brandProducts,
  brands,
  creativeBatches,
  creatives,
  exportRequests,
  jobs,
  keySetupLinks,
  organisations,
  orgMemberships,
  memberBrandAccess,
  providerCredentials,
  searchOutbox,
  deletedItems,
  mfaInboxCodes,
  mfaRecoveryAttempts,
  mfaRecoveryCodes,
  mfaUndoLinks,
  trustedDevices,
  orgBilling,
  orgBillingSetup,
  orgHousePlan,
  planMail,
  stripeEvents,
  trialCards,
  orgInvites,
  shareLinks,
  visualReferences,
} from "../db/schema.js";
import type { EncryptedEnvelope, KmsEnvelopeVault } from "../security/kms-vault.js";

/** What Papa. keeps of a workspace's subscription at Stripe. */
export interface OrgBillingInput {
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  plan: "solo" | "team" | "agency";
  /** Stripe's own word: trialing, active, past_due, canceled and so on. */
  status: string;
  extraBrands: number;
  trialEnd: string | null;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  /** Exact scheduled end from Stripe `cancel_at`, when present (may differ from `currentPeriodEnd`). */
  cancelAt?: string | null;
  /** What the plan becomes at the end of the paid month, as Stripe has it. Not there or null: no change waits. */
  pending?: { plan: OrgBillingInput["plan"]; extraBrands: number; at: string } | null;
}

export interface OrgBillingRecord extends OrgBillingInput {
  orgId: string;
  /** Stripe's ids of the disputes open on a payment of this workspace. Not there or empty: none. */
  openDisputes?: string[];
  updatedAt: string;
}

export type PlanMailKind = "trial_started" | "payment_failed" | "plan_changed" | "plan_canceled" | "dispute_opened" | "charge_soon" | "read_only_soon";
export interface PlanMailFacts {
  plan?: OrgBillingInput["plan"];
  extraBrands?: number;
  trialEnd?: string;
  /** The day a cancelled plan ends, when cancelled at period or trial end. */
  endsOn?: string;
  /** The day a workspace with an open payment becomes read-only. */
  readOnlyOn?: string;
}
/** An email about the plan that is owed. `key` names its cause: one cause owes one email. */
export interface PlanMailDraft {
  kind: PlanMailKind;
  key: string;
  facts: PlanMailFacts;
}
export interface PlanMailClaim {
  kind: PlanMailKind;
  facts: PlanMailFacts;
  to: string;
  workspaceName: string;
  /** Names this taking. Only the run that holds it can give the email back or mark it as sent. */
  token: string;
}
/** An email about the plan is not sent later than this after its cause. */
export const PLAN_MAIL_KEEP_MS = 3 * 24 * 3600_000;
/** A run that took an email and died holds it this long. It is far longer than a run can last. */
export const PLAN_MAIL_HOLD_MS = 15 * 60_000;
const PLAN_MAIL_PAGE = 1000;

/** A free plan the owner of Papa. gave the workspace by hand. `brandLimit` null: the plan's own number. */
export interface HousePlan {
  plan: OrgBillingInput["plan"];
  brandLimit: number | null;
}

/** A free trial is 30 days. The day-3 email is due from day 3 and is not sent after day 9. */
export const TRIAL_MAIL_FROM_DAYS_LEFT = 27;
export const TRIAL_MAIL_UNTIL_DAYS_LEFT = 20;
const DAY_MS = 24 * 3600_000;
/** True when a trial that ends at `trialEnd` is on day 3 to day 9. */
export function isTrialMailDue(status: string, trialEnd: string | null | undefined, now = Date.now()): boolean {
  if (status !== "trialing" || !trialEnd) return false;
  const left = new Date(trialEnd).getTime() - now;
  return left <= TRIAL_MAIL_FROM_DAYS_LEFT * DAY_MS && left > TRIAL_MAIL_UNTIL_DAYS_LEFT * DAY_MS;
}

export interface FirstDraftsMailClaim {
  to: string;
  workspaceName: string;
  trialEnd: string;
}

/** What the daily step did for a read-only workspace: took an email for its Owner, or deleted it (closed, kept 30 days). */
export type ReadOnlyKeepStep =
  | { kind: "mail"; mail: { to: string; workspaceName: string; which: "first" | "last"; deleteOn: string } }
  | { kind: "deleted" };

/**
 * What a close, a restore or a removal of a workspace does about its plan at Stripe. It runs under the
 * workspace's lock, the one a purchase and Stripe's messages take, after the store has checked the person
 * and the state, and before the store writes. When it throws nothing is written.
 * - close: `refuse` stops the close with that reason; `setup` is kept.
 * - restore: the plan it answers is kept, as Stripe has it now.
 */
export type OrgPlanStep<T> = (state: { billing: OrgBillingRecord | null; setup: OrgBillingSetup | null }) => Promise<T>;

/** The workspace's customer at Stripe and its last Checkout. */
export interface OrgBillingSetup {
  stripeCustomerId: string;
  checkoutSessionId: string | null;
  checkoutExpiresAt: string | null;
}

export interface OrgRecord {
  id: string;
  name: string;
  slug: string;
  planTier: string;
  status: string;
  role: OrgRole;
  createdAt: string;
}

type Tx = Parameters<Parameters<PapaDb["transaction"]>[0]>[0];

function billingRecord(row: typeof orgBilling.$inferSelect): OrgBillingRecord {
  return {
    orgId: row.orgId,
    stripeCustomerId: row.stripeCustomerId,
    stripeSubscriptionId: row.stripeSubscriptionId,
    plan: row.plan as OrgBillingInput["plan"],
    status: row.status,
    extraBrands: row.extraBrands,
    trialEnd: row.trialEnd ? row.trialEnd.toISOString() : null,
    currentPeriodEnd: row.currentPeriodEnd.toISOString(),
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    cancelAt: row.cancelAt?.toISOString() ?? null,
    pending:
      row.pendingPlan && row.pendingExtraBrands !== null && row.pendingAt
        ? { plan: row.pendingPlan as OrgBillingInput["plan"], extraBrands: row.pendingExtraBrands, at: row.pendingAt.toISOString() }
        : null,
    openDisputes: row.openDisputes,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The columns of org_billing for what Stripe says now. */
function billingValues(billing: OrgBillingInput) {
  return {
    stripeCustomerId: billing.stripeCustomerId,
    stripeSubscriptionId: billing.stripeSubscriptionId,
    plan: billing.plan,
    status: billing.status,
    extraBrands: billing.extraBrands,
    trialEnd: billing.trialEnd ? new Date(billing.trialEnd) : null,
    currentPeriodEnd: new Date(billing.currentPeriodEnd),
    cancelAtPeriodEnd: billing.cancelAtPeriodEnd,
    cancelAt: billing.cancelAt ? new Date(billing.cancelAt) : null,
    pendingPlan: billing.pending?.plan ?? null,
    pendingExtraBrands: billing.pending?.extraBrands ?? null,
    pendingAt: billing.pending ? new Date(billing.pending.at) : null,
    updatedAt: new Date(),
  };
}

export interface ClosedOrgRecord {
  id: string;
  name: string;
  slug: string;
  closedAt: string;
  removeAfter: string;
}

/** What a person can delete by itself: a brand, a product or an ad. */
/** The list of deleted items shows this many, newest first. A store may answer one more, which says there are more. */
export const DELETED_LIST_MAX = 200;

export const DELETABLE_KINDS = ["brand", "product", "creative"] as const;
export type DeletableKind = (typeof DELETABLE_KINDS)[number];

/** One deleted brand, product or ad, with the day it is removed for good. */
export interface DeletedItemRecord {
  id: string;
  kind: DeletableKind;
  itemId: string;
  label: string;
  deletedAt: string;
  removeAfter: string;
}

export type DeleteItemResult = { ok: true; deleted: DeletedItemRecord } | { ok: false; reason: "not_found" | "busy" };
export type RestoreItemResult =
  | { ok: true; restored: DeletedItemRecord }
  | { ok: false; reason: "not_found" | "forbidden" | "parent_deleted" | "final_exists" }
  /** The plan has no room for the brand. `limit` is the plan's number of brands. */
  | { ok: false; reason: "brand_limit"; limit: number };

/** A closed workspace is kept this long, then removed for good. The row rule in migration 0016 names the same days. */
export const ORG_KEEP_DAYS = 30;
const ORG_KEEP_MS = ORG_KEEP_DAYS * 24 * 60 * 60 * 1000;

export interface BrandSelection {
  allBrands: boolean;
  brandIds: string[];
}

/** Undefined means all brands. An empty selection grants nothing. */
export function selectedBrands(member: MembershipRecord): string[] | undefined {
  // Reviewers always need explicit assignments, even on a legacy membership with the old default.
  if (member.role === "client_reviewer") return member.brandIds ?? [];
  return member.role === "member" && member.allBrands === false ? member.brandIds ?? [] : undefined;
}

function referencedChanges(ref: BrandRef) {
  const ids = new Set(ref.changeRequestIds);
  if (ref.changeRequestId) ids.add(ref.changeRequestId);
  return ids;
}

/** Keep campaign retries idempotent without exposing whether a caller-supplied id is taken elsewhere. */
export function campaignForMember(input: CreateCampaignInput, selection?: string[]): CreateCampaignInput {
  if (!selection || !input.id) return input;
  const digest = createHash("sha256").update([input.brandId, input.productId, input.id].join(":").toLowerCase()).digest("hex");
  const id = [digest.slice(0, 8), digest.slice(8, 12), "8" + digest.slice(13, 16), "a" + digest.slice(17, 20), digest.slice(20, 32)].join("-");
  return { ...input, id };
}

export interface MembershipRecord extends Partial<BrandSelection> {
  orgId: string;
  userSub: string;
  email: string;
  role: OrgRole;
  status: string;
}

export interface ReviewMailTeam {
  workspaceName: string;
  recipients: string[];
}

/** Use the same address rules as invites. A person with two memberships gets one copy. */
function reviewMailTeam(workspaceName: string, members: Array<{ role: string; email: string }>): ReviewMailTeam {
  const recipients = new Set<string>();
  for (const member of members) {
    if (!canEditWorkspaceEntities(member.role as OrgRole)) continue;
    const email = CreateInviteInputSchema.shape.email.safeParse(member.email);
    if (email.success) recipients.add(email.data);
  }
  return { workspaceName, recipients: [...recipients] };
}

export interface InviteRecord {
  id: string;
  orgId: string;
  email: string;
  role: AssignableRole;
  status: string;
  expiresAt: string;
  createdAt: string;
}

export type MemberChange = MembershipRecord | "last_owner" | "forbidden" | null;

export function eligibleForOwnership(target: { userSub: string; role: string; status: string }, actorSub: string) {
  return target.userSub !== actorSub && target.status === "active"
    && (target.role === "member" || target.role === "admin" || target.role === "owner");
}

/** Both rows must come from the active workspace, including at the point of reset. */
export function mayResetMemberMfa(
  actor: { userSub: string; role: string; status: string } | null | undefined,
  target: { userSub: string; role: string; status: string } | null | undefined,
) {
  return actor?.status === "active" && actor.role === "owner" && target?.status === "active"
    && actor.userSub !== target.userSub && (target.role === "owner" || target.role === "admin");
}
export type InviteAcceptance = { orgId: string; role: AssignableRole } | "email_mismatch" | "already_member" | null;

const INVITE_TTL_MS = 7 * 24 * 3600_000;
/** The most invites one workspace may make in 24 hours. It stops a workspace from being used to send bulk mail. */
export const INVITES_PER_DAY = 20;

export interface BrandRecord {
  id: string;
  orgId: string;
  name: string;
  slug: string;
  /** A Google Fonts family for the words on the ads; null uses the house font. */
  fontFamily: string | null;
  accentColour: string | null;
  noLogo: boolean;
  excludedPhrases: string[];
  status: string;
  createdAt: string;
  /** Set while the brand is paused: kept whole, nothing new is made in it, and it does not count against the plan. */
  pausedAt: string | null;
}

export interface ProductRecord {
  id: string;
  orgId: string;
  brandId: string;
  name: string;
  slug: string;
  productUrl: string | null;
  summary: string;
  /** The front label's printed lines, in reading order (engine-port step 2). Null until someone gives them. */
  labelText: string | null;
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

export const KEY_SETUP_TOKEN_RE = /^papa_ks_[A-Za-z0-9_-]{32}$/;
export const KEY_SETUP_LINK_TTL_MS = 10 * 60 * 1000;
const KEY_SETUP_LINK_HOURLY_LIMIT = 10;

export interface CreatedKeySetupLink {
  id: string;
  orgId: string;
  provider: ProviderName;
  token: string;
  expiresAt: string;
}

export interface ResolvedKeySetupLink {
  id: string;
  orgId: string;
  provider: ProviderName;
  expiresAt: string;
  usedAt: string | null;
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

// One tool call can write several events through different services. Keep its verified
// identity scoped to this request, never on the shared store or in tool arguments.
const mcpActor = new AsyncLocalStorage<{ actorSub: string; aiAppName: string }>();

export function withMcpActor<T>(actorSub: string, aiAppName: string, run: () => Promise<T>): Promise<T> {
  return mcpActor.run({ actorSub, aiAppName }, run);
}

function auditMetadata(metadata: Record<string, unknown> = {}) {
  const actor = mcpActor.getStore();
  return actor ? { ...metadata, ...actor } : metadata;
}

async function insertAudit(tx: Tx, event: typeof auditEvents.$inferInsert) {
  await tx.insert(auditEvents).values({ ...event, metadata: auditMetadata(event.metadata) });
}

// Keep customer wording out of Activity, including when a replacement list has the same length.
function brandRuleAudit(input: Pick<UpdateBrandInput, "noLogo" | "excludedPhrases">) {
  return {
    ...(input.noLogo !== undefined && { noLogo: input.noLogo }),
    ...(input.excludedPhrases !== undefined && { excludedPhraseCount: input.excludedPhrases.length }),
  };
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
  look: Look | null;
  verifiedFactIds: string[];
  campaignId: string | null;
  productionState: ProductionState;
  createdAt: string;
}

interface CreativeWithBatch {
  creative: CreativeRecord;
  batch: CreativeBatchRecord;
  brand: Pick<BrandRecord, "fontFamily" | "noLogo" | "excludedPhrases">;
}

/** `drafts` holds every draft in order. `draft` is the first, for callers from before a brief made several. */
export type CreatedBatch = { batch: CreativeBatchRecord; draft: CreativeRecord; drafts: CreativeRecord[] };

export interface CampaignRecord {
  id: string;
  orgId: string;
  brandId: string;
  productId: string;
  name: string;
  targetMarket: TargetMarket;
  status: CampaignStatus;
  createdAt: string;
  updatedAt: string;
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
  /** The reason chips of a rejection (RejectKind values). Empty unless approvalState is rejected. */
  rejectKinds?: string[];
  /** Why the last image failed, in plain words. Null unless productionState is failed; a new render clears it. */
  failureReason?: string | null;
  qaStatus: QaStatus;
  qaDefects: QaDefect[];
  /** The revised scene and words of this one ad, from its refinement round. Null means: use the brief. */
  refinedScene: string | null;
  refinedHeadline: string | null;
  /** An empty string means the round removed the subline. */
  refinedSubline: string | null;
  refinementRound: number;
  /** The image before the refinement round, kept to compare. */
  previousMediaKey: string | null;
  /** On a draft: its number in the brief from 1. Null on a final and on a draft from before briefs made several. */
  draftNumber: number | null;
  /** On a draft of a brief with ideas: its idea from 0, with that idea's scene and words. */
  ideaIndex: number | null;
  ideaScene: string | null;
  ideaHeadline: string | null;
  ideaSubline: string | null;
  ideaHeadlineCase: CopyCase;
  ideaSublineCase: CopyCase;
  ideaAccentWord: string | null;
  ideaAccentColour: string | null;
  /** A Look. Kept as text, as the database holds it. */
  ideaLook: string | null;
  /** On a final only: the draft it was made from, and that draft's refinement round at that moment. */
  sourceDraftId: string | null;
  sourceRound: number | null;
  /** On a final only: the image of the draft that a person approved, at the moment the final was made. */
  sourceMediaKey: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Why a decision was not saved. stale: the image changed, or a render runs. has_final: a draft with a final
 * cannot be rejected. is_final: a final cannot be rejected (ask for changes on it, or delete it).
 */
export type ApprovalRefusal = "stale" | "has_final" | "is_final";

/**
 * An approval, a rejection and a move back to review must name the image the person saw, so two people who
 * decide at once cannot turn down an image one of them never saw. An Ask for changes keeps its own rule.
 */
function decisionNeedsSeenImage(state: SetApprovalInput["approvalState"]): boolean {
  return state !== "changes_requested";
}

/** The reason chips saved with a decision: each once, in the order given, and only on a rejection. */
function rejectKindsOf(input: SetApprovalInput): string[] {
  return input.approvalState === "rejected" ? [...new Set(input.rejectKinds ?? [])] : [];
}

/**
 * Activity for a decision. A rejection names its chips and who rejected; never the note. Reasons added to a draft
 * that is already rejected are their own entry, so one rejection is logged once.
 */
function approvalAudit(input: SetApprovalInput, actorSub: string, wasRejected: boolean) {
  if (input.approvalState !== "rejected") return { action: "creative.approval", metadata: { actorSub } };
  return { action: wasRejected ? "creative.reject_reasons" : "creative.rejected", metadata: { actorSub, kinds: rejectKindsOf(input) } };
}

type FinalSource = { stage: string; sourceDraftId: string | null; sourceRound: number | null };

export function imageVersion(mediaKey: string) {
  return createHash("sha256").update(mediaKey).digest("hex").slice(0, 32);
}

/** The storage key stays in the service. The browser gets a short-lived link and the image version. */
interface ReviewAd {
  id: string;
  brandId: string;
  batchId: string;
  briefTitle: string;
  stage: "draft" | "final";
  approvalState: string;
  mediaKey: string;
  canApprove: boolean;
}

type ReviewResult = ReviewAd | "view_only" | "stale" | null;

type ReviewCandidate = FinalSource & {
  id: string;
  batchId: string;
  mediaKey: string | null;
  qaStatus: string;
  approvalState: string;
  productionState: string;
};

/** An assignment covers finals. A draft also needs team approval and a live link for its brief. */
function reviewAds(
  candidates: ReviewCandidate[],
  batches: { id: string; title: string; brandId: string }[],
  shares: { batchId: string; canApprove: boolean }[],
): ReviewAd[] {
  const briefs = new Map(batches.map((b) => [b.id, b]));
  const shared = new Map<string, boolean>();
  for (const link of shares) shared.set(link.batchId, link.canApprove || shared.get(link.batchId) === true);
  const finals = new Set(candidates.filter((ad) => ad.stage === "final").map((ad) => ad.sourceDraftId));
  const ads: ReviewAd[] = [];
  for (const ad of forClientReview(candidates)) {
    const batch = briefs.get(ad.batchId);
    if (!batch || !ad.mediaKey || ad.qaStatus !== "pass") continue;
    if (ad.productionState !== "review_ready" && ad.productionState !== "completed") continue;
    if (ad.stage === "draft") {
      if (ad.approvalState !== "approved" || finals.has(ad.id) || !shared.has(batch.id)) continue;
    } else if (ad.stage !== "final") continue;
    ads.push({
      id: ad.id, brandId: batch.brandId, batchId: batch.id, briefTitle: batch.title, stage: ad.stage,
      approvalState: ad.approvalState, mediaKey: ad.mediaKey, canApprove: ad.stage === "final" || shared.get(batch.id) === true,
    });
  }
  return ads;
}

/** What a client on a review link sees: never a draft the team rejected, and only the newest final of each draft. */
export function forClientReview<T extends FinalSource & { approvalState: string; qaStatus: string }>(list: T[]): T[] {
  // A client sees neither a draft the team rejected nor one that failed a check (a wrong label word, for example).
  return withoutEarlierFinals(list).filter((c) => c.approvalState !== "rejected" && c.qaStatus !== "fail");
}

/** How many printed lines a label text holds. The audit keeps the count, not the customer's words. */
export function labelLineCount(text: string | null): number {
  return text ? text.split(/\r?\n/).filter((l) => l.trim()).length : 0;
}

/**
 * The list without the earlier finals of a draft: where a draft has several finals, only the one of its
 * newest round stays. Drafts, and a final with no known draft, stay.
 */

export function withoutEarlierFinals<T extends FinalSource>(list: T[]): T[] {
  return list.filter(
    (c) =>
      c.stage !== "final" ||
      !c.sourceDraftId ||
      !list.some((o) => o.stage === "final" && o.sourceDraftId === c.sourceDraftId && (o.sourceRound ?? 0) > (c.sourceRound ?? 0)),
  );
}

/** Why a refinement round was refused. */
export type RenderRefusal = "busy" | "final_made" | "earlier_final";
export type RefineRefusal = "not_found" | "not_draft" | "no_image" | "round_used" | "busy" | "no_headline" | "change_request_not_found";

export function copyOf(
  creative: Pick<CreativeRecord, "refinedHeadline" | "refinedSubline"> & Partial<Pick<CreativeRecord, "ideaHeadline" | "ideaSubline">>,
  batch: Pick<CreativeBatchRecord, "headline" | "subline">,
) {
  return {
    headline: creative.refinedHeadline ?? creative.ideaHeadline ?? batch.headline,
    subline: creative.refinedSubline === null ? (creative.ideaSubline ?? batch.subline) : creative.refinedSubline || null,
  };
}

// Older finals have no source ID. Use the same approved image for queue checks and the file copy.
export function sourceForFinal(final: CreativeRecord, drafts: CreativeRecord[]) {
  return drafts.find((c) => c.stage === "draft" && (
    final.sourceDraftId ? c.id === final.sourceDraftId : c.approvalState === "approved" && c.mediaKey
  ));
}

type PromotionResult =
  | { ok: true; finalCreative: CreativeRecord }
  | { ok: false; reason: string; code?: "copy_excluded" };

const EXCLUDED_PROMOTION = { ok: false, code: "copy_excluded", reason: COPY_EXCLUDED } as const;

// A final copies a previously approved image. Only a new draft places a logo.
type RenderRules = {
  brandId: string;
  noLogo?: boolean;
  copy?: ReturnType<typeof copyOf>;
};

export class RenderRefusedError extends Error {}

function checkRenderRules(brand: Pick<BrandRecord, "noLogo" | "excludedPhrases"> | undefined, rules: RenderRules) {
  if (!brand) throw new RenderRefusedError("The brand was removed during rendering.");
  if (rules.noLogo !== undefined && brand.noLogo !== rules.noLogo) {
    throw new RenderRefusedError("The brand's logo setting changed. Make the draft again.");
  }
  if (rules.copy && copyIsExcluded(brand.excludedPhrases, rules.copy.headline, rules.copy.subline)) {
    throw new RenderRefusedError(COPY_EXCLUDED);
  }
}

/** The scene and words an ad is made from: its own revised ones first, then its idea, then the brief. */
export function briefOf(
  creative: Pick<CreativeRecord, "refinedScene" | "refinedHeadline" | "refinedSubline"> &
    Partial<Pick<CreativeRecord, "ideaScene" | "ideaHeadline" | "ideaSubline" | "ideaLook">>,
  batch: Pick<CreativeBatchRecord, "prompt" | "headline" | "subline"> & Partial<Pick<CreativeBatchRecord, "look">>,
): { scene: string; headline: string | null; subline: string | null; look: Look | null } {
  return {
    look: (creative.ideaLook as Look | null | undefined) ?? batch.look ?? null,
    scene: creative.refinedScene ?? creative.ideaScene ?? batch.prompt,
    ...copyOf(creative, batch),
  };
}

const NOT_REFINED = {
  refinedScene: null, refinedHeadline: null, refinedSubline: null, refinementRound: 0, previousMediaKey: null,
  draftNumber: null, ideaIndex: null, ideaScene: null, ideaHeadline: null, ideaSubline: null, ideaLook: null,
  ideaHeadlineCase: "auto", ideaSublineCase: "auto", ideaAccentWord: null, ideaAccentColour: null,
  sourceDraftId: null, sourceRound: null, sourceMediaKey: null,
} as const;

const RENDER_STUCK_AFTER_MS = 15 * 60 * 1000;

/** The same rule as renderIsRunning, for a statement: no decision lands while a new image is being made. */
const NO_RENDER_RUNNING = sql`NOT (${creatives.productionState} = 'queued' AND ${creatives.updatedAt} > now() - interval '15 minutes')`;

type DraftNow = { refinementRound: number; mediaKey: string | null; productionState: string; updatedAt: string | Date };

/**
 * True when the draft still shows the image this final was made from: the same round, the same image, and
 * no new image on the way. Only then can the final be made (again); otherwise it keeps the image it has.
 */
export function finalIsOfCurrentDraft(
  final: Pick<CreativeRecord, "sourceRound" | "sourceMediaKey">,
  draft: DraftNow | null | undefined,
): boolean {
  if (!draft || final.sourceMediaKey === null) return false;
  return (
    draft.mediaKey === final.sourceMediaKey &&
    draft.refinementRound === final.sourceRound &&
    !renderIsRunning(draft.productionState, draft.updatedAt)
  );
}

/** A queued render blocks a second one, so one image is paid for once. A job stuck for 15 minutes can be sent again. */
function renderIsRunning(productionState: string, updatedAt: string | Date): boolean {
  return productionState === "queued" && Date.now() - new Date(updatedAt).getTime() < RENDER_STUCK_AFTER_MS;
}

function canReviewImage(creative: { mediaKey: string | null; productionState: string }, input: RecordQaResultInput): boolean {
  return creative.mediaKey === input.reviewedMediaKey &&
    (creative.productionState === "review_ready" || creative.productionState === "completed");
}

function reviewedDefects(stored: QaDefect[], treatment: string, input: RecordQaResultInput): QaDefect[] {
  const defects = [...stored.filter(isRenderDefect), ...input.defects];
  if (treatment === "headline") {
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
  return defects;
}

/** A failed replacement leaves the approved image available. A new final can start approved with no image. */
function renderFailureFields(creative: { approvalState: string; mediaKey: string | null }, reason: string) {
  return creative.approvalState === "approved" && creative.mediaKey
    ? { productionState: "review_ready" as const, failureReason: null }
    : { productionState: "failed" as const, failureReason: reason };
}

export interface RenderJobRecord {
  id: string;
  orgId: string;
  kind: string;
  targetId: string;
  status: string;
  createdAt: string;
}

export interface ShareLinkRecord {
  id: string;
  orgId: string;
  batchId: string;
  label: string;
  status: string;
  canApprove: boolean;
  expiresAt: string;
  createdAt: string;
  revokedAt: string | null;
  /** True when Papa. keeps the link encrypted, so it can be copied again. False for a link made before that. */
  copyable: boolean;
}

/** The answer to a copy of a review link. */
export type ShareLinkCopy =
  | { ok: true; rawToken: string }
  | { ok: false; reason: "not_found" | "inactive" | "not_kept" };

export interface PublicShareView {
  label: string;
  canApprove: boolean;
  expiresAt: string;
  batch: {
    id: string;
    title: string;
    treatment: Treatment;
    headline: string | null;
    subline: string | null;
  };
  creatives: Array<{
    id: string;
    stage: CreativeStage;
    treatment: Treatment;
    width: number;
    height: number;
    productionState: ProductionState;
    qaStatus: QaStatus;
    approvalState: ApprovalState;
    /** For the server only. The route signs it and never returns it. */
    mediaKey: string | null;
  }>;
}

export type ExportRequester = { actorSub: string; via: "workspace" | "ai_app" };
export type ExportOutcome = "ok" | "failed";

export interface ExportRequestRecord {
  id: string;
  orgId: string;
  scope: string;
  batchId: string | null;
  status: string;
  artifactKey: string | null;
  createdAt: string;
  completedAt: string | null;
}

export type ExportSummary = Omit<ExportRequestRecord, "artifactKey">;

function exportSummary(row: ExportRequestRecord): ExportSummary {
  const { id, orgId, scope, batchId, status, createdAt, completedAt } = row;
  return { id, orgId, scope, batchId, status, createdAt, completedAt };
}

function exportRecord(row: typeof exportRequests.$inferSelect): ExportRequestRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    scope: row.scope,
    batchId: row.batchId,
    status: row.status,
    artifactKey: row.artifactKey,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

export interface VisualReferenceRecord {
  id: string;
  orgId: string;
  brandId: string;
  productId: string | null;
  kind: VisualReferenceKind;
  label: string;
  mediaKey: string;
  contentType: string;
  width: number | null;
  height: number | null;
  aspectRatio: string | null;
  status: VisualReferenceStatus;
  createdAt: string;
}

export interface SearchOutboxRecord {
  id: string;
  orgId: string;
  entityType: SearchEntityType;
  entityId: string;
  operation: "upsert" | "delete";
  payload: Record<string, unknown>;
  status: "pending" | "indexed" | "failed" | "dead_letter";
  attempts: number;
  lastError: string | null;
  createdAt: string;
  processedAt: string | null;
}

export interface SearchHit {
  entityType: SearchEntityType;
  entityId: string;
  brandId: string | null;
  title: string;
  snippet: string;
  metadata: Record<string, unknown>;
}

function extForContentType(contentType: string): string {
  if (contentType === "image/jpeg") return "jpg";
  if (contentType === "image/webp") return "webp";
  return "png";
}

function brandOut(row: typeof brands.$inferSelect): BrandRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    name: row.name,
    slug: row.slug,
    fontFamily: row.fontFamily,
    accentColour: row.accentColour,
    noLogo: row.noLogo,
    excludedPhrases: row.excludedPhrases,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    pausedAt: row.pausedAt ? row.pausedAt.toISOString() : null,
  };
}

function brandSearchPayload(b: Pick<BrandRecord, "id" | "orgId" | "name" | "slug">): Record<string, unknown> {
  return { orgId: b.orgId, brandId: b.id, name: b.name, slug: b.slug };
}

function productSearchPayload(
  p: Pick<ProductRecord, "id" | "orgId" | "brandId" | "name" | "slug" | "summary">,
): Record<string, unknown> {
  return { orgId: p.orgId, brandId: p.brandId, name: p.name, slug: p.slug, summary: p.summary };
}

function factSearchPayload(
  f: Pick<BrandFactRecord, "id" | "orgId" | "brandId" | "productId" | "claim" | "verified">,
): Record<string, unknown> {
  return { orgId: f.orgId, brandId: f.brandId, productId: f.productId, claim: f.claim, verified: f.verified };
}

function visualRefSearchPayload(
  r: Pick<VisualReferenceRecord, "id" | "orgId" | "brandId" | "productId" | "kind" | "label" | "status">,
): Record<string, unknown> {
  return {
    orgId: r.orgId,
    brandId: r.brandId,
    productId: r.productId,
    kind: r.kind,
    label: r.label,
    status: r.status,
  };
}

function brandHit(b: Pick<BrandRecord, "id" | "name" | "slug">): SearchHit {
  return {
    entityType: "brand",
    entityId: b.id,
    brandId: b.id,
    title: b.name,
    snippet: `Brand (${b.slug})`,
    metadata: { slug: b.slug },
  };
}

function productHit(p: Pick<ProductRecord, "id" | "brandId" | "name" | "slug" | "summary">): SearchHit {
  return {
    entityType: "product",
    entityId: p.id,
    brandId: p.brandId,
    title: p.name,
    snippet: p.summary || p.slug,
    metadata: { slug: p.slug },
  };
}

function factHit(
  f: Pick<BrandFactRecord, "id" | "brandId" | "productId" | "claim" | "sourceQuote" | "verified">,
): SearchHit {
  return {
    entityType: "fact",
    entityId: f.id,
    brandId: f.brandId,
    title: f.claim,
    snippet: f.sourceQuote || (f.verified ? "Verified fact" : "Unverified claim"),
    metadata: { verified: f.verified, productId: f.productId },
  };
}

function visualRefHit(
  r: Pick<VisualReferenceRecord, "id" | "brandId" | "productId" | "kind" | "label" | "status">,
): SearchHit {
  return {
    entityType: "visual_reference",
    entityId: r.id,
    brandId: r.brandId,
    title: r.label,
    snippet: `${r.kind} · ${r.status}`,
    metadata: { kind: r.kind, status: r.status, productId: r.productId },
  };
}

function filterHits(docs: SearchHit[], input: SearchQueryInput): SearchHit[] {
  const q = input.q.toLowerCase();
  const allow = input.entityTypes ? new Set(input.entityTypes) : null;
  return docs
    .filter((d) => {
      if (allow && !allow.has(d.entityType)) return false;
      if (input.brandId && d.brandId !== input.brandId) return false;
      return d.title.toLowerCase().includes(q) || d.snippet.toLowerCase().includes(q);
    })
    .slice(0, input.limit);
}

/** Tries of the "lost your phone" form for one address in one hour. */
export const MFA_RECOVERY_TRIES = 5;
const MFA_RECOVERY_WINDOW_MS = 60 * 60 * 1000;
/** An inbox code lasts this long, allows this many tries, and this many are sent to one person in an hour. */
const MFA_INBOX_CODE_TTL_MS = 10 * 60 * 1000;
export const MFA_INBOX_CODE_TRIES = 5;
/** A link that one request works through is held from the next for this long. A request that died gives it back by then. */
const MFA_UNDO_CLAIM_MS = 60_000;
export const MFA_INBOX_CODE_SENDS = 5;

function hashShareToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function generateInviteToken(): string {
  return `papa_inv_${randomBytes(24).toString("base64url")}`;
}

function generateShareToken(): string {
  return `papa_sh_${randomBytes(24).toString("base64url")}`;
}

/** Thrown inside a delete so the transaction keeps nothing: an image of one of the ads is being made. */
class ItemBusyError extends Error {}

export class AccountDeletedError extends Error {}

// A changed address or a membership added during the lookup may be newer than the Cognito response.
// If either disagrees, fail the whole sync. The form can retry and the next workspace load tries again.
function emailChanges<T extends { orgId: string; email: string }>(before: Map<string, string>, current: T[], email: string) {
  const changes = current.filter((member) => member.email !== email);
  if (changes.some((member) => before.get(member.orgId) !== member.email)) throw new Error("account_email_changed");
  return changes;
}

export class SlugConflictError extends Error {
  constructor(slug: string) {
    super(`Organisation slug already exists: ${slug}`);
    this.name = "SlugConflictError";
  }
}

/** The keys of an update that carry a value. An absent key is left as it is. */
function definedOnly<T extends object>(input: T): Partial<T> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** One point a person asked to change on one ad. */
export interface ChangeRequestRecord {
  id: string;
  orgId: string;
  creativeId: string;
  category: ChangeCategory;
  note: string | null;
  /** The image the person saw when they asked. */
  mediaKey: string | null;
  status: ChangeRequestStatus;
  /** "workspace": a person or an AI of the workspace, actor is their id. "review_link": a client, actor is the link name. */
  source: "workspace" | "review_link";
  actor: string;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export type ChangeRequestFilter = { creativeId?: string; batchId?: string };

function changeRequestOf(row: typeof changeRequests.$inferSelect): ChangeRequestRecord {
  return {
    ...row,
    category: row.category as ChangeCategory,
    status: row.status as ChangeRequestStatus,
    source: row.source as ChangeRequestRecord["source"],
    createdAt: row.createdAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
  };
}

/** True when the points name an image version and the ad now shows another: the person did not see this image. */
function pointsAreStale(input: SetApprovalInput, mediaKey: string | null): boolean {
  return pointsOf(input).length > 0 && input.reviewedMediaKey !== undefined && input.reviewedMediaKey !== mediaKey;
}

/** The points of an "ask for changes". Any other decision carries none. */
function pointsOf(input: SetApprovalInput): ChangePoint[] {
  return input.approvalState === "changes_requested" ? (input.changes ?? []) : [];
}

function campaignOf(row: typeof campaigns.$inferSelect): CampaignRecord {
  return {
    ...row,
    targetMarket: row.targetMarket as TargetMarket,
    status: row.status as CampaignStatus,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Saves the points of one "ask for changes" in the transaction of the decision, with one audit entry. */
async function insertChangeRequests(
  tx: Parameters<Parameters<PapaDb["transaction"]>[0]>[0],
  creative: { id: string; orgId: string },
  points: ChangePoint[],
  source: ChangeRequestRecord["source"],
  actor: string,
  // The image version the person named. Null when they named none.
  seenMediaKey: string | null,
): Promise<void> {
  if (points.length === 0) return;
  await tx.insert(changeRequests).values(
    points.map((point) => ({
      orgId: creative.orgId,
      creativeId: creative.id,
      category: point.category,
      note: point.note || null,
      mediaKey: seenMediaKey,
      source,
      actor,
    })),
  );
  await insertAudit(tx, {
    orgId: creative.orgId,
    action: "change_request.create",
    targetType: "creative",
    targetId: creative.id,
    outcome: "ok",
    metadata: {
      ...(source === "workspace" ? { actorSub: actor } : { shareLabel: actor }),
      categories: points.map((p) => p.category),
    },
  });
}

const FINAL_EXISTS = "This image of the draft already has a final. Change the draft to make a new one.";
const NO_IMAGE_FOR_FINAL = "Final promotion blocked: this draft has no image yet.";

/** Thrown inside the refinement transaction to undo it when a named change request does not fit. */
class RefineRollback extends Error {}

/**
 * The reason a refinement round cannot start on this ad, or null when it can.
 * A draft has one round. After that, a round is free only when the image the draft has now was made
 * final, and that final has its image: a change after a final. So the next change waits for the next final.
 */
function refineRefusal(
  creative: { stage: string; treatment: string; mediaKey: string | null; refinementRound: number; productionState: string; updatedAt: string },
  input: RefineCreativeInput,
  finalOfImage: { mediaKey: string | null; productionState: string; updatedAt: string | Date } | undefined,
): RefineRefusal | null {
  if (creative.stage !== "draft") return "not_draft";
  if (renderIsRunning(creative.productionState, creative.updatedAt)) return "busy";
  if (!creative.mediaKey) return "no_image";
  // A final that is being made needs the draft as it is.
  if (finalOfImage && renderIsRunning(finalOfImage.productionState, finalOfImage.updatedAt)) return "busy";
  // Only a final that has its image counts: a final that was never made opens no round.
  if (creative.refinementRound >= INCLUDED_REFINEMENT_ROUNDS && !finalOfImage?.mediaKey) return "round_used";
  if (creative.treatment !== "headline" && (input.headline !== undefined || input.subline !== undefined)) return "no_headline";
  return null;
}

/** What a new draft keeps of its place in the brief: its number, and its idea with that idea's scene and words. */
function ideaFields(planned: PlannedDraft, accentColour: string | null) {
  return {
    draftNumber: planned.draftNumber,
    ideaIndex: planned.ideaIndex,
    ideaScene: planned.idea?.scene ?? null,
    ideaHeadline: planned.idea?.headline ?? null,
    ideaSubline: planned.idea?.subline ?? null,
    ideaHeadlineCase: planned.idea?.headlineCase ?? "auto",
    ideaSublineCase: planned.idea?.sublineCase ?? "auto",
    ideaAccentWord: planned.idea?.accentWord ?? null,
    ideaAccentColour: planned.idea?.accentWord ? accentColour : null,
    ideaLook: planned.idea?.look ?? null,
  };
}

/** The words a round gives. A field the round does not name is left out. */
export function refinedWords(input: Pick<RefineCreativeInput, "headline" | "subline">) {
  return {
    ...(input.headline !== undefined ? { refinedHeadline: input.headline } : {}),
    ...(input.subline !== undefined ? { refinedSubline: input.subline } : {}),
  };
}

/**
 * What a refinement round writes on the ad. A field the round does not name keeps its value.
 * The decision on the earlier image ends here: the new image needs its own.
 */
function refinedFields(creative: { mediaKey: string | null; refinementRound: number }, input: RefineCreativeInput) {
  return {
    ...(input.scene !== undefined ? { refinedScene: input.scene } : {}),
    ...refinedWords(input),
    refinementRound: creative.refinementRound + 1,
    previousMediaKey: creative.mediaKey,
    approvalState: "pending" as const,
    approvalNote: null,
    rejectKinds: [],
  };
}

/** Activity names what the round changed, never the words themselves. */
function refineAudit(actorSub: string, jobId: string, input: RefineCreativeInput) {
  return {
    actorSub,
    jobId,
    changed: (["scene", "headline", "subline"] as const).filter((field) => input[field] !== undefined),
    changeRequests: new Set(input.changeRequestIds).size,
  };
}

export interface PapaStore {
  getMembership(orgId: string, userSub: string): Promise<MembershipRecord | null>;
  listUserOrgs(userSub: string): Promise<OrgRecord[]>;
  /** Only the verified address read from Cognito can replace a membership email. */
  syncAccountEmail(userSub: string, readVerified: () => Promise<string | null>): Promise<string | null>;
  /** Removes access and queues Cognito deletion in one transaction. False means a sole active Owner. */
  beginAccountDeletion(userSub: string): Promise<boolean>;
  pendingAccountDeletions(): Promise<string[]>;
  finishAccountDeletion(userSub: string): Promise<void>;
  /** Replaces all recovery codes of the person with these hashes. */
  replaceMfaRecoveryCodes(userSub: string, codeHashes: string[]): Promise<void>;
  /** How many codes the person can still use. */
  countMfaRecoveryCodes(userSub: string): Promise<number>;
  /** Spends one code. True once per code, even when two requests race. */
  useMfaRecoveryCode(userSub: string, codeHash: string): Promise<boolean>;
  /** Gives a spent code back, when the step after it failed. */
  restoreMfaRecoveryCode(userSub: string, codeHash: string): Promise<void>;
  /**
   * Call it once the app is off. Ends the person's other codes (the paper list must not switch a new app off)
   * and writes "Recovery code used" to Activity of each workspace the person is in.
   */
  finishMfaRecovery(userSub: string): Promise<void>;
  /** Records one try for this address. False when the address has had its tries for the hour. */
  allowMfaRecoveryAttempt(emailHash: string): Promise<boolean>;
  /** Keeps this code as the person's one open inbox code. False when the person has had their codes for the hour. */
  issueMfaInboxCode(userSub: string, codeHash: string): Promise<boolean>;
  /** True once for the open code. A wrong code counts as a try; after the last try the code is dead. */
  useMfaInboxCode(userSub: string, codeHash: string): Promise<boolean>;
  /** Gives a used inbox code back, when the step after it failed. */
  restoreMfaInboxCode(userSub: string, codeHash: string): Promise<void>;
  /** Keeps a "This was not me" link, by its hash, for this long. */
  addMfaUndoLink(userSub: string, tokenHash: string, ttlMs: number): Promise<void>;
  /** Remembers a proved device, by its hash, for this long. A person keeps the newest `max`. */
  addTrustedDevice(userSub: string, tokenHash: string, ttlMs: number, max: number): Promise<void>;
  /** True when this person proved this device and it has not ended. */
  hasTrustedDevice(userSub: string, tokenHash: string): Promise<boolean>;
  /** Forgets every device of this person. */
  clearTrustedDevices(userSub: string): Promise<void>;
  /**
   * Claims a good link of this person for one request, for 60 seconds: a second call in that time answers false.
   * `finishMfaUndo` ends the link; `releaseMfaUndoLink` gives it back.
   */
  claimMfaUndoLink(userSub: string, tokenHash: string): Promise<boolean>;
  /** Gives a claimed link back after a fault, so the person can use it again at once. */
  releaseMfaUndoLink(userSub: string, tokenHash: string): Promise<void>;
  /**
   * Call it once the app is off through a link. Ends the person's recovery codes, inbox code and links, and
   * writes "Authenticator app switched off by email link" to Activity of each workspace the person is in.
   */
  finishMfaUndo(userSub: string): Promise<void>;
  createOrg(ownerSub: string, ownerEmail: string, input: CreateOrgInput): Promise<OrgRecord>;

  listBrands(orgId: string, selection?: string[]): Promise<BrandRecord[]>;
  /** Throws `BrandLimitError`, with nothing written, when the plan has no room for one more brand. */
  createBrand(orgId: string, actorSub: string, input: CreateBrandInput): Promise<BrandRecord>;
  /** How many brands of the workspace are not deleted and not paused: the ones that count against the plan. */
  countBrands(orgId: string, selection?: string[]): Promise<number>;
  /**
   * How many briefs of the workspace have an image being made at this moment. An image asked for in one brief
   * more than the fair-use guard lets through is refused with `BriefLimitError`, by `queueRenderJob` and `refineCreative`.
   */
  countBriefsInMaking(orgId: string, selection?: string[]): Promise<number>;
  /** How many brands of the workspace are paused. */
  countPausedBrands(orgId: string, selection?: string[]): Promise<number>;
  /**
   * Why a change that names this brand, or something in it, is refused. "over": the workspace has more open
   * brands than its plan has room for, so nothing new is made in any brand. "paused": this brand is paused.
   * Null: the change may go on.
   */
  brandHold(orgId: string, ref: BrandRef): Promise<BrandHold | null>;
  /** Every id must resolve to an assigned brand. Missing and hidden ids have the same answer. */
  allowsBrandRefs(orgId: string, selection: string[], ref: BrandRef): Promise<boolean>;
  /**
   * The Owner's pick: these brands stay open and every other brand of the workspace is paused. Refused, with
   * nothing written, when the plan sets no number, has room for fewer, or a brand is not one of the workspace's.
   */
  setOpenBrands(orgId: string, actorSub: string, brandIds: string[]): Promise<OpenBrandsResult>;
  updateBrand(orgId: string, actorSub: string, brandId: string, input: UpdateBrandInput): Promise<BrandRecord | null>;

  listProducts(orgId: string, brandId?: string, selection?: string[]): Promise<ProductRecord[]>;
  createProduct(orgId: string, actorSub: string, input: CreateProductInput): Promise<ProductRecord | null>;
  /** Null when the product is not in the workspace. */
  updateProduct(orgId: string, actorSub: string, productId: string, input: UpdateProductInput): Promise<ProductRecord | null>;

  listFacts(orgId: string, brandId: string, selection?: string[]): Promise<BrandFactRecord[]>;
  addFact(orgId: string, actorSub: string, input: AddBrandFactInput): Promise<BrandFactRecord | null>;

  listByokKeys(orgId: string): Promise<ByokKeySummary[]>;
  storeByokKey(orgId: string, actorSub: string, input: StoreByokKeyInput): Promise<ByokKeySummary>;
  /** Null when the workspace has hit the hourly limit for key setup links. */
  createKeySetupLink(orgId: string, actorSub: string, provider: ProviderName): Promise<CreatedKeySetupLink | null>;
  /** Resolves a key setup link by raw token (hashed before lookup). Null when unknown. */
  resolveKeySetupLink(rawToken: string): Promise<ResolvedKeySetupLink | null>;
  /** Atomically marks the setup link used and stores the encrypted BYOK key. Null if invalid, expired, or already used. */
  storeByokKeyWithSetupLink(
    orgId: string,
    actorSub: string,
    input: StoreByokKeyInput,
    rawToken: string,
  ): Promise<ByokKeySummary | null>;
  deleteByokKey(orgId: string, actorSub: string, provider: ProviderName): Promise<boolean>;
  getDecryptedByokKey(orgId: string, provider: ProviderName): Promise<string | null>;

  listAgentGrants(orgId: string): Promise<AgentGrantRecord[]>;
  findActiveAgentGrant(orgId: string, grantIdOrClientUrl?: string): Promise<AgentGrantRecord | null>;
  createAgentGrant(orgId: string, actorSub: string, input: CreateAgentGrantInput): Promise<AgentGrantRecord>;
  revokeAgentGrant(orgId: string, actorSub: string, grantId: string): Promise<boolean>;
  /**
   * Leaves one active record of the app in the workspace, with this access. A record with another access is
   * revoked in the same step, so the app is never left with two records or with none.
   */
  setAgentGrantAccess(orgId: string, actorSub: string, input: CreateAgentGrantInput): Promise<{ grant: AgentGrantRecord; created: boolean }>;

  listCampaigns(orgId: string, brandId?: string, selection?: string[]): Promise<CampaignRecord[]>;
  /** Null when the product is not a product of the brand in this workspace. */
  createCampaign(orgId: string, actorSub: string, input: CreateCampaignInput): Promise<CampaignRecord | null | "campaign_id_taken">;
  updateCampaign(
    orgId: string,
    actorSub: string,
    campaignId: string,
    input: UpdateCampaignInput,
  ): Promise<CampaignRecord | null>;
  listBatches(orgId: string, brandId?: string, selection?: string[]): Promise<CreativeBatchRecord[]>;
  /** Null when the product or a fact does not fit. A campaign must be active and for the same brand and product. */
  createBatch(
    orgId: string,
    actorSub: string,
    input: CreateBatchInput,
  ): Promise<CreatedBatch | null | "campaign_not_found" | "accent_colour_missing" | "copy_excluded">;
  listCreatives(orgId: string, batchId?: string, selection?: string[]): Promise<CreativeRecord[]>;
  recordQaResult(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: RecordQaResultInput,
  ): Promise<CreativeRecord | "stale" | null>;
  setCreativeApproval(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: SetApprovalInput,
  ): Promise<CreativeRecord | ApprovalRefusal | null>;
  promoteToFinal(
    orgId: string,
    actorSub: string,
    creativeId: string,
  ): Promise<PromotionResult>;

  /** Newest first. With no filter, every change request of the workspace. */
  listChangeRequests(orgId: string, filter?: ChangeRequestFilter, selection?: string[]): Promise<ChangeRequestRecord[]>;
  /** Marks one change request open, done or dismissed. */
  resolveChangeRequest(
    orgId: string,
    actorSub: string,
    changeRequestId: string,
    status: ChangeRequestStatus,
  ): Promise<ChangeRequestRecord | null>;

  getCreativeWithBatch(
    orgId: string,
    creativeId: string,
  ): Promise<CreativeWithBatch | null>;
  /**
   * "final_made": a draft whose image has a final keeps that image; it is changed by a refinement round.
   * "earlier_final": a final whose draft no longer shows the image it was made from.
   */
  queueRenderJob(orgId: string, actorSub: string, creativeId: string): Promise<RenderJobRecord | RenderRefusal | null>;
  /**
   * One refinement round on a draft: saves the revised scene or words, keeps the image to compare, marks the named
   * change requests done and queues the new image. All in one step, or nothing.
   */
  refineCreative(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: RefineCreativeInput,
  ): Promise<{ job: RenderJobRecord; creative: CreativeRecord } | RefineRefusal>;
  claimRenderJob(orgId: string, jobId: string): Promise<boolean>;
  completeRenderJob(
    orgId: string,
    jobId: string,
    creativeId: string,
    mediaKey: string,
    qaDefects: QaDefect[],
    qaStatus: QaStatus,
    rules?: RenderRules,
    // Answers the image kept from before a refinement round, read in the same step, so the caller never deletes it.
  ): Promise<{ previousMediaKey: string | null }>;
  failRenderJob(orgId: string, jobId: string, creativeId: string, reason: string): Promise<void>;

  setMemberBrands(orgId: string, actorSub: string, targetSub: string, selection: BrandSelection): Promise<MembershipRecord | "forbidden" | null>;
  listMembers(orgId: string): Promise<MembershipRecord[]>;
  /** Returns the workspace name, or null for a missing or closed workspace or an ineligible caller or target. */
  resetMemberMfa(orgId: string, actorSub: string, targetSub: string, reset: () => Promise<void>): Promise<string | null>;
  /** Returns the workspace name after committing both roles and the Activity entry. */
  transferOwnership(orgId: string, actorSub: string, targetSub: string): Promise<string | null>;
  /** Look up the active team at delivery time, after a client decision commits. */
  getReviewMailTeam(orgId: string, batchId?: string): Promise<ReviewMailTeam | null>;
  /** Refuses with "last_owner" when the change would leave the workspace with no Owner. */
  setMemberRole(orgId: string, actorSub: string, targetSub: string, role: AssignableRole): Promise<MemberChange>;
  removeMember(orgId: string, actorSub: string, targetSub: string): Promise<MemberChange>;
  listInvites(orgId: string): Promise<InviteRecord[]>;
  /** The store reads the actor's role again at the write. "forbidden" means the role no longer allows it. */
  createInvite(
    orgId: string,
    actorSub: string,
    input: CreateInviteInput,
  ): Promise<{ invite: InviteRecord; rawToken: string } | "forbidden" | "rate_limited">;
  revokeInvite(orgId: string, actorSub: string, inviteId: string): Promise<InviteRecord | "forbidden" | null>;
  /** The token is the credential, and it works once, only for the invited email. */
  acceptInvite(rawToken: string, userSub: string, verifiedEmail: string): Promise<InviteAcceptance>;

  listShareLinks(orgId: string, batchId?: string, selection?: string[]): Promise<ShareLinkRecord[]>;
  createShareLink(
    orgId: string,
    actorSub: string,
    input: CreateShareLinkInput,
  ): Promise<{ share: ShareLinkRecord; rawToken: string } | null>;
  revokeShareLink(orgId: string, actorSub: string, shareId: string): Promise<ShareLinkRecord | null>;
  /** The link again, for a person of the workspace. Only a link in force, made after 0032_share_link_copy.sql. */
  copyShareLink(orgId: string, actorSub: string, shareId: string): Promise<ShareLinkCopy>;
  getPublicShareView(rawToken: string): Promise<PublicShareView | null>;
  /** The workspace of a review link that is in force, or null. For the server only: it is never sent to the client. */
  getShareOrgId(rawToken: string): Promise<string | null>;
  listReviewAds(orgId: string, brandIds: string[]): Promise<ReviewAd[]>;
  decideReview(orgId: string, actorSub: string, creativeId: string, input: ShareDecisionInput, billingLock: boolean): Promise<ReviewResult>;
  /**
   * A decision made by the holder of an active review link, on a creative of the shared brief only.
   * `refuseEndedPlan`: the plan is read with the workspace's row held, in the same step as the write, so a
   * plan that ends at that moment cannot let a decision through. A read-only workspace answers "view_only".
   */
  setCreativeApprovalByShare(
    rawToken: string,
    creativeId: string,
    input: SetApprovalInput,
    options?: { refuseEndedPlan?: boolean },
  ): Promise<CreativeRecord | "stale" | "view_only" | null>;

  listExports(orgId: string): Promise<ExportSummary[]>;
  getExport(orgId: string, exportId: string): Promise<ExportRequestRecord | null>;
  /** Reserve a private key. Only a completed export can be listed or downloaded. */
  beginExport(orgId: string, input: CreateExportInput): Promise<ExportRequestRecord | null>;
  /** Only the pending request can make this transition, together with its one Activity entry. */
  finishExport(orgId: string, exportId: string, asked: ExportRequester, outcome: ExportOutcome): Promise<ExportSummary | null>;
  deleteFailedExport(orgId: string, exportId: string): Promise<void>;
  buildExportBundle(
    orgId: string,
    scope: "org_snapshot" | "batch_pack",
    batchId: string | null,
  ): Promise<Record<string, unknown>>;
  collectOrgMediaKeys(orgId: string): Promise<string[]>;
  /**
   * Closes a workspace: nobody can open it, its provider keys are removed at once, and it is kept for
   * 30 days. Only an Owner can, and only with the workspace's slug.
   */
  closeOrg(orgId: string, actorSub: string, confirmSlug: string, plan?: OrgPlanStep<{ refuse?: string; setup?: OrgBillingSetup }>): Promise<{ ok: true; removeAfter: string } | { ok: false; reason: string }>;
  /** The closed workspaces this person is an Owner of, with the day each is removed for good. */
  listClosedOrgs(userSub: string): Promise<ClosedOrgRecord[]>;
  /** Opens a closed workspace again. Only an Owner can, and only inside the 30 days. */
  restoreOrg(orgId: string, actorSub: string, plan?: OrgPlanStep<OrgBillingInput | null>): Promise<boolean>;
  /** Commits early removal and prevents restoration before files are deleted. Only an Owner can, and only with the slug. */
  beginOrgRemoval(orgId: string, actorSub: string, confirmSlug: string, plan?: OrgPlanStep<void>): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Workspaces past 30 days or marked for early removal. At most 50 a call. */
  listOrgsPastKeep(): Promise<string[]>;

  /** True when this message from Stripe was handled before. */
  hasStripeEvent(eventId: string): Promise<boolean>;
  /** Keeps a handled message from Stripe, by its id and type. A second call for one id changes nothing. */
  recordStripeEvent(eventId: string, type: string): Promise<void>;
  /**
   * Under the workspace's lock, as one unit: marks the message as handled, gives `next` the row as it is, and
   * keeps what `next` answers. Null keeps the row as it is. "repeat" when the message was handled before, or
   * is being handled by another request, which this one waits for. If `next` throws, the message is not
   * marked. A closed workspace is updated too; one that does not exist is not, and its message is marked.
   * With no message (the check against Stripe) nothing is marked and the answer is never "repeat".
   * `mails` names the emails the change owes the Owner; they are kept in the same unit as the change.
   */
  updateOrgBilling(
    orgId: string,
    event: { id: string; type: string } | null,
    next: (current: OrgBillingRecord | null) => Promise<OrgBillingInput | null>,
    mails?: (before: OrgBillingRecord | null, after: OrgBillingInput) => PlanMailDraft[],
  ): Promise<"saved" | "kept_as_is" | "repeat" | "unknown_workspace">;
  /**
   * The plans the check against Stripe is due for, of every workspace, the one checked longest ago first:
   * never checked or last checked before `checkedBefore`, and not written since `writtenBefore`. A plan
   * that has ended for good (`canceled`, `incomplete_expired`) is checked once after it was written, and not
   * again: Stripe never changes it.
   */
  listPlansToCheck(checkedBefore: Date, writtenBefore: Date, limit: number): Promise<Array<{ orgId: string; subscriptionId: string }>>;
  listKnownSubscriptionIds(subscriptionIds: string[]): Promise<Set<string>>;
  /** Keeps now as the last moment the plan was compared with Stripe. */
  markPlanChecked(orgId: string): Promise<void>;
  /** Zero-PII aggregate summary used to refresh the SSM billing gate after a sweep. */
  getPlanCheckGateSummary(now?: Date): Promise<{ hasOpenDisputes: boolean; nextPlanDueAt: number | null }>;
  getPlanMailGateSummary(now?: Date): Promise<{ planMailPending: boolean; nextMailDueAt: number | null }>;
  /** Disputes to verify even when the subscription is terminal or the customer has since changed. */
  listOpenDisputes(limit: number): Promise<Array<{ orgId: string; ids: string[] }>>;
  /**
   * Under the same lock as withOrgBillingLock, including closed workspaces. Mark a webhook as handled
   * (null for the hourly check), give `next` the row as it is, and
   * keeps the dispute `next` answers as open or as closed. Null, or a workspace with no row, keeps the row as
   * it is. The answers are those of `updateOrgBilling`. A dispute that was not open before owes the Owner
   * one email, kept in the same unit.
   */
  setOrgDispute(
    orgId: string,
    event: { id: string; type: string } | null,
    next: (current: OrgBillingRecord | null) => Promise<{ id: string; open: boolean } | null>,
  ): Promise<"saved" | "kept_as_is" | "repeat" | "unknown_workspace" | "no_plan">;
  getOrgBilling(orgId: string): Promise<OrgBillingRecord | null>;
  /** The emails about a plan that are owed, not sent and not held by a run, of the last 3 days, the oldest first. */
  listPlanMailsDue(): Promise<Array<{ orgId: string; id: string }>>;
  /** The workspaces whose plan can owe an email by date now: a free trial that ends within 3 days, or an open payment. */
  listPlanDateOrgs(): Promise<string[]>;
  /**
   * Keeps the emails by date that `mails` says an open workspace owes, under its lock. `failedAt` is the moment
   * the newest "payment failed" email was owed, or null. Answers how many were new.
   */
  owePlanDateMails(orgId: string, mails: (billing: OrgBillingRecord, failedAt: string | null) => PlanMailDraft[]): Promise<number>;
  /** Takes one such email: answers what it says and who gets it, or null (sent, held by a run, too old, a closed workspace, no Owner). */
  claimPlanMail(orgId: string, id: string): Promise<PlanMailClaim | null>;
  /** Gives the email back after the mail service refused it, so the next run tries again. Only the taking that `token` names. */
  releasePlanMail(orgId: string, id: string, token: string): Promise<void>;
  /** Marks the email as sent, so no run takes it again. Only the taking that `token` names. */
  markPlanMailSent(orgId: string, id: string, token: string): Promise<void>;
  /** The free plan the owner of Papa. gave this workspace by hand, or null. Nothing in the app can set it. */
  getHousePlan(orgId: string): Promise<HousePlan | null>;
  /** True when the workspace has or ever had that free plan. Such a workspace gets no 30-day free trial. */
  hadHousePlan(orgId: string): Promise<boolean>;
  /** The workspaces on day 3 to day 9 of a free trial that have no day-3 email yet, the trial that ends first at the top. */
  listTrialsDueFirstDraftsMail(): Promise<string[]>;
  /**
   * Takes the day-3 email for the workspace, once: answers who gets it, or null when it is not due (no such
   * trial, taken before, a closed workspace, or a workspace that has made an image, a deleted one too).
   */
  claimFirstDraftsMail(orgId: string): Promise<FirstDraftsMailClaim | null>;
  /**
   * Gives the email back after the mail service refused it, so the next day tries again. A mail refused on
   * day 9, the last day, is not tried again: the email is for the first days of a trial, not for later.
   */
  releaseFirstDraftsMail(orgId: string): Promise<void>;
  /** The open or closed workspaces the daily step for read-only workspaces may have something to do for, the oldest days first. */
  listReadOnlyKeepDue(): Promise<string[]>;
  /**
   * Does the next thing for one read-only workspace under its lock (`readOnlyKeepAct`): starts or clears its
   * 90 days, takes the email of day 60 or day 83 (answers who gets it), or deletes it after day 90 as an
   * Owner's delete does, with no person named. Null: nothing to send and nothing deleted. A closed workspace
   * is left alone.
   */
  stepReadOnlyKeep(orgId: string, now?: number): Promise<ReadOnlyKeepStep | null>;
  /** Gives an email back after the mail service refused it, so the next day tries again. */
  releaseReadOnlyMail(orgId: string, which: "first" | "last"): Promise<void>;
  /**
   * Keeps the card of a subscription that has or had a free trial. "repeat" when another subscription had a
   * trial with this card before, on any workspace. The answer for one subscription never changes, and of two
   * subscriptions with one card at the same moment exactly one is "first".
   */
  claimTrialCard(input: { subscriptionId: string; cardHash: string; orgId: string }): Promise<"first" | "repeat">;
  /**
   * Runs `fn` under the lock of an open workspace, with its plan and the start of its purchase, and keeps the
   * `setup` it answers. It also keeps a `billing` it answers: what Stripe says now of the plan the workspace has. With it, in the same unit, it keeps the emails `mails` says that change owes: Stripe's own message about the change comes later and finds nothing changed. Null, and `fn` does not run, when the workspace is closed or gone.
   */
  withOrgBillingLock<T>(
    orgId: string,
    fn: (state: { billing: OrgBillingRecord | null; setup: OrgBillingSetup | null; house: HousePlan | null; hadHouse: boolean }) => Promise<{ answer: T; setup?: OrgBillingSetup; billing?: OrgBillingInput }>,
    mails?: (before: OrgBillingRecord | null, after: OrgBillingInput) => PlanMailDraft[],
  ): Promise<T | null>;
  /** Removes one workspace for good, only after expiry or an Owner request. */
  removeExpiredOrg(orgId: string, plan?: OrgPlanStep<void>): Promise<boolean>;
  /** Runs the plan step for a workspace due for removal, under its lock, and removes nothing. False: no such workspace. */
  endExpiredOrgPlan(orgId: string, plan: OrgPlanStep<void>): Promise<boolean>;

  /**
   * Hides a brand, a product or an ad, with all that hangs on it, and keeps it for 30 days.
   * "busy": an ad in it is being made right now.
   */
  deleteItem(orgId: string, actorSub: string, kind: DeletableKind, itemId: string): Promise<DeleteItemResult>;
  /** The deleted brands, products and ads of a workspace that can still be restored, newest first. */
  listDeletedItems(orgId: string, selection?: string[]): Promise<DeletedItemRecord[]>;
  /**
   * Brings one deleted item back, with all that went with it, inside its 30 days.
   * "parent_deleted": the brand or brief it belongs to is deleted. "final_exists": a new final was made from the same image of its draft.
   */
  /** `mayRestore` says whether the actor may restore an item of that kind; a no answers "forbidden". */
  restoreItem(
    orgId: string,
    actorSub: string,
    deletedId: string,
    mayRestore: (kind: DeletableKind) => boolean,
  ): Promise<RestoreItemResult>;
  /** The deleted items older than 30 days, of every workspace, oldest first. At most 50 a call. */
  listDeletedItemsPastKeep(): Promise<Array<{ orgId: string; deletedId: string }>>;
  /** Every stored file of one deleted item. */
  collectDeletedItemMediaKeys(orgId: string, deletedId: string): Promise<string[]>;
  /** Removes one deleted item for good, only if its 30 days are over. */
  removeExpiredDeletedItem(orgId: string, deletedId: string): Promise<boolean>;

  listAuditEvents(orgId: string, limit?: number, beforeId?: string): Promise<AuditEventRecord[]>;
  /** Writes "Signed in" to Activity of each workspace the person is in. */
  recordSignIn(userSub: string): Promise<void>;
  recordResearchRequest(orgId: string, actorSub: string): Promise<void>;
  /** Record the result of a request for a fresh link. The first link belongs to export.create. */
  recordExportDownload(orgId: string, exportId: string, asked: ExportRequester, outcome: ExportOutcome): Promise<void>;
  listVisualReferences(orgId: string, brandId?: string, productId?: string, selection?: string[]): Promise<VisualReferenceRecord[]>;
  getVisualReference(orgId: string, refId: string): Promise<VisualReferenceRecord | null>;
  createVisualReference(
    orgId: string,
    actorSub: string,
    input: CreateVisualReferenceInput,
  ): Promise<VisualReferenceRecord | null>;
  verifyVisualReference(
    orgId: string,
    actorSub: string,
    refId: string,
    meta: { width: number; height: number; aspectRatio: string; status: VisualReferenceStatus; mediaKey?: string },
  ): Promise<VisualReferenceRecord | null>;
  deleteVisualReference(
    orgId: string,
    actorSub: string,
    refId: string,
  ): Promise<{ deleted: boolean; mediaKey: string | null }>;
  getProductLockReference(orgId: string, productId: string): Promise<VisualReferenceRecord | null>;

  listPendingSearchOutbox(orgId: string, limit?: number): Promise<SearchOutboxRecord[]>;
  markSearchOutboxStatus(
    orgId: string,
    outboxId: string,
    status: "indexed" | "failed" | "dead_letter",
    lastError?: string | null,
  ): Promise<void>;
  reconcileSearchOutbox(orgId: string, actorSub: string): Promise<{ enqueued: number }>;
  searchWorkspace(orgId: string, input: SearchQueryInput, selection?: string[]): Promise<SearchHit[]>;
}

/** The rows one delete takes with it, as the in-memory store keeps them. */
interface BinRows {
  brands: BrandRecord[];
  products: ProductRecord[];
  facts: BrandFactRecord[];
  visualRefs: VisualReferenceRecord[];
  campaigns: CampaignRecord[];
  batches: CreativeBatchRecord[];
  creatives: CreativeRecord[];
  changeRequests: ChangeRequestRecord[];
  shares: Array<ShareLinkRecord & { tokenHash: string; tokenEnvelope: EncryptedEnvelope | null }>;
  exports: ExportRequestRecord[];
}

interface MemoryBin {
  id: string;
  orgId: string;
  kind: DeletableKind;
  itemId: string;
  label: string;
  deletedBy: string;
  deletedAt: number;
  rows: BinRows;
}

function emptyBinRows(): BinRows {
  return { brands: [], products: [], facts: [], visualRefs: [], campaigns: [], batches: [], creatives: [], changeRequests: [], shares: [], exports: [] };
}

function deletedItemRecord(bin: { id: string; kind: string; itemId: string; label: string; deletedAt: number | Date }): DeletedItemRecord {
  const at = new Date(bin.deletedAt).getTime();
  return {
    id: bin.id,
    kind: bin.kind as DeletableKind,
    itemId: bin.itemId,
    label: bin.label,
    deletedAt: new Date(at).toISOString(),
    removeAfter: new Date(at + ORG_KEEP_MS).toISOString(),
  };
}

/** Every stored file these rows name. An image a change request names covers a removal that failed. */
function mediaKeysOf(rows: {
  creatives: Array<{ mediaKey: string | null; previousMediaKey: string | null }>;
  exports: Array<{ artifactKey: string | null }>;
  visualRefs: Array<{ mediaKey: string | null }>;
  changeRequests: Array<{ mediaKey: string | null }>;
}): string[] {
  const keys = new Set<string>();
  for (const c of rows.creatives) {
    if (c.mediaKey) keys.add(c.mediaKey);
    if (c.previousMediaKey) keys.add(c.previousMediaKey);
  }
  for (const e of rows.exports) if (e.artifactKey) keys.add(e.artifactKey);
  for (const r of rows.visualRefs) if (r.mediaKey) keys.add(r.mediaKey);
  for (const r of rows.changeRequests) if (r.mediaKey) keys.add(r.mediaKey);
  return [...keys];
}

/**
 * In-memory tenant-scoped store for deterministic unit & HTTP/MCP E2E tests.
 */
export class MemoryPapaStore implements PapaStore {
  private orgs = new Map<string, Omit<OrgRecord, "role">>();
  /** The closed workspaces, with the moment each was closed. */
  private closedOrgs = new Map<string, number>();
  /** The deleted brands, products and ads, each with the rows it took out of the lists. */
  private bins = new Map<string, MemoryBin>();
  private memberships: MembershipRecord[] = [];
  private accountDeletions = new Map<string, number | null>();

  private requireAccount(userSub: string) {
    if (this.accountDeletions.has(userSub)) throw new AccountDeletedError();
  }
  /** Per removed person: the invites that existed at the removal. None of them can bring the person back. */
  private barredInvites = new Map<string, Set<string>>();
  private invitesList: Array<InviteRecord & { tokenHash: string; invitedBy: string }> = [];
  private brands: BrandRecord[] = [];
  private products: ProductRecord[] = [];
  private facts: BrandFactRecord[] = [];
  private visualRefs: VisualReferenceRecord[] = [];
  private outbox: SearchOutboxRecord[] = [];
  private byok = new Map<string, EncryptedEnvelope & { provider: ProviderName; status: string; updatedAt: string }>();
  private keySetupLinksList: Array<{
    id: string;
    orgId: string;
    provider: ProviderName;
    issuedBySub: string;
    tokenHash: string;
    expiresAt: number;
    usedAt: number | null;
    createdAt: number;
  }> = [];
  private grants: AgentGrantRecord[] = [];
  private batches: CreativeBatchRecord[] = [];
  private campaignsList: CampaignRecord[] = [];
  private changeRequestsList: ChangeRequestRecord[] = [];
  private creativesList: CreativeRecord[] = [];
  private jobsList: RenderJobRecord[] = [];
  private sharesList: Array<ShareLinkRecord & { tokenHash: string; tokenEnvelope: EncryptedEnvelope | null }> = [];
  private exportsList: ExportRequestRecord[] = [];
  private audits: AuditEventRecord[] = [];

  constructor(private readonly vault: KmsEnvelopeVault) {}

  private recoveryCodes = new Map<string, Map<string, boolean>>();
  private recoveryAttempts = new Map<string, number[]>();
  private inboxCodes = new Map<string, { codeHash: string; expiresAt: number; tries: number; sends: number; windowStart: number; used: boolean }>();
  private undoLinks = new Map<string, Map<string, number>>();

  async issueMfaInboxCode(userSub: string, codeHash: string): Promise<boolean> {
    this.requireAccount(userSub);
    const now = Date.now();
    const old = this.inboxCodes.get(userSub);
    const inWindow = old !== undefined && old.windowStart > now - MFA_RECOVERY_WINDOW_MS;
    if (inWindow && old.sends >= MFA_INBOX_CODE_SENDS) return false;
    this.inboxCodes.set(userSub, {
      codeHash,
      expiresAt: now + MFA_INBOX_CODE_TTL_MS,
      tries: 0,
      sends: inWindow ? old.sends + 1 : 1,
      windowStart: inWindow ? old.windowStart : now,
      used: false,
    });
    return true;
  }

  async useMfaInboxCode(userSub: string, codeHash: string): Promise<boolean> {
    const row = this.inboxCodes.get(userSub);
    if (!row || row.used || row.expiresAt <= Date.now() || row.tries >= MFA_INBOX_CODE_TRIES) return false;
    if (row.codeHash !== codeHash) {
      row.tries += 1;
      return false;
    }
    row.used = true;
    return true;
  }

  async restoreMfaInboxCode(userSub: string, codeHash: string): Promise<void> {
    const row = this.inboxCodes.get(userSub);
    if (row?.codeHash === codeHash) row.used = false;
  }

  async addMfaUndoLink(userSub: string, tokenHash: string, ttlMs: number): Promise<void> {
    this.requireAccount(userSub);
    const now = Date.now();
    const links = new Map([...(this.undoLinks.get(userSub) ?? [])].filter(([, until]) => until > now));
    links.set(tokenHash, now + ttlMs);
    this.undoLinks.set(userSub, links);
  }

  private undoClaims = new Map<string, number>();

  private devices = new Map<string, Map<string, number>>();

  async addTrustedDevice(userSub: string, tokenHash: string, ttlMs: number, max: number): Promise<void> {
    this.requireAccount(userSub);
    const now = Date.now();
    const live = [...(this.devices.get(userSub) ?? [])].filter(([, until]) => until > now);
    live.push([tokenHash, now + ttlMs]);
    this.devices.set(userSub, new Map(live.slice(-max)));
    for (const org of await this.listUserOrgs(userSub)) this.logAudit(org.id, "security.device_remembered", "member", userSub, "ok", { actorSub: userSub });
  }

  async hasTrustedDevice(userSub: string, tokenHash: string): Promise<boolean> {
    return (this.devices.get(userSub)?.get(tokenHash) ?? 0) > Date.now();
  }

  async clearTrustedDevices(userSub: string): Promise<void> {
    if (!this.devices.delete(userSub)) return;
    for (const org of await this.listUserOrgs(userSub)) this.logAudit(org.id, "security.devices_forgotten", "member", userSub, "ok", { actorSub: userSub });
  }

  async claimMfaUndoLink(userSub: string, tokenHash: string): Promise<boolean> {
    const now = Date.now();
    if ((this.undoLinks.get(userSub)?.get(tokenHash) ?? 0) <= now) return false;
    const key = `${userSub}:${tokenHash}`;
    if ((this.undoClaims.get(key) ?? 0) > now - MFA_UNDO_CLAIM_MS) return false;
    this.undoClaims.set(key, now);
    return true;
  }

  async releaseMfaUndoLink(userSub: string, tokenHash: string): Promise<void> {
    this.undoClaims.delete(`${userSub}:${tokenHash}`);
  }

  async finishMfaUndo(userSub: string): Promise<void> {
    this.recoveryCodes.delete(userSub);
    this.inboxCodes.delete(userSub);
    this.undoLinks.delete(userSub);
    for (const org of await this.listUserOrgs(userSub)) this.logAudit(org.id, "mfa.app_off_by_link", "member", userSub, "ok", { actorSub: userSub });
  }

  async replaceMfaRecoveryCodes(userSub: string, codeHashes: string[]): Promise<void> {
    this.requireAccount(userSub);
    this.recoveryCodes.set(userSub, new Map(codeHashes.map((h) => [h, false])));
    for (const org of await this.listUserOrgs(userSub)) this.logAudit(org.id, "mfa.recovery_codes_made", "member", userSub, "ok", { actorSub: userSub });
  }

  async countMfaRecoveryCodes(userSub: string): Promise<number> {
    return [...(this.recoveryCodes.get(userSub)?.values() ?? [])].filter((used) => !used).length;
  }

  async useMfaRecoveryCode(userSub: string, codeHash: string): Promise<boolean> {
    const codes = this.recoveryCodes.get(userSub);
    if (codes?.get(codeHash) !== false) return false;
    codes.set(codeHash, true);
    return true;
  }

  async finishMfaRecovery(userSub: string): Promise<void> {
    // Only the list the spent code came from. A new list made in the same moment has no spent code and stays.
    if ([...(this.recoveryCodes.get(userSub)?.values() ?? [])].some((used) => used)) this.recoveryCodes.delete(userSub);
    // A link from the set-up of the lost app must not switch the next app off.
    this.undoLinks.delete(userSub);
    for (const org of await this.listUserOrgs(userSub)) this.logAudit(org.id, "mfa.recovery_code_used", "member", userSub, "ok", { actorSub: userSub });
  }

  async restoreMfaRecoveryCode(userSub: string, codeHash: string): Promise<void> {
    const codes = this.recoveryCodes.get(userSub);
    if (codes?.has(codeHash)) codes.set(codeHash, false);
  }

  async allowMfaRecoveryAttempt(emailHash: string): Promise<boolean> {
    const now = Date.now();
    const recent = (this.recoveryAttempts.get(emailHash) ?? []).filter((at) => at > now - MFA_RECOVERY_WINDOW_MS);
    if (recent.length >= MFA_RECOVERY_TRIES) return false;
    this.recoveryAttempts.set(emailHash, [...recent, now]);
    return true;
  }

  private logAudit(orgId: string, action: string, targetType: string, targetId: string, outcome: string, metadata: Record<string, unknown> = {}) {
    this.audits.unshift({
      id: randomUUID(),
      orgId,
      action,
      targetType,
      targetId,
      outcome,
      metadata: auditMetadata(metadata),
      createdAt: new Date().toISOString(),
    });
  }

  async getMembership(orgId: string, userSub: string): Promise<MembershipRecord | null> {
    if (this.closedOrgs.has(orgId)) return null;
    return (
      this.memberships.find((m) => m.orgId === orgId && m.userSub === userSub && m.status === "active") ?? null
    );
  }

  async listUserOrgs(userSub: string): Promise<OrgRecord[]> {
    const out: OrgRecord[] = [];
    for (const m of this.memberships) {
      if (m.userSub === userSub && m.status === "active") {
        const org = this.orgs.get(m.orgId);
        if (org && !this.closedOrgs.has(org.id)) out.push({ ...org, role: m.role });
      }
    }
    return out;
  }

  async syncAccountEmail(userSub: string, readVerified: () => Promise<string | null>) {
    this.requireAccount(userSub);
    const active = () => this.memberships.filter((m) => m.userSub === userSub && m.status === "active");
    const before = new Map(active().map((m) => [m.orgId, m.email]));
    const email = await readVerified();
    this.requireAccount(userSub);
    if (!email) return null;
    for (const member of emailChanges(before, active(), email)) member.email = email;
    return email;
  }

  async beginAccountDeletion(userSub: string): Promise<boolean> {
    const ids = this.memberships.filter((m) => m.userSub === userSub && m.status === "active").map((m) => m.orgId).sort();
    const remove = async (index: number): Promise<boolean> => {
      const id = ids[index];
      if (id) return this.underBillingLock(id, () => remove(index + 1));
      this.requireAccount(userSub);
      // No awaits after the final check. Include any workspace joined while waiting for a lock.
      const mine = this.memberships.filter((m) => m.userSub === userSub && m.status === "active");
      if (mine.some((m) => !this.closedOrgs.has(m.orgId) && this.isLastOwner(m.orgId, m))) return false;
      for (const member of mine) {
        this.deactivateMember(member);
        this.logAudit(member.orgId, "member.remove", "member", userSub, "ok", { actorSub: userSub, role: member.role, accountDeleted: true });
      }
      this.clearSignInData(userSub);
      this.accountDeletions.set(userSub, null);
      return true;
    };
    return remove(0);
  }

  async pendingAccountDeletions() {
    const pending: string[] = [];
    for (const [sub, completed] of this.accountDeletions) {
      if (completed === null) pending.push(sub);
      else if (completed < Date.now() - 86_400_000) this.accountDeletions.delete(sub);
    }
    return pending.slice(0, 50);
  }

  async finishAccountDeletion(userSub: string) {
    if (this.accountDeletions.get(userSub) === null) this.accountDeletions.set(userSub, Date.now());
  }

  async createOrg(ownerSub: string, ownerEmail: string, input: CreateOrgInput): Promise<OrgRecord> {
    this.requireAccount(ownerSub);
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

  async listBrands(orgId: string, selection?: string[]): Promise<BrandRecord[]> {
    return this.brands.filter((b) => b.orgId === orgId && (!selection || selection.includes(b.id)));
  }

  private brandRoomNow(orgId: string): { used: number; limit: number | null } {
    return {
      used: this.brands.filter((b) => b.orgId === orgId && !b.pausedAt).length,
      limit: brandLimitOf(this.billing.get(orgId) ?? null, this.housePlans.get(orgId) ?? null),
    };
  }

  async countBrands(orgId: string, selection?: string[]): Promise<number> {
    return (await this.listBrands(orgId, selection)).filter((b) => !b.pausedAt).length;
  }

  async countPausedBrands(orgId: string, selection?: string[]): Promise<number> {
    return (await this.listBrands(orgId, selection)).filter((b) => b.pausedAt).length;
  }

  private briefsInMaking(orgId: string): Set<string> {
    return new Set(this.creativesList.filter((c) => c.orgId === orgId && renderIsRunning(c.productionState, c.updatedAt)).map((c) => c.batchId));
  }

  async countBriefsInMaking(orgId: string, selection?: string[]): Promise<number> {
    const visible = this.selectedBatches(orgId, selection);
    return [...this.briefsInMaking(orgId)].filter((id) => !visible || visible.has(id)).length;
  }

  /** Refuses an image of one more brief than the fair-use guard lets through. A brief that is being made takes no new room. */
  private holdBriefRoom(orgId: string, batchId: string): void {
    const limit = BRIEFS_AT_A_TIME;
    const making = this.briefsInMaking(orgId);
    if (!making.has(batchId) && making.size >= limit) throw new BriefLimitError(limit);
  }

  /** Keep missing resources in the result. Access requires every reference, billing checks only existing brands. */
  private referencedBrands(orgId: string, ref: BrandRef) {
    const mine = <T extends { orgId: string; id: string }>(rows: T[], id?: string) =>
      rows.find((r) => r.orgId === orgId && r.id === id);
    const batch = (id?: string) => mine(this.batches, id)?.brandId;
    const ad = (id?: string) => batch(mine(this.creativesList, id)?.batchId);
    const ids: (string | undefined)[] = [];
    if (ref.brandId) ids.push(ref.brandId);
    if (ref.productId) ids.push(mine(this.products, ref.productId)?.brandId);
    if (ref.campaignId) ids.push(mine(this.campaignsList, ref.campaignId)?.brandId);
    if (ref.refId) ids.push(mine(this.visualRefs, ref.refId)?.brandId);
    if (ref.batchId) ids.push(batch(ref.batchId));
    if (ref.creativeId) ids.push(ad(ref.creativeId));
    if (ref.shareId) ids.push(batch(mine(this.sharesList, ref.shareId)?.batchId));
    for (const id of referencedChanges(ref)) ids.push(ad(mine(this.changeRequestsList, id)?.creativeId));
    for (const id of ref.verifiedFactIds ?? []) ids.push(mine(this.facts, id)?.brandId);
    return ids.map((id) => mine(this.brands, id));
  }

  async allowsBrandRefs(orgId: string, selection: string[], ref: BrandRef): Promise<boolean> {
    const named = this.referencedBrands(orgId, ref);
    return named.length > 0 && named.every((brand) => brand && selection.includes(brand.id));
  }

  async brandHold(orgId: string, ref: BrandRef): Promise<BrandHold | null> {
    const named = this.referencedBrands(orgId, ref).filter((brand) => brand !== undefined);
    if (!named.length) return null;
    const room = this.brandRoomNow(orgId);
    if (room.limit !== null && room.used > room.limit) return "over";
    return named.some((b) => b.pausedAt) ? "paused" : null;
  }

  async setOpenBrands(orgId: string, actorSub: string, brandIds: string[]): Promise<OpenBrandsResult> {
    await this.billingLocks.get(orgId);
    const { limit } = this.brandRoomNow(orgId);
    if (limit === null) return { ok: false, reason: "no_limit" };
    const open = new Set(brandIds);
    const all = this.brands.filter((b) => b.orgId === orgId);
    if ([...open].some((id) => !all.some((b) => b.id === id))) return { ok: false, reason: "unknown_brand" };
    if (open.size > limit) return { ok: false, reason: "too_many", limit };
    const now = new Date().toISOString();
    for (const b of all) {
      if (open.has(b.id) && b.pausedAt) {
        b.pausedAt = null;
        this.logAudit(orgId, "brand.resume", "brand", b.id, "ok", { actorSub });
      } else if (!open.has(b.id) && !b.pausedAt) {
        b.pausedAt = now;
        this.logAudit(orgId, "brand.pause", "brand", b.id, "ok", { actorSub });
      }
    }
    return { ok: true, used: open.size, limit, paused: all.length - open.size };
  }

  async createBrand(orgId: string, actorSub: string, input: CreateBrandInput): Promise<BrandRecord> {
    // Wait for a change of the plan that is under way, as the row lock does in the database. The count and
    // the new brand below are one step with nothing awaited between them.
    await this.billingLocks.get(orgId);
    const room = this.brandRoomNow(orgId);
    if (room.limit !== null && room.used >= room.limit) throw new BrandLimitError(room.limit);
    const rec: BrandRecord = {
      id: randomUUID(),
      orgId,
      name: input.name,
      slug: input.slug,
      fontFamily: input.fontFamily ?? null,
      accentColour: input.accentColour ?? null,
      noLogo: input.noLogo ?? false,
      excludedPhrases: input.excludedPhrases ?? [],
      status: "active",
      createdAt: new Date().toISOString(),
      pausedAt: null,
    };
    this.brands.push(rec);
    this.enqueueOutbox(orgId, "brand", rec.id, "upsert", brandSearchPayload(rec));
    this.logAudit(orgId, "brand.create", "brand", rec.id, "ok", { actorSub, slug: rec.slug, ...brandRuleAudit(input) });
    return rec;
  }

  async updateBrand(orgId: string, actorSub: string, brandId: string, input: UpdateBrandInput): Promise<BrandRecord | null> {
    const rec = this.brands.find((b) => b.orgId === orgId && b.id === brandId);
    if (!rec) return null;
    if (input.fontFamily !== undefined) rec.fontFamily = input.fontFamily;
    if (input.accentColour !== undefined) rec.accentColour = input.accentColour;
    if (input.noLogo !== undefined) rec.noLogo = input.noLogo;
    if (input.excludedPhrases !== undefined) rec.excludedPhrases = input.excludedPhrases;
    this.logAudit(orgId, "brand.update", "brand", rec.id, "ok", {
      actorSub, fontFamily: rec.fontFamily, accentColour: rec.accentColour, ...brandRuleAudit(input),
    });
    return rec;
  }

  async listProducts(orgId: string, brandId?: string, selection?: string[]): Promise<ProductRecord[]> {
    return this.products.filter((p) => p.orgId === orgId && (!selection || selection.includes(p.brandId)) && (!brandId || p.brandId === brandId));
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
      labelText: input.labelText || null,
      status: "active",
      createdAt: new Date().toISOString(),
    };
    this.products.push(rec);
    this.enqueueOutbox(orgId, "product", rec.id, "upsert", productSearchPayload(rec));
    this.logAudit(orgId, "product.create", "product", rec.id, "ok", { actorSub, brandId: input.brandId, labelLines: labelLineCount(rec.labelText) });
    return rec;
  }

  async updateProduct(orgId: string, actorSub: string, productId: string, input: UpdateProductInput): Promise<ProductRecord | null> {
    const rec = this.products.find((p) => p.orgId === orgId && p.id === productId);
    if (!rec) return null;
    rec.labelText = input.labelText || null;
    this.logAudit(orgId, "product.update", "product", rec.id, "ok", { actorSub, labelLines: labelLineCount(rec.labelText) });
    return rec;
  }

  async listFacts(orgId: string, brandId: string, selection?: string[]): Promise<BrandFactRecord[]> {
    return this.facts.filter((f) => f.orgId === orgId && (!selection || selection.includes(f.brandId)) && f.brandId === brandId);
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
    this.enqueueOutbox(orgId, "fact", rec.id, "upsert", factSearchPayload(rec));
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

  async createKeySetupLink(orgId: string, actorSub: string, provider: ProviderName): Promise<CreatedKeySetupLink | null> {
    const now = Date.now();
    const pruneBefore = now - 24 * 60 * 60 * 1000;
    for (let i = this.keySetupLinksList.length - 1; i >= 0; i--) {
      const row = this.keySetupLinksList[i]!;
      if (row.orgId === orgId && row.expiresAt < pruneBefore) {
        this.keySetupLinksList.splice(i, 1);
      }
    }
    const windowStart = now - 60 * 60 * 1000;
    const recent = this.keySetupLinksList.filter((l) => l.orgId === orgId && l.createdAt > windowStart).length;
    if (recent >= KEY_SETUP_LINK_HOURLY_LIMIT) return null;
    const id = randomUUID();
    const token = `papa_ks_${randomBytes(24).toString("base64url")}`;
    const tokenHash = hashShareToken(token);
    const expiresAt = now + KEY_SETUP_LINK_TTL_MS;
    this.keySetupLinksList.push({
      id,
      orgId,
      provider,
      issuedBySub: actorSub,
      tokenHash,
      expiresAt,
      usedAt: null,
      createdAt: now,
    });
    this.logAudit(orgId, "key.setup_link_issued", "provider_credential", provider, "ok", {
      actorSub,
      provider,
    });
    return { id, orgId, provider, token, expiresAt: new Date(expiresAt).toISOString() };
  }

  async resolveKeySetupLink(rawToken: string): Promise<ResolvedKeySetupLink | null> {
    const tokenHash = hashShareToken(rawToken);
    const row = this.keySetupLinksList.find((l) => l.tokenHash === tokenHash);
    if (!row) return null;
    return {
      id: row.id,
      orgId: row.orgId,
      provider: row.provider,
      expiresAt: new Date(row.expiresAt).toISOString(),
      usedAt: row.usedAt === null ? null : new Date(row.usedAt).toISOString(),
    };
  }

  async storeByokKeyWithSetupLink(
    orgId: string,
    actorSub: string,
    input: StoreByokKeyInput,
    rawToken: string,
  ): Promise<ByokKeySummary | null> {
    const tokenHash = hashShareToken(rawToken);
    const now = Date.now();
    const row = this.keySetupLinksList.find(
      (l) => l.orgId === orgId && l.provider === input.provider && l.tokenHash === tokenHash && l.usedAt === null && l.expiresAt > now,
    );
    if (!row) return null;
    row.usedAt = now;
    let envelope: EncryptedEnvelope;
    try {
      envelope = await this.vault.encrypt(orgId, input.provider, input.apiKey);
    } catch (error) {
      row.usedAt = null;
      throw error;
    }
    const updatedAt = new Date(now).toISOString();
    this.byok.set(`${orgId}:${input.provider}`, { ...envelope, provider: input.provider, status: "active", updatedAt });
    this.logAudit(orgId, "byok.store", "provider_credential", input.provider, "ok", {
      actorSub,
      keyHint: envelope.keyHint,
      viaSetupLink: true,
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

  async setAgentGrantAccess(orgId: string, actorSub: string, input: CreateAgentGrantInput): Promise<{ grant: AgentGrantRecord; created: boolean }> {
    // Nothing is awaited before the record is written (`createAgentGrant` writes before its first await),
    // so two approvals at one moment cannot both find no record.
    const active = this.grants.filter((g) => g.orgId === orgId && g.status === "active" && g.clientIdUrl === input.clientIdUrl);
    const kept = active.find((g) => g.scopeMode === input.scopeMode);
    for (const g of active) {
      if (g === kept) continue;
      g.status = "revoked";
      g.revokedAt = new Date().toISOString();
      this.logAudit(orgId, "agent_grant.revoke", "agent_grant", g.id, "ok", { actorSub });
    }
    if (kept) return { grant: kept, created: false };
    return { grant: await this.createAgentGrant(orgId, actorSub, input), created: true };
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

  async listCampaigns(orgId: string, brandId?: string, selection?: string[]): Promise<CampaignRecord[]> {
    return this.campaignsList.filter((c) => c.orgId === orgId && (!selection || selection.includes(c.brandId)) && (!brandId || c.brandId === brandId));
  }

  async createCampaign(orgId: string, actorSub: string, input: CreateCampaignInput): Promise<CampaignRecord | null | "campaign_id_taken"> {
    const product = this.products.find(
      (p) => p.orgId === orgId && p.id === input.productId && p.brandId === input.brandId,
    );
    if (!product) return null;
    if (input.id) {
      const sameId = this.campaignsList.find((c) => c.id === input.id);
      // The request came again. An id of another workspace, or of another product, is not answered.
      if (sameId) return sameId.orgId === orgId && sameId.productId === input.productId ? sameId : "campaign_id_taken";
    }
    const now = new Date().toISOString();
    const campaign: CampaignRecord = { ...input, id: input.id ?? randomUUID(), orgId, status: "active", createdAt: now, updatedAt: now };
    this.campaignsList.unshift(campaign);
    this.logAudit(orgId, "campaign.create", "campaign", campaign.id, "ok", { actorSub, targetMarket: input.targetMarket });
    return campaign;
  }

  async updateCampaign(
    orgId: string,
    actorSub: string,
    campaignId: string,
    input: UpdateCampaignInput,
  ): Promise<CampaignRecord | null> {
    const campaign = this.campaignsList.find((c) => c.orgId === orgId && c.id === campaignId);
    if (!campaign) return null;
    Object.assign(campaign, definedOnly(input), { updatedAt: new Date().toISOString() });
    this.logAudit(orgId, "campaign.update", "campaign", campaign.id, "ok", { actorSub, changed: Object.keys(definedOnly(input)) });
    return campaign;
  }

  async listBatches(orgId: string, brandId?: string, selection?: string[]): Promise<CreativeBatchRecord[]> {
    return this.batches.filter((b) => b.orgId === orgId && (!selection || selection.includes(b.brandId)) && (!brandId || b.brandId === brandId));
  }

  async createBatch(
    orgId: string,
    actorSub: string,
    input: CreateBatchInput,
  ): Promise<CreatedBatch | null | "campaign_not_found" | "accent_colour_missing" | "copy_excluded"> {
    const product = this.products.find(
      (p) => p.orgId === orgId && p.id === input.productId && p.brandId === input.brandId,
    );
    if (!product) return null;
    const brand = this.brands.find((b) => b.orgId === orgId && b.id === input.brandId);
    if (!brand) return null;
    if (briefCopyIsExcluded(brand.excludedPhrases, input)) return "copy_excluded";
    const { accentColour } = brand;
    if (!accentColour && input.ideas?.some((idea) => idea.accentWord)) return "accent_colour_missing";
    if (
      input.campaignId &&
      !this.campaignsList.some(
        (c) =>
          c.orgId === orgId &&
          c.id === input.campaignId &&
          c.brandId === input.brandId &&
          c.productId === input.productId &&
          c.status === "active",
      )
    ) {
      return "campaign_not_found";
    }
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
      look: input.look ?? null,
      verifiedFactIds: input.verifiedFactIds,
      campaignId: input.campaignId ?? null,
      productionState: "review_ready",
      createdAt: now,
    };
    const drafts: CreativeRecord[] = plannedDrafts(input).map((planned) => ({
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
      ...NOT_REFINED,
      ...ideaFields(planned, accentColour),
      createdAt: now,
      updatedAt: now,
    }));
    this.batches.unshift(batch);
    this.creativesList.unshift(...drafts);
    this.logAudit(orgId, "batch.create", "creative_batch", batch.id, "ok", {
      actorSub,
      treatment: input.treatment,
      draftId: drafts[0]!.id,
      drafts: drafts.length,
    });
    return { batch, draft: drafts[0]!, drafts };
  }

  private selectedBatches(orgId: string, selection?: string[]) {
    if (!selection) return undefined;
    return new Set(this.batches.filter((b) => b.orgId === orgId && selection.includes(b.brandId)).map((b) => b.id));
  }

  async listCreatives(orgId: string, batchId?: string, selection?: string[]): Promise<CreativeRecord[]> {
    const visible = this.selectedBatches(orgId, selection);
    return this.creativesList.filter((c) => c.orgId === orgId && (!batchId || c.batchId === batchId) && (!visible || visible.has(c.batchId)));
  }

  async recordQaResult(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: RecordQaResultInput,
  ): Promise<CreativeRecord | "stale" | null> {
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!creative) return null;
    if (!canReviewImage(creative, input)) return "stale";
    const defects = reviewedDefects(creative.qaDefects, creative.treatment, input);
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
  ): Promise<CreativeRecord | ApprovalRefusal | null> {
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!creative) return null;
    // The same order of checks as the Postgres store: the seen image, then a final, then a running render.
    if (decisionNeedsSeenImage(input.approvalState) && creative.mediaKey && creative.mediaKey !== input.reviewedMediaKey) return "stale";
    if (input.approvalState === "rejected") {
      if (creative.stage === "final") return "is_final";
      const final = this.creativesList.some(
        (c) => c.orgId === orgId && c.stage === "final" && c.sourceDraftId === creative.id && c.sourceRound === creative.refinementRound,
      );
      if (final) return "has_final";
    }
    // A new image is being made and will replace this one. A decision now would be on an image that goes away.
    if (renderIsRunning(creative.productionState, creative.updatedAt)) return "stale";
    if (pointsAreStale(input, creative.mediaKey)) return "stale";
    const wasRejected = creative.approvalState === "rejected";
    creative.approvalState = input.approvalState;
    creative.approvalNote = input.note ?? null;
    creative.rejectKinds = rejectKindsOf(input);
    creative.updatedAt = new Date().toISOString();
    const audit = approvalAudit(input, actorSub, wasRejected);
    this.logAudit(orgId, audit.action, "creative", creativeId, input.approvalState, audit.metadata);
    this.addChangeRequests(creative, pointsOf(input), "workspace", actorSub, input.reviewedMediaKey ?? null);
    return creative;
  }

  private addChangeRequests(
    creative: CreativeRecord,
    points: ChangePoint[],
    source: ChangeRequestRecord["source"],
    actor: string,
    seenMediaKey: string | null,
  ): void {
    if (points.length === 0) return;
    const now = new Date().toISOString();
    for (const point of points) {
      this.changeRequestsList.unshift({
        id: randomUUID(),
        orgId: creative.orgId,
        creativeId: creative.id,
        category: point.category,
        note: point.note || null,
        mediaKey: seenMediaKey,
        status: "open",
        source,
        actor,
        createdAt: now,
        resolvedAt: null,
        resolvedBy: null,
      });
    }
    this.logAudit(creative.orgId, "change_request.create", "creative", creative.id, "ok", {
      ...(source === "workspace" ? { actorSub: actor } : { shareLabel: actor }),
      categories: points.map((p) => p.category),
    });
  }

  async listChangeRequests(orgId: string, filter: ChangeRequestFilter = {}, selection?: string[]): Promise<ChangeRequestRecord[]> {
    const inBatch = filter.batchId || selection
      ? new Set((await this.listCreatives(orgId, filter.batchId, selection)).map((c) => c.id))
      : null;
    return this.changeRequestsList.filter(
      (r) =>
        r.orgId === orgId &&
        (!filter.creativeId || r.creativeId === filter.creativeId) &&
        (!inBatch || inBatch.has(r.creativeId)),
    );
  }

  async resolveChangeRequest(
    orgId: string,
    actorSub: string,
    changeRequestId: string,
    status: ChangeRequestStatus,
  ): Promise<ChangeRequestRecord | null> {
    const request = this.changeRequestsList.find((r) => r.orgId === orgId && r.id === changeRequestId);
    if (!request) return null;
    request.status = status;
    request.resolvedAt = status === "open" ? null : new Date().toISOString();
    request.resolvedBy = status === "open" ? null : actorSub;
    this.logAudit(orgId, "change_request.resolve", "change_request", request.id, status, { actorSub });
    return request;
  }

  async promoteToFinal(
    orgId: string,
    actorSub: string,
    creativeId: string,
  ): Promise<PromotionResult> {
    const record = await this.getCreativeWithBatch(orgId, creativeId);
    if (!record) return { ok: false, reason: "Creative not found in active organisation." };
    const { creative: source, batch, brand } = record;
    if (source.stage !== "draft") return { ok: false, reason: "Only draft creatives can be promoted to final." };
    const existingFinal = this.creativesList.find(
      (c) => c.orgId === orgId && c.stage === "final" && c.sourceDraftId === source.id && c.sourceRound === source.refinementRound,
    );
    if (existingFinal) return { ok: false, reason: FINAL_EXISTS };
    if (source.treatment === "headline") {
      const words = copyOf(source, batch);
      if (copyIsExcluded(brand.excludedPhrases, words.headline, words.subline)) return EXCLUDED_PROMOTION;
    }
    // A final is made from the image a person approved: no image, no final.
    if (!source.mediaKey) return { ok: false, reason: NO_IMAGE_FOR_FINAL };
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
      ...NOT_REFINED,
      sourceDraftId: source.id,
      sourceRound: source.refinementRound,
      sourceMediaKey: source.mediaKey,
      createdAt: now,
      updatedAt: now,
    };
    this.creativesList.unshift(finalCreative);
    this.logAudit(orgId, "creative.promote_final", "creative", finalCreative.id, "ok", {
      actorSub,
      sourceDraftId: source.id,
      sourceRound: source.refinementRound,
    });
    return { ok: true, finalCreative };
  }

  async getCreativeWithBatch(
    orgId: string,
    creativeId: string,
  ): Promise<CreativeWithBatch | null> {
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!creative) return null;
    const batch = this.batches.find((b) => b.orgId === orgId && b.id === creative.batchId);
    if (!batch) return null;
    const brand = this.brands.find((b) => b.orgId === orgId && b.id === batch.brandId);
    return brand ? { creative, batch, brand } : null;
  }

  async queueRenderJob(orgId: string, actorSub: string, creativeId: string): Promise<RenderJobRecord | RenderRefusal | null> {
    // As in the database: a change of the plan that is under way is waited for first, so every check
    // below and the new job are one step.
    await this.billingLocks.get(orgId);
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!creative) return null;
    if (renderIsRunning(creative.productionState, creative.updatedAt)) return "busy";
    const mine = this.creativesList.filter((c) => c.orgId === orgId);
    if (
      creative.stage === "draft" &&
      mine.some((c) => c.stage === "final" && c.sourceDraftId === creative.id && c.sourceRound === creative.refinementRound)
    ) {
      return "final_made";
    }
    if (
      creative.stage === "final" &&
      creative.sourceDraftId &&
      !finalIsOfCurrentDraft(creative, mine.find((c) => c.id === creative.sourceDraftId))
    ) {
      return "earlier_final";
    }
    // Last: a refusal of the ad itself is told before the plan's.
    this.holdBriefRoom(orgId, creative.batchId);
    const now = new Date().toISOString();
    const job: RenderJobRecord = {
      id: randomUUID(),
      orgId,
      kind: "render_creative",
      targetId: creativeId,
      status: "queued",
      createdAt: now,
    };
    creative.productionState = "queued";
    creative.failureReason = null;
    creative.updatedAt = now;
    this.jobsList.unshift(job);
    this.logAudit(orgId, "creative.render_queued", "creative", creativeId, "ok", { actorSub, jobId: job.id });
    return job;
  }

  async refineCreative(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: RefineCreativeInput,
  ): Promise<{ job: RenderJobRecord; creative: CreativeRecord } | RefineRefusal> {
    await this.billingLocks.get(orgId);
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!creative) return "not_found";
    const finalOfImage = this.creativesList.find(
      (c) => c.orgId === orgId && c.stage === "final" && c.sourceDraftId === creativeId && c.sourceRound === creative.refinementRound,
    );
    const refusal = refineRefusal(creative, input, finalOfImage);
    if (refusal) return refusal;
    const answered = this.changeRequestsList.filter(
      (r) => r.orgId === orgId && r.creativeId === creativeId && r.status === "open" && input.changeRequestIds.includes(r.id),
    );
    if (answered.length !== new Set(input.changeRequestIds).size) return "change_request_not_found";
    this.holdBriefRoom(orgId, creative.batchId);
    const now = new Date().toISOString();
    Object.assign(creative, refinedFields(creative, input), { productionState: "queued", failureReason: null, updatedAt: now });
    for (const request of answered) Object.assign(request, { status: "done", resolvedAt: now, resolvedBy: actorSub });
    const job: RenderJobRecord = { id: randomUUID(), orgId, kind: "render_creative", targetId: creativeId, status: "queued", createdAt: now };
    this.jobsList.unshift(job);
    this.logAudit(orgId, "creative.refine", "creative", creativeId, "ok", refineAudit(actorSub, job.id, input));
    return { job, creative };
  }

  private activeRender(orgId: string, jobId: string, creativeId: string) {
    const latest = this.jobsList.find((j) => j.orgId === orgId && j.targetId === creativeId && j.kind === "render_creative");
    return latest?.id === jobId && (latest.status === "queued" || latest.status === "running") ? latest : undefined;
  }

  async claimRenderJob(orgId: string, jobId: string): Promise<boolean> {
    const job = this.jobsList.find((j) => j.orgId === orgId && j.id === jobId);
    if (!job || job.status !== "queued") return false;
    job.status = "running";
    return true;
  }

  async completeRenderJob(
    orgId: string,
    jobId: string,
    creativeId: string,
    mediaKey: string,
    qaDefects: QaDefect[],
    qaStatus: QaStatus,
    rules?: RenderRules,
  ): Promise<{ previousMediaKey: string | null }> {
    if (rules) {
      const brand = this.brands.find((b) => b.orgId === orgId && b.id === rules.brandId);
      checkRenderRules(brand, rules);
    }
    const job = this.activeRender(orgId, jobId, creativeId);
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (!job || creative?.productionState !== "queued") throw new Error("This render is no longer active.");
    job.status = "completed";
    creative.mediaKey = mediaKey;
    creative.productionState = "review_ready";
    creative.failureReason = null;
    creative.approvalState = "pending";
    creative.approvalNote = null;
    creative.rejectKinds = [];
    creative.qaDefects = qaDefects;
    creative.qaStatus = qaStatus;
    creative.updatedAt = new Date().toISOString();
    this.logAudit(orgId, "creative.render_completed", "creative", creativeId, qaStatus, { jobId });
    return { previousMediaKey: creative.previousMediaKey ?? null };
  }

  async failRenderJob(orgId: string, jobId: string, creativeId: string, reason: string): Promise<void> {
    const job = this.activeRender(orgId, jobId, creativeId);
    if (!job) return;
    job.status = "failed";
    const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId);
    if (creative?.productionState === "queued") {
      Object.assign(creative, renderFailureFields(creative, reason), { updatedAt: new Date().toISOString() });
    }
    this.logAudit(orgId, "creative.render_failed", "creative", creativeId, "failed", { jobId, reason });
  }

  async setMemberBrands(orgId: string, actorSub: string, targetSub: string, selection: BrandSelection): Promise<MembershipRecord | "forbidden" | null> {
    return this.underBillingLock(orgId, async () => {
      const actor = this.activeRole(orgId, actorSub);
      if (this.closedOrgs.has(orgId) || (actor !== "owner" && actor !== "admin")) return "forbidden";
      const target = this.memberships.find((m) => m.orgId === orgId && m.userSub === targetSub && m.status === "active");
      if (target?.role !== "member" && target?.role !== "client_reviewer") return null;
      if (target.role === "client_reviewer" && selection.allBrands) return "forbidden";
      if (selection.brandIds.some((id) => !this.brands.some((b) => b.orgId === orgId && b.id === id && b.status === "active"))) return null;
      target.allBrands = selection.allBrands;
      target.brandIds = selection.allBrands ? [] : [...new Set(selection.brandIds)];
      this.logAudit(orgId, "member.brands", "member", targetSub, "ok", { actorSub, allBrands: target.allBrands, brandIds: target.brandIds });
      return { ...target };
    });
  }

  async listMembers(orgId: string): Promise<MembershipRecord[]> {
    return this.memberships.filter((m) => m.orgId === orgId && m.status === "active").map((m) => ({ ...m }));
  }

  async getReviewMailTeam(orgId: string, batchId?: string): Promise<ReviewMailTeam | null> {
    const org = this.orgs.get(orgId);
    if (!org || this.closedOrgs.has(orgId)) return null;
    const brandId = this.batches.find((b) => b.orgId === orgId && b.id === batchId)?.brandId;
    return reviewMailTeam(org.name, (await this.listMembers(orgId)).filter((m) => {
      const selection = selectedBrands(m);
      return !selection || (brandId && selection.includes(brandId));
    }));
  }

  private isLastOwner(orgId: string, target: MembershipRecord): boolean {
    return (
      target.role === "owner" &&
      this.memberships.filter((m) => m.orgId === orgId && m.status === "active" && m.role === "owner").length === 1
    );
  }

  async resetMemberMfa(orgId: string, actorSub: string, targetSub: string, reset: () => Promise<void>): Promise<string | null> {
    return this.underBillingLock(orgId, async () => {
      const org = this.orgs.get(orgId);
      const member = (sub: string) => this.memberships.find((m) => m.orgId === orgId && m.userSub === sub && m.status === "active");
      if (!org || this.closedOrgs.has(orgId) || !mayResetMemberMfa(member(actorSub), member(targetSub))) return null;
      await reset();
      this.clearSignInData(targetSub);
      this.logAudit(orgId, "mfa.owner_reset", "member", targetSub, "ok", { actorSub });
      return org.name;
    });
  }

  async transferOwnership(orgId: string, actorSub: string, targetSub: string) {
    return this.underBillingLock(orgId, async () => {
      const org = this.orgs.get(orgId);
      const active = (sub: string) => this.memberships.find((m) => m.orgId === orgId && m.userSub === sub && m.status === "active");
      const actor = active(actorSub);
      const target = active(targetSub);
      if (!org || this.closedOrgs.has(orgId) || actor?.role !== "owner" || !target || !eligibleForOwnership(target, actorSub)) return null;
      const from = target.role;
      Object.assign(target, { role: "owner", allBrands: true, brandIds: [] });
      actor.role = "admin";
      this.logAudit(orgId, "member.ownership_transferred", "member", targetSub, "ok", { actorSub, from });
      return org.name;
    });
  }

  private clearSignInData(sub: string) {
    this.recoveryCodes.delete(sub);
    this.inboxCodes.delete(sub);
    this.undoLinks.delete(sub);
    this.devices.delete(sub);
  }

  private deactivateMember(target: MembershipRecord) {
    const { orgId, userSub } = target;
    Object.assign(target, { status: "removed", allBrands: true, brandIds: [] });
    this.barredInvites.set(`${orgId}:${userSub}`, new Set(this.invitesList.filter((i) => i.orgId === orgId).map((i) => i.id)));
    for (const i of this.invitesList) {
      const theirs = i.email === target.email.toLowerCase() || i.invitedBy === userSub;
      if (i.orgId === orgId && theirs && i.status === "pending") i.status = "revoked";
    }
  }

  /** The roles are read again at the moment of the change, so a check made earlier in the request cannot go stale. */
  private mayChange(orgId: string, actorSub: string, target: MembershipRecord, newRole?: AssignableRole): boolean {
    const actor = this.memberships.find((m) => m.orgId === orgId && m.userSub === actorSub && m.status === "active");
    if (!actor) return false;
    if (actorSub === target.userSub && !newRole) return true;
    return newRole ? canChangeRole(actor.role, target.role, newRole) : canManageRole(actor.role, target.role);
  }

  async setMemberRole(orgId: string, actorSub: string, targetSub: string, role: AssignableRole): Promise<MemberChange> {
    return this.underBillingLock(orgId, async () => {
      if (this.closedOrgs.has(orgId)) return "forbidden";
      const target = this.memberships.find((m) => m.orgId === orgId && m.userSub === targetSub && m.status === "active");
      if (!target) return null;
      if (!this.mayChange(orgId, actorSub, target, role)) return "forbidden";
      if (role === "owner") return "forbidden";
      if (this.isLastOwner(orgId, target)) return "last_owner";
      if (target.role === "owner") return "forbidden";
      const from = target.role;
      if (from !== role) Object.assign(target, { allBrands: role !== "client_reviewer", brandIds: [] });
      target.role = role;
      this.logAudit(orgId, "member.role", "member", targetSub, "ok", { actorSub, from, to: role });
      return { ...target };
    });
  }

  async removeMember(orgId: string, actorSub: string, targetSub: string): Promise<MemberChange> {
    return this.underBillingLock(orgId, async () => {
      if (this.closedOrgs.has(orgId)) return "forbidden";
      const target = this.memberships.find((m) => m.orgId === orgId && m.userSub === targetSub && m.status === "active");
      if (!target) return null;
      if (!this.mayChange(orgId, actorSub, target)) return "forbidden";
      if (this.isLastOwner(orgId, target)) return "last_owner";
      this.deactivateMember(target);
      this.logAudit(orgId, "member.remove", "member", targetSub, "ok", { actorSub, role: target.role });
      return { ...target };
    });
  }

  /** The token hash never leaves the store. */
  private publicInvite(i: InviteRecord): InviteRecord {
    return { id: i.id, orgId: i.orgId, email: i.email, role: i.role, status: i.status, expiresAt: i.expiresAt, createdAt: i.createdAt };
  }

  async listInvites(orgId: string): Promise<InviteRecord[]> {
    return this.invitesList
      .filter((i) => i.orgId === orgId && i.status === "pending" && new Date(i.expiresAt).getTime() > Date.now())
      .map((i) => this.publicInvite(i));
  }

  private activeRole(orgId: string, userSub: string): OrgRole | undefined {
    return this.memberships.find((m) => m.orgId === orgId && m.userSub === userSub && m.status === "active")?.role;
  }

  async createInvite(
    orgId: string,
    actorSub: string,
    input: CreateInviteInput,
  ): Promise<{ invite: InviteRecord; rawToken: string } | "forbidden" | "rate_limited"> {
    const actorRole = this.activeRole(orgId, actorSub);
    if (!actorRole || !canManageRole(actorRole, input.role)) return "forbidden";
    const now = Date.now();
    const recent = this.invitesList.filter((i) => i.orgId === orgId && Date.parse(i.createdAt) > now - 24 * 3600_000);
    if (recent.length >= INVITES_PER_DAY) return "rate_limited";
    const rawToken = generateInviteToken();
    const invite: InviteRecord = {
      id: randomUUID(),
      orgId,
      email: input.email,
      role: input.role,
      status: "pending",
      expiresAt: new Date(now + INVITE_TTL_MS).toISOString(),
      createdAt: new Date(now).toISOString(),
    };
    this.invitesList.unshift({ ...invite, tokenHash: hashShareToken(rawToken), invitedBy: actorSub });
    this.logAudit(orgId, "invite.create", "invite", invite.id, "ok", { actorSub, role: input.role });
    return { invite, rawToken };
  }

  async revokeInvite(orgId: string, actorSub: string, inviteId: string): Promise<InviteRecord | "forbidden" | null> {
    const invite = this.invitesList.find((i) => i.orgId === orgId && i.id === inviteId && i.status === "pending");
    if (!invite) return null;
    const actorRole = this.activeRole(orgId, actorSub);
    if (!actorRole || !canManageRole(actorRole, invite.role)) return "forbidden";
    invite.status = "revoked";
    this.logAudit(orgId, "invite.revoke", "invite", invite.id, "ok", { actorSub });
    return this.publicInvite(invite);
  }

  async acceptInvite(rawToken: string, userSub: string, verifiedEmail: string): Promise<InviteAcceptance> {
    this.requireAccount(userSub);
    const hash = hashShareToken(rawToken);
    const invite = this.invitesList.find(
      (i) => !this.closedOrgs.has(i.orgId) && i.tokenHash === hash && i.status === "pending" && new Date(i.expiresAt).getTime() > Date.now(),
    );
    if (!invite) return null;
    if (invite.email !== verifiedEmail.trim().toLowerCase()) return "email_mismatch";
    const existing = this.memberships.find((m) => m.orgId === invite.orgId && m.userSub === userSub);
    if (existing?.status === "active") return "already_member";
    if (this.barredInvites.get(`${invite.orgId}:${userSub}`)?.has(invite.id)) return null;
    invite.status = "accepted";
    if (existing) Object.assign(existing, { status: "active", allBrands: invite.role !== "client_reviewer", brandIds: [], role: invite.role, email: invite.email });
    else this.memberships.push({ orgId: invite.orgId, userSub, email: invite.email, role: invite.role, status: "active", allBrands: invite.role !== "client_reviewer", brandIds: [] });
    this.logAudit(invite.orgId, "invite.accept", "member", userSub, "ok", { inviteId: invite.id, role: invite.role });
    return { orgId: invite.orgId, role: invite.role };
  }

  async listShareLinks(orgId: string, batchId?: string, selection?: string[]): Promise<ShareLinkRecord[]> {
    const visible = this.selectedBatches(orgId, selection);
    return this.sharesList
      .filter((s) => s.orgId === orgId && (!batchId || s.batchId === batchId) && (!visible || visible.has(s.batchId)))
      .map((s) => ({
        id: s.id,
        orgId: s.orgId,
        batchId: s.batchId,
        label: s.label,
        status: s.status,
        canApprove: s.canApprove,
        expiresAt: s.expiresAt,
        createdAt: s.createdAt,
        revokedAt: s.revokedAt,
        copyable: s.tokenEnvelope !== null,
      }));
  }

  async createShareLink(
    orgId: string,
    actorSub: string,
    input: CreateShareLinkInput,
  ): Promise<{ share: ShareLinkRecord; rawToken: string } | null> {
    const batch = this.batches.find((b) => b.orgId === orgId && b.id === input.batchId);
    if (!batch) return null;
    const rawToken = generateShareToken();
    const id = randomUUID();
    const tokenEnvelope = await this.vault.encrypt(orgId, `share_link:${id}`, rawToken);
    const now = new Date();
    const share: ShareLinkRecord = {
      id,
      orgId,
      batchId: input.batchId,
      label: input.label,
      status: "active",
      canApprove: input.canApprove,
      expiresAt: new Date(now.getTime() + input.expiresInHours * 3600_000).toISOString(),
      createdAt: now.toISOString(),
      revokedAt: null,
      copyable: true,
    };
    this.sharesList.unshift({ ...share, tokenHash: hashShareToken(rawToken), tokenEnvelope });
    this.logAudit(orgId, "share.create", "share_link", share.id, "ok", { actorSub, batchId: input.batchId });
    return { share, rawToken };
  }

  async revokeShareLink(orgId: string, actorSub: string, shareId: string): Promise<ShareLinkRecord | null> {
    const share = this.sharesList.find((s) => s.orgId === orgId && s.id === shareId);
    if (!share) return null;
    share.status = "revoked";
    share.revokedAt = new Date().toISOString();
    this.logAudit(orgId, "share.revoke", "share_link", share.id, "ok", { actorSub });
    return {
      id: share.id,
      orgId: share.orgId,
      batchId: share.batchId,
      label: share.label,
      status: share.status,
      canApprove: share.canApprove,
      expiresAt: share.expiresAt,
      createdAt: share.createdAt,
      revokedAt: share.revokedAt,
      copyable: share.tokenEnvelope !== null,
    };
  }

  async copyShareLink(orgId: string, actorSub: string, shareId: string): Promise<ShareLinkCopy> {
    const share = this.sharesList.find((s) => s.orgId === orgId && s.id === shareId);
    if (!share) return { ok: false, reason: "not_found" };
    if (share.status !== "active" || Date.parse(share.expiresAt) <= Date.now()) return { ok: false, reason: "inactive" };
    if (!share.tokenEnvelope) return { ok: false, reason: "not_kept" };
    const rawToken = await this.vault.decrypt(orgId, `share_link:${share.id}`, share.tokenEnvelope);
    // Checked again after the decrypt, as the database holds the row: a revoke in between wins.
    if (share.status !== "active" || Date.parse(share.expiresAt) <= Date.now()) return { ok: false, reason: "inactive" };
    this.logAudit(orgId, "share.copy", "share_link", share.id, "ok", { actorSub });
    return { ok: true, rawToken };
  }

  async getShareOrgId(rawToken: string): Promise<string | null> {
    const hash = hashShareToken(rawToken);
    const share = this.sharesList.find(
      (s) => !this.closedOrgs.has(s.orgId) && s.tokenHash === hash && s.status === "active" && new Date(s.expiresAt).getTime() > Date.now(),
    );
    return share?.orgId ?? null;
  }

  async getPublicShareView(rawToken: string): Promise<PublicShareView | null> {
    const hash = hashShareToken(rawToken);
    const share = this.sharesList.find(
      (s) => !this.closedOrgs.has(s.orgId) && s.tokenHash === hash && s.status === "active" && new Date(s.expiresAt).getTime() > Date.now(),
    );
    if (!share) return null;
    const batch = this.batches.find((b) => b.orgId === share.orgId && b.id === share.batchId);
    if (!batch) return null;
    // A client sees the newest final of each draft, not the ones before it, and no draft the team rejected.
    const items = forClientReview(this.creativesList.filter((c) => c.orgId === share.orgId && c.batchId === batch.id))
      .map((c) => ({
        id: c.id,
        stage: c.stage,
        treatment: c.treatment,
        width: c.width,
        height: c.height,
        productionState: c.productionState,
        qaStatus: c.qaStatus,
        approvalState: c.approvalState,
        mediaKey: c.mediaKey ?? null,
      }));
    return {
      label: share.label,
      canApprove: share.canApprove,
      expiresAt: share.expiresAt,
      batch: {
        id: batch.id,
        title: batch.title,
        treatment: batch.treatment,
        headline: batch.headline,
        subline: batch.subline,
      },
      creatives: items,
    };
  }

  private reviewAdsFor(orgId: string, brandIds: string[]) {
    const batches = this.batches.filter((b) => b.orgId === orgId && brandIds.includes(b.brandId));
    const ids = new Set(batches.map((b) => b.id));
    const ads = this.creativesList.filter((c) => c.orgId === orgId && ids.has(c.batchId));
    const shares = this.sharesList.filter((s) => s.orgId === orgId && ids.has(s.batchId)
      && s.status === "active" && Date.parse(s.expiresAt) > Date.now());
    return reviewAds(ads, batches, shares);
  }

  async listReviewAds(orgId: string, brandIds: string[]) {
    return this.reviewAdsFor(orgId, brandIds);
  }

  async decideReview(orgId: string, actorSub: string, creativeId: string, input: ShareDecisionInput, billingLock: boolean): Promise<ReviewResult> {
    return this.underBillingLock(orgId, async () => {
      const member = this.memberships.find((m) => m.orgId === orgId && m.userSub === actorSub && m.status === "active");
      if (this.closedOrgs.has(orgId) || member?.role !== "client_reviewer") return null;
      const billing = this.billing.get(orgId) ?? null;
      const house = this.housePlans.get(orgId) ?? null;
      if (billingLock && (hasNoPlanYet(billing, house) || planHasEnded(billing, house))) return "view_only";
      const ad = this.reviewAdsFor(orgId, selectedBrands(member) ?? []).find((c) => c.id === creativeId);
      if (!ad) return null;
      if (!ad.canApprove) return "view_only";
      if (imageVersion(ad.mediaKey) !== input.imageVersion) return "stale";
      const creative = this.creativesList.find((c) => c.orgId === orgId && c.id === creativeId)!;
      creative.approvalState = input.decision;
      creative.approvalNote = input.note ?? null;
      creative.updatedAt = new Date().toISOString();
      this.logAudit(orgId, "creative.approval", "creative", creativeId, input.decision, { actorSub });
      this.addChangeRequests(creative, input.changes ?? [], "workspace", actorSub, ad.mediaKey);
      return { ...ad, approvalState: input.decision };
    });
  }

  async setCreativeApprovalByShare(
    rawToken: string,
    creativeId: string,
    input: SetApprovalInput,
    options: { refuseEndedPlan?: boolean } = {},
  ): Promise<CreativeRecord | "stale" | "view_only" | null> {
    const hash = hashShareToken(rawToken);
    const share = this.sharesList.find(
      (s) => !this.closedOrgs.has(s.orgId) && s.tokenHash === hash && s.status === "active" && new Date(s.expiresAt).getTime() > Date.now(),
    );
    if (!share) return null;
    if (!share.canApprove) return "view_only";
    if (options.refuseEndedPlan) {
      // As the row lock does in the database: every message from Stripe that is being saved or waits its turn
      // is waited for. Nothing below waits again, so the check and the write are one step.
      let waited: Promise<unknown> | undefined;
      for (let lock = this.billingLocks.get(share.orgId); lock !== waited; lock = this.billingLocks.get(share.orgId)) {
        waited = lock;
        await lock;
      }
      if (this.closedOrgs.has(share.orgId) || share.status !== "active" || new Date(share.expiresAt).getTime() <= Date.now()) return null;
      if (planHasEnded(this.billing.get(share.orgId) ?? null, this.housePlans.get(share.orgId) ?? null)) return "view_only";
    }
    const creative = this.creativesList.find(
      (c) => c.orgId === share.orgId && c.batchId === share.batchId && c.id === creativeId,
    );
    // A draft the team rejected is not on the link, so a client cannot decide on it either.
    if (!creative || !creative.mediaKey || creative.qaStatus !== "pass" || creative.approvalState === "rejected") return null;
    if (creative.mediaKey !== input.reviewedMediaKey) return "stale";
    if (renderIsRunning(creative.productionState, creative.updatedAt)) return "stale";
    creative.approvalState = input.approvalState;
    creative.approvalNote = input.note ?? null;
    creative.updatedAt = new Date().toISOString();
    this.logAudit(share.orgId, "creative.approval", "creative", creativeId, input.approvalState, {
      shareId: share.id,
      shareLabel: share.label,
    });
    this.addChangeRequests(creative, pointsOf(input), "review_link", share.label, creative.mediaKey);
    return creative;
  }

  async listExports(orgId: string): Promise<ExportSummary[]> {
    return this.exportsList.filter((e) => e.orgId === orgId && e.status === "completed").map(exportSummary);
  }

  async getExport(orgId: string, exportId: string): Promise<ExportRequestRecord | null> {
    return this.exportsList.find((e) => e.orgId === orgId && e.id === exportId && e.status === "completed") ?? null;
  }

  async buildExportBundle(
    orgId: string,
    scope: "org_snapshot" | "batch_pack",
    batchId: string | null,
  ): Promise<Record<string, unknown>> {
    const batches = this.batches.filter((b) => b.orgId === orgId && (scope !== "batch_pack" || b.id === batchId));
    const batchIds = new Set(batches.map((b) => b.id));
    const creatives = this.creativesList.filter((c) => c.orgId === orgId && batchIds.has(c.batchId));
    return {
      version: "papa.export.v1",
      exportedAt: new Date().toISOString(),
      scope,
      orgId,
      brands: scope === "org_snapshot" ? this.brands.filter((b) => b.orgId === orgId) : [],
      products: scope === "org_snapshot" ? this.products.filter((p) => p.orgId === orgId) : [],
      facts: scope === "org_snapshot" ? this.facts.filter((f) => f.orgId === orgId) : [],
      campaigns: scope === "org_snapshot" ? this.campaignsList.filter((c) => c.orgId === orgId) : [],
      batches,
      creatives,
      changeRequests: this.changeRequestsList.filter((r) => r.orgId === orgId && creatives.some((c) => c.id === r.creativeId)),
    };
  }

  async collectOrgMediaKeys(orgId: string): Promise<string[]> {
    const keys = new Set<string>(
      mediaKeysOf({
        creatives: this.creativesList.filter((c) => c.orgId === orgId),
        exports: this.exportsList.filter((e) => e.orgId === orgId),
        visualRefs: this.visualRefs.filter((r) => r.orgId === orgId),
        changeRequests: this.changeRequestsList.filter((r) => r.orgId === orgId),
      }),
    );
    // A deleted brand, product or ad still has its files until it is removed for good.
    for (const bin of this.bins.values()) {
      if (bin.orgId === orgId) for (const key of mediaKeysOf(bin.rows)) keys.add(key);
    }
    return [...keys];
  }

  async beginExport(orgId: string, input: CreateExportInput): Promise<ExportRequestRecord | null> {
    let scopedBatchId: string | null = null;
    if (input.scope === "batch_pack") {
      if (!input.batchId) return null;
      const batch = this.batches.find((b) => b.orgId === orgId && b.id === input.batchId);
      if (!batch) return null;
      scopedBatchId = batch.id;
    }
    const now = new Date().toISOString();
    const rec: ExportRequestRecord = {
      id: randomUUID(),
      orgId,
      scope: input.scope,
      batchId: scopedBatchId,
      status: "pending",
      artifactKey: `obj/${randomUUID()}.${input.scope === "batch_pack" ? "zip" : "json"}`,
      createdAt: now,
      completedAt: null,
    };
    this.exportsList.unshift(rec);
    return rec;
  }

  async finishExport(orgId: string, exportId: string, asked: ExportRequester, outcome: ExportOutcome): Promise<ExportSummary | null> {
    // A brief can move to Deleted while its ZIP is being built. Only failure cleanup may touch it there.
    const row = this.exportsList.find((e) => e.orgId === orgId && e.id === exportId)
      ?? (outcome === "failed" ? this.binnedExport(orgId, exportId) : undefined);
    if (!row || row.status !== "pending") return null;
    row.status = outcome === "ok" ? "completed" : "failed";
    row.completedAt = new Date().toISOString();
    this.logAudit(orgId, "export.create", "export_request", exportId, outcome, { ...asked, scope: row.scope });
    return exportSummary(row);
  }

  private binnedExport(orgId: string, exportId: string) {
    for (const bin of this.bins.values()) {
      if (bin.orgId !== orgId) continue;
      const row = bin.rows.exports.find((e) => e.id === exportId);
      if (row) return row;
    }
  }

  async deleteFailedExport(orgId: string, exportId: string): Promise<void> {
    const keep = (e: ExportRequestRecord) => e.orgId !== orgId || e.id !== exportId || e.status !== "failed";
    this.exportsList = this.exportsList.filter(keep);
    for (const bin of this.bins.values()) {
      if (bin.orgId === orgId) bin.rows.exports = bin.rows.exports.filter(keep);
    }
  }

  async beginOrgRemoval(
    orgId: string,
    actorSub: string,
    confirmSlug: string,
    plan?: OrgPlanStep<void>,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.underBillingLock(orgId, async () => {
      const org = this.orgs.get(orgId);
      if (org?.status !== "closed") return { ok: false, reason: "Organisation not found." };
      if (this.activeRole(orgId, actorSub) !== "owner") return { ok: false, reason: "forbidden" };
      if (org.slug !== confirmSlug) return { ok: false, reason: "confirmSlug does not match organisation slug." };
      await plan?.(this.planState(orgId));
      org.status = "removing";
      return { ok: true };
    });
  }

  /** Serialise billing, workspace lifecycle, role changes and Owner resets as the database row locks do. */
  private underBillingLock<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.billingLocks.get(orgId) ?? Promise.resolve()).then(fn);
    this.billingLocks.set(orgId, run.catch(() => undefined));
    return run;
  }

  private planState(orgId: string) {
    return { billing: this.billing.get(orgId) ?? null, setup: this.billingSetups.get(orgId) ?? null };
  }

  async closeOrg(
    orgId: string,
    actorSub: string,
    confirmSlug: string,
    plan?: OrgPlanStep<{ refuse?: string; setup?: OrgBillingSetup }>,
  ): Promise<{ ok: true; removeAfter: string } | { ok: false; reason: string }> {
    // A close waits for a purchase or a message of Stripe that is under way, as the row lock does in the database.
    return this.underBillingLock(orgId, async () => {
      const org = this.orgs.get(orgId);
      if (!org || this.closedOrgs.has(orgId)) return { ok: false, reason: "Organisation not found." };
      if (this.activeRole(orgId, actorSub) !== "owner") return { ok: false, reason: "forbidden" };
      if (org.slug !== confirmSlug) return { ok: false, reason: "confirmSlug does not match organisation slug." };
      const step = await plan?.(this.planState(orgId));
      if (step?.setup) this.billingSetups.set(orgId, step.setup);
      if (step?.refuse) return { ok: false, reason: step.refuse };
      const at = Date.now();
      this.closedOrgs.set(orgId, at);
      org.status = "closed";
      // A restored workspace gets new days.
      this.readOnlyClocks.delete(orgId);
      for (const k of Array.from(this.byok.keys())) {
        if (k.startsWith(`${orgId}:`)) this.byok.delete(k);
      }
      this.logAudit(orgId, "org.close", "organisation", orgId, "ok", { actorSub });
      return { ok: true, removeAfter: new Date(at + ORG_KEEP_MS).toISOString() };
    });
  }

  async listClosedOrgs(userSub: string): Promise<ClosedOrgRecord[]> {
    const out: ClosedOrgRecord[] = [];
    for (const [orgId, at] of this.closedOrgs) {
      const org = this.orgs.get(orgId);
      if (org?.status !== "closed" || this.activeRole(orgId, userSub) !== "owner") continue;
      out.push({ id: org.id, name: org.name, slug: org.slug, closedAt: new Date(at).toISOString(), removeAfter: new Date(at + ORG_KEEP_MS).toISOString() });
    }
    return out;
  }

  async restoreOrg(orgId: string, actorSub: string, plan?: OrgPlanStep<OrgBillingInput | null>): Promise<boolean> {
    return this.underBillingLock(orgId, async () => {
      const org = this.orgs.get(orgId);
      const closedAt = this.closedOrgs.get(orgId);
      if (org?.status !== "closed" || closedAt === undefined || this.activeRole(orgId, actorSub) !== "owner") return false;
      // After its 30 days a workspace belongs to the daily removal, which may have taken its files already.
      if (closedAt <= Date.now() - ORG_KEEP_MS) return false;
      const billing = await plan?.(this.planState(orgId));
      const kept = this.billing.get(orgId);
      if (billing) this.billing.set(orgId, { ...billing, pending: billing.pending ?? null, orgId, openDisputes: kept?.openDisputes ?? [], updatedAt: new Date().toISOString() });
      this.closedOrgs.delete(orgId);
      org.status = "active";
      this.logAudit(orgId, "org.restore", "organisation", orgId, "ok", { actorSub });
      return true;
    });
  }

  private removalDue(orgId: string): boolean {
    const at = this.closedOrgs.get(orgId);
    return at !== undefined && (this.orgs.get(orgId)?.status === "removing" || at < Date.now() - ORG_KEEP_MS);
  }

  async listOrgsPastKeep(): Promise<string[]> {
    return [...this.closedOrgs.keys()].filter((id) => this.removalDue(id)).slice(0, 50);
  }

  async endExpiredOrgPlan(orgId: string, plan: OrgPlanStep<void>): Promise<boolean> {
    return this.underBillingLock(orgId, async () => {
      if (!this.removalDue(orgId)) return false;
      await plan(this.planState(orgId));
      return true;
    });
  }

  async removeExpiredOrg(orgId: string, plan?: OrgPlanStep<void>): Promise<boolean> {
    return this.underBillingLock(orgId, async () => {
      if (!this.removalDue(orgId)) return false;
      await plan?.(this.planState(orgId));
      this.dropOrg(orgId);
      return true;
    });
  }

  async deleteItem(orgId: string, actorSub: string, kind: DeletableKind, itemId: string): Promise<DeleteItemResult> {
    const mine = <T extends { orgId: string }>(list: T[], hit: (row: T) => boolean) => list.filter((row) => row.orgId === orgId && hit(row));
    let label: string;
    let batchRows: CreativeBatchRecord[] = [];
    let creativeRows: CreativeRecord[];
    const rows = emptyBinRows();
    if (kind === "creative") {
      creativeRows = mine(this.creativesList, (c) => c.id === itemId);
      const batch = this.batches.find((b) => b.orgId === orgId && b.id === creativeRows[0]?.batchId);
      if (!batch) return { ok: false, reason: "not_found" };
      label = batch.title;
    } else {
      const owns = (row: { brandId: string; productId: string | null }) => (kind === "brand" ? row.brandId : row.productId) === itemId;
      const item = kind === "brand" ? this.brands.find((b) => b.orgId === orgId && b.id === itemId) : this.products.find((p) => p.orgId === orgId && p.id === itemId);
      if (!item) return { ok: false, reason: "not_found" };
      label = item.name;
      batchRows = mine(this.batches, owns);
      const batchIds = new Set(batchRows.map((b) => b.id));
      creativeRows = mine(this.creativesList, (c) => batchIds.has(c.batchId));
      rows.brands = kind === "brand" ? mine(this.brands, (b) => b.id === itemId) : [];
      rows.products = mine(this.products, (p) => (kind === "brand" ? p.brandId : p.id) === itemId);
      rows.facts = mine(this.facts, owns);
      rows.visualRefs = mine(this.visualRefs, owns);
      rows.campaigns = mine(this.campaignsList, owns);
      rows.batches = batchRows;
      rows.shares = mine(this.sharesList, (l) => batchIds.has(l.batchId));
      rows.exports = mine(this.exportsList, (e) => e.batchId !== null && batchIds.has(e.batchId));
    }
    if (creativeRows.some((c) => renderIsRunning(c.productionState, c.updatedAt))) return { ok: false, reason: "busy" };
    const creativeIds = new Set(creativeRows.map((c) => c.id));
    rows.creatives = creativeRows;
    rows.changeRequests = mine(this.changeRequestsList, (r) => creativeIds.has(r.creativeId));

    const out = <T>(list: T[], taken: T[]) => list.filter((row) => !taken.includes(row));
    if (kind === "brand") {
      for (const member of this.memberships) {
        if (member.orgId === orgId && member.brandIds) member.brandIds = member.brandIds.filter((id) => id !== itemId);
      }
    }
    this.brands = out(this.brands, rows.brands);
    this.products = out(this.products, rows.products);
    this.facts = out(this.facts, rows.facts);
    this.visualRefs = out(this.visualRefs, rows.visualRefs);
    this.campaignsList = out(this.campaignsList, rows.campaigns);
    this.batches = out(this.batches, rows.batches);
    this.creativesList = out(this.creativesList, rows.creatives);
    this.changeRequestsList = out(this.changeRequestsList, rows.changeRequests);
    this.sharesList = out(this.sharesList, rows.shares);
    this.exportsList = out(this.exportsList, rows.exports);
    for (const b of rows.brands) this.enqueueOutbox(orgId, "brand", b.id, "delete", {});
    for (const p of rows.products) this.enqueueOutbox(orgId, "product", p.id, "delete", {});
    for (const f of rows.facts) this.enqueueOutbox(orgId, "fact", f.id, "delete", {});
    for (const r of rows.visualRefs) this.enqueueOutbox(orgId, "visual_reference", r.id, "delete", {});

    const id = randomUUID();
    const bin: MemoryBin = { id, orgId, kind, itemId, label, deletedBy: actorSub, deletedAt: Date.now(), rows };
    this.bins.set(id, bin);
    this.logAudit(orgId, `${kind}.delete`, kind, itemId, "ok", { actorSub });
    return { ok: true, deleted: deletedItemRecord(bin) };
  }

  async listDeletedItems(orgId: string, selection?: string[]): Promise<DeletedItemRecord[]> {
    const cut = Date.now() - ORG_KEEP_MS;
    const visible = this.selectedBatches(orgId, selection);
    return [...this.bins.values()]
      .filter((bin) => bin.orgId === orgId && bin.deletedAt > cut)
      .filter((bin) => !visible || (bin.kind === "creative" && bin.rows.creatives.some((c) => visible.has(c.batchId))))
      .sort((a, b) => b.deletedAt - a.deletedAt)
      .map(deletedItemRecord);
  }

  async restoreItem(
    orgId: string,
    actorSub: string,
    deletedId: string,
    mayRestore: (kind: DeletableKind) => boolean,
  ): Promise<RestoreItemResult> {
    const bin = this.bins.get(deletedId);
    // After its 30 days an item belongs to the daily removal, which may have taken its files already.
    if (!bin || bin.orgId !== orgId || bin.deletedAt <= Date.now() - ORG_KEEP_MS) return { ok: false, reason: "not_found" };
    if (!mayRestore(bin.kind)) return { ok: false, reason: "forbidden" };
    const { rows } = bin;
    if (bin.kind === "brand") {
      await this.billingLocks.get(orgId);
      const room = this.brandRoomNow(orgId);
      // A paused brand comes back paused and takes no room.
      const opened = rows.brands.filter((b) => !b.pausedAt).length;
      if (room.limit !== null && opened > 0 && room.used + opened > room.limit) return { ok: false, reason: "brand_limit", limit: room.limit };
    }
    if (bin.kind === "product" && !this.brands.some((b) => b.orgId === orgId && b.id === rows.products[0]?.brandId)) {
      return { ok: false, reason: "parent_deleted" };
    }
    if (bin.kind === "creative") {
      const ad = rows.creatives[0];
      if (!ad || !this.batches.some((b) => b.orgId === orgId && b.id === ad.batchId)) return { ok: false, reason: "parent_deleted" };
      if (
        ad.stage === "final" &&
        ad.sourceDraftId &&
        this.creativesList.some(
          (c) => c.orgId === orgId && c.stage === "final" && c.sourceDraftId === ad.sourceDraftId && c.sourceRound === ad.sourceRound,
        )
      ) {
        return { ok: false, reason: "final_exists" };
      }
    }
    this.brands.push(...rows.brands);
    this.products.push(...rows.products);
    this.facts.push(...rows.facts);
    this.visualRefs.push(...rows.visualRefs);
    this.campaignsList.push(...rows.campaigns);
    this.batches.push(...rows.batches);
    this.creativesList.push(...rows.creatives);
    this.changeRequestsList.push(...rows.changeRequests);
    this.sharesList.push(...rows.shares);
    this.exportsList.push(...rows.exports);
    for (const b of rows.brands) this.enqueueOutbox(orgId, "brand", b.id, "upsert", brandSearchPayload(b));
    for (const p of rows.products) this.enqueueOutbox(orgId, "product", p.id, "upsert", productSearchPayload(p));
    for (const f of rows.facts) this.enqueueOutbox(orgId, "fact", f.id, "upsert", factSearchPayload(f));
    for (const r of rows.visualRefs) {
      if (r.status === "verified") this.enqueueOutbox(orgId, "visual_reference", r.id, "upsert", visualRefSearchPayload(r));
    }
    this.bins.delete(deletedId);
    this.logAudit(orgId, `${bin.kind}.restore`, bin.kind, bin.itemId, "ok", { actorSub });
    return { ok: true, restored: deletedItemRecord(bin) };
  }

  async listDeletedItemsPastKeep(): Promise<Array<{ orgId: string; deletedId: string }>> {
    const cut = Date.now() - ORG_KEEP_MS;
    return [...this.bins.values()]
      .filter((bin) => bin.deletedAt < cut)
      .sort((a, b) => a.deletedAt - b.deletedAt)
      .slice(0, 50)
      .map((bin) => ({ orgId: bin.orgId, deletedId: bin.id }));
  }

  async collectDeletedItemMediaKeys(orgId: string, deletedId: string): Promise<string[]> {
    const bin = this.bins.get(deletedId);
    return bin && bin.orgId === orgId ? mediaKeysOf(bin.rows) : [];
  }

  async removeExpiredDeletedItem(orgId: string, deletedId: string): Promise<boolean> {
    const bin = this.bins.get(deletedId);
    if (!bin || bin.orgId !== orgId || bin.deletedAt >= Date.now() - ORG_KEEP_MS) return false;
    this.bins.delete(deletedId);
    return true;
  }

  private stripeEventIds = new Set<string>();
  private billing = new Map<string, OrgBillingRecord>();
  private billingLocks = new Map<string, Promise<unknown>>();

  async hasStripeEvent(eventId: string): Promise<boolean> {
    return this.stripeEventIds.has(eventId);
  }

  async recordStripeEvent(eventId: string, _type: string): Promise<void> {
    this.stripeEventIds.add(eventId);
  }

  async updateOrgBilling(
    orgId: string,
    event: { id: string; type: string } | null,
    next: (current: OrgBillingRecord | null) => Promise<OrgBillingInput | null>,
    mails?: (before: OrgBillingRecord | null, after: OrgBillingInput) => PlanMailDraft[],
  ): Promise<"saved" | "kept_as_is" | "repeat" | "unknown_workspace"> {
    // One at a time for a workspace, as the row lock does in the database.
    const before = this.billingLocks.get(orgId) ?? Promise.resolve();
    const run = before.then(async () => {
      if (event && this.stripeEventIds.has(event.id)) return "repeat" as const;
      if (!this.orgs.has(orgId)) {
        if (event) this.stripeEventIds.add(event.id);
        return "unknown_workspace" as const;
      }
      const billing = await next(this.billing.get(orgId) ?? null);
      if (event) this.stripeEventIds.add(event.id);
      if (!this.orgs.has(orgId)) return "unknown_workspace" as const;
      if (!billing) return "kept_as_is" as const;
      for (const mail of mails?.(this.billing.get(orgId) ?? null, billing) ?? []) this.owePlanMail(orgId, mail);
      this.billing.set(orgId, { ...billing, pending: billing.pending ?? null, orgId, openDisputes: this.billing.get(orgId)?.openDisputes ?? [], updatedAt: new Date().toISOString() });
      if (!planHasEnded(billing, null)) this.readOnlyClocks.delete(orgId);
      // The Checkout did its work: Stripe's message about its plan is here.
      const setup = this.billingSetups.get(orgId);
      if (setup) this.billingSetups.set(orgId, { ...setup, checkoutSessionId: null, checkoutExpiresAt: null });
      return "saved" as const;
    });
    this.billingLocks.set(orgId, run.catch(() => undefined));
    return run;
  }

  async listOpenDisputes(limit: number) {
    return [...this.billing.values()]
      .filter((row) => row.openDisputes?.length)
      .map((row) => ({ row, order: Math.random() }))
      .sort((a, b) => a.order - b.order)
      .slice(0, limit)
      .map(({ row }) => ({ orgId: row.orgId, ids: [...(row.openDisputes ?? [])] }));
  }

  async setOrgDispute(
    orgId: string,
    event: { id: string; type: string } | null,
    next: (current: OrgBillingRecord | null) => Promise<{ id: string; open: boolean } | null>,
  ): Promise<"saved" | "kept_as_is" | "repeat" | "unknown_workspace" | "no_plan"> {
    // One at a time for a workspace, as the row lock does in the database.
    const before = this.billingLocks.get(orgId) ?? Promise.resolve();
    const run = before.then(async () => {
      if (event && this.stripeEventIds.has(event.id)) return "repeat" as const;
      if (!this.orgs.has(orgId)) {
        if (event) this.stripeEventIds.add(event.id);
        return "unknown_workspace" as const;
      }
      // No plan is kept yet: nothing is marked, so the message can come again after the one that brings the plan.
      if (!this.billing.has(orgId)) return "no_plan" as const;
      const dispute = await next(this.billing.get(orgId) ?? null);
      if (event) this.stripeEventIds.add(event.id);
      if (!this.orgs.has(orgId)) return "unknown_workspace" as const;
      const row = this.billing.get(orgId);
      if (!dispute || !row) return "kept_as_is" as const;
      const others = (row.openDisputes ?? []).filter((id) => id !== dispute.id);
      if (dispute.open && !(row.openDisputes ?? []).includes(dispute.id)) this.owePlanMail(orgId, { kind: "dispute_opened", key: `dispute_opened:${dispute.id}`, facts: {} });
      this.billing.set(orgId, { ...row, openDisputes: dispute.open ? [...others, dispute.id] : others, updatedAt: new Date().toISOString() });
      // The 90 days of a read-only workspace do not run in a dispute: they start from the top when it closes.
      if (dispute.open) this.readOnlyClocks.delete(orgId);
      return "saved" as const;
    });
    this.billingLocks.set(orgId, run.catch(() => undefined));
    return run;
  }

  async getOrgBilling(orgId: string): Promise<OrgBillingRecord | null> {
    return this.billing.get(orgId) ?? null;
  }

  private firstDraftsMailed = new Set<string>();

  async listTrialsDueFirstDraftsMail(): Promise<string[]> {
    return [...this.billing.values()]
      .filter((b) => isTrialMailDue(b.status, b.trialEnd) && !this.firstDraftsMailed.has(b.orgId))
      .sort((a, b) => (a.trialEnd ?? "").localeCompare(b.trialEnd ?? ""))
      .map((b) => b.orgId);
  }

  async claimFirstDraftsMail(orgId: string): Promise<FirstDraftsMailClaim | null> {
    // One at a time for a workspace, as the row lock does in the database.
    const before = this.billingLocks.get(orgId) ?? Promise.resolve();
    const run = before.then(() => {
      const billing = this.billing.get(orgId);
      const org = this.orgs.get(orgId);
      if (!billing || !org || this.closedOrgs.has(orgId) || this.firstDraftsMailed.has(orgId)) return null;
      if (!isTrialMailDue(billing.status, billing.trialEnd)) return null;
      // An image made and then deleted counts as made: its row is in the bin.
      const binned = [...this.bins.values()].filter((bin) => bin.orgId === orgId).flatMap((bin) => bin.rows.creatives);
      if ([...this.creativesList, ...binned].some((c) => c.orgId === orgId && c.mediaKey)) return null;
      const owner = this.memberships.find((m) => m.orgId === orgId && m.role === "owner" && m.status === "active");
      if (!owner) return null;
      this.firstDraftsMailed.add(orgId);
      return { to: owner.email, workspaceName: org.name, trialEnd: billing.trialEnd! };
    });
    this.billingLocks.set(orgId, run.catch(() => undefined));
    return run;
  }

  async releaseFirstDraftsMail(orgId: string): Promise<void> {
    this.firstDraftsMailed.delete(orgId);
  }

  private planMails = new Map<string, PlanMailDraft & { id: string; orgId: string; createdAt: number; takenAt: number | null; token: string | null; sent: boolean }>();

  private owePlanMail(orgId: string, mail: PlanMailDraft): void {
    const key = `${orgId}:${mail.key}`;
    if (!this.planMails.has(key)) this.planMails.set(key, { ...mail, id: randomUUID(), orgId, createdAt: Date.now(), takenAt: null, token: null, sent: false });
  }

  private planMailIsDue(mail: { createdAt: number; takenAt: number | null; sent: boolean }): boolean {
    const now = Date.now();
    return !mail.sent && mail.createdAt > now - PLAN_MAIL_KEEP_MS && (mail.takenAt === null || mail.takenAt <= now - PLAN_MAIL_HOLD_MS);
  }

  async listPlanDateOrgs(): Promise<string[]> {
    const now = Date.now();
    return [...this.billing.values()]
      .filter((b) => b.status === "past_due" || (b.status === "trialing" && !b.cancelAtPeriodEnd && b.trialEnd !== null && Date.parse(b.trialEnd) > now && Date.parse(b.trialEnd) <= now + 3 * 86_400_000))
      .map((b) => b.orgId);
  }

  async owePlanDateMails(orgId: string, mails: (billing: OrgBillingRecord, failedAt: string | null) => PlanMailDraft[]): Promise<number> {
    return this.underBillingLock(orgId, async () => {
      const billing = this.billing.get(orgId);
      if (!billing || !this.orgs.has(orgId) || this.closedOrgs.has(orgId)) return 0;
      const failed = [...this.planMails.values()].filter((m) => m.orgId === orgId && m.kind === "payment_failed").sort((a, b) => b.createdAt - a.createdAt)[0];
      const before = this.planMails.size;
      for (const mail of mails(billing, failed ? new Date(failed.createdAt).toISOString() : null)) this.owePlanMail(orgId, mail);
      return this.planMails.size - before;
    });
  }

  async listPlanMailsDue(): Promise<Array<{ orgId: string; id: string }>> {
    return [...this.planMails.values()]
      .filter((m) => this.planMailIsDue(m))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((m) => ({ orgId: m.orgId, id: m.id }));
  }

  async claimPlanMail(orgId: string, id: string): Promise<PlanMailClaim | null> {
    return this.underBillingLock(orgId, async () => {
      const mail = [...this.planMails.values()].find((m) => m.orgId === orgId && m.id === id);
      const org = this.orgs.get(orgId);
      if (!mail || !this.planMailIsDue(mail) || !org || this.closedOrgs.has(orgId)) return null;
      const owner = this.memberships.find((m) => m.orgId === orgId && m.role === "owner" && m.status === "active");
      if (!owner) return null;
      mail.takenAt = Date.now();
      mail.token = randomUUID();
      return { kind: mail.kind, facts: mail.facts, to: owner.email, workspaceName: org.name, token: mail.token };
    });
  }

  async releasePlanMail(orgId: string, id: string, token: string): Promise<void> {
    const mail = [...this.planMails.values()].find((m) => m.orgId === orgId && m.id === id);
    if (mail && mail.token === token && !mail.sent) {
      mail.takenAt = null;
      mail.token = null;
    }
  }

  async markPlanMailSent(orgId: string, id: string, token: string): Promise<void> {
    const mail = [...this.planMails.values()].find((m) => m.orgId === orgId && m.id === id);
    if (mail && mail.token === token) mail.sent = true;
  }

  private readOnlyClocks = new Map<string, ReadOnlyClock>();

  async listReadOnlyKeepDue(): Promise<string[]> {
    // The one looked at longest ago first, as in the database.
    return [...this.billing.values()]
      .filter((b) => planHasEnded(b, null) || this.readOnlyClocks.has(b.orgId))
      .map((b) => b.orgId)
      .sort((a, b) => (this.readOnlyChecked.get(a) ?? 0) - (this.readOnlyChecked.get(b) ?? 0));
  }

  private readOnlyChecked = new Map<string, number>();
  private planChecked = new Map<string, number>();
  async listPlansToCheck(checkedBefore: Date, writtenBefore: Date, limit: number): Promise<Array<{ orgId: string; subscriptionId: string }>> {
    return [...this.billing.values()]
      .filter((b) => {
        const checked = this.planChecked.get(b.orgId);
        const written = Date.parse(b.updatedAt);
        if (written >= writtenBefore.getTime()) return false;
        if (checked === undefined) return true;
        return checked < checkedBefore.getTime() && ((b.status !== "canceled" && b.status !== "incomplete_expired") || checked < written);
      })
      .sort((a, b) => (this.planChecked.get(a.orgId) ?? 0) - (this.planChecked.get(b.orgId) ?? 0))
      .slice(0, limit)
      .map((b) => ({ orgId: b.orgId, subscriptionId: b.stripeSubscriptionId }));
  }

  async listKnownSubscriptionIds(subscriptionIds: string[]): Promise<Set<string>> {
    if (subscriptionIds.length === 0) return new Set();
    const wanted = new Set(subscriptionIds);
    const known = new Set<string>();
    for (const b of this.billing.values()) {
      if (wanted.has(b.stripeSubscriptionId) && b.status !== "canceled" && b.status !== "incomplete_expired") {
        known.add(b.stripeSubscriptionId);
      }
    }
    return known;
  }

  async markPlanChecked(orgId: string): Promise<void> {
    if (this.billing.has(orgId)) this.planChecked.set(orgId, Date.now());
  }

  async getPlanCheckGateSummary(): Promise<{ hasOpenDisputes: boolean; nextPlanDueAt: number | null }> {
    let hasOpenDisputes = false;
    let nextPlanDueAt: number | null = null;
    for (const b of this.billing.values()) {
      if ((b.openDisputes?.length ?? 0) > 0) hasOpenDisputes = true;
      const checked = this.planChecked.get(b.orgId);
      const written = Date.parse(b.updatedAt);
      let planDue: number | null = null;
      if (checked === undefined) {
        planDue = written + 3_600_000;
      } else if ((b.status !== "canceled" && b.status !== "incomplete_expired") || checked < written) {
        planDue = Math.max(checked + 86_400_000, written + 3_600_000);
      }
      if (planDue !== null && (nextPlanDueAt === null || planDue < nextPlanDueAt)) nextPlanDueAt = planDue;
    }
    return { hasOpenDisputes, nextPlanDueAt };
  }

  async getPlanMailGateSummary(now = new Date()): Promise<{ planMailPending: boolean; nextMailDueAt: number | null }> {
    const nowMs = now.getTime();
    let planMailPending = false;
    let nextMailDueAt: number | null = null;
    for (const m of this.planMails.values()) {
      if (!m.sent && m.createdAt > nowMs - PLAN_MAIL_KEEP_MS && this.orgs.has(m.orgId) && !this.closedOrgs.has(m.orgId)) {
        planMailPending = true;
        break;
      }
    }
    for (const b of this.billing.values()) {
      if (!this.orgs.has(b.orgId) || this.closedOrgs.has(b.orgId)) continue;
      if (b.status === "trialing" && !b.cancelAtPeriodEnd && b.trialEnd !== null) {
        const trialEndMs = Date.parse(b.trialEnd);
        const dueAt = trialEndMs - 3 * 86_400_000;
        if (dueAt > nowMs) {
          if (nextMailDueAt === null || dueAt < nextMailDueAt) nextMailDueAt = dueAt;
        } else if (trialEndMs > nowMs) {
          const chargeSoonKey = `charge_soon:${b.stripeSubscriptionId}`;
          const hasChargeSoon = [...this.planMails.values()].some((m) => m.orgId === b.orgId && m.key === chargeSoonKey);
          if (!hasChargeSoon) planMailPending = true;
        }
      } else if (b.status === "past_due") {
        const failed = [...this.planMails.values()]
          .filter((m) => m.orgId === b.orgId && m.kind === "payment_failed")
          .sort((a, bMail) => bMail.createdAt - a.createdAt)[0];
        if (!failed) continue;
        const readOnlyKey = `read_only_soon:${b.stripeSubscriptionId}:${b.currentPeriodEnd}`;
        const hasReadOnlySoon = [...this.planMails.values()].some((m) => m.orgId === b.orgId && m.key === readOnlyKey);
        if (hasReadOnlySoon) continue;
        const dueAt = failed.createdAt + 5 * 86_400_000;
        const graceEnd = failed.createdAt + 7 * 86_400_000;
        if (dueAt <= nowMs && nowMs < graceEnd) {
          planMailPending = true;
        } else if (dueAt > nowMs) {
          if (nextMailDueAt === null || dueAt < nextMailDueAt) nextMailDueAt = dueAt;
        }
      }
    }
    return { planMailPending, nextMailDueAt };
  }

  async stepReadOnlyKeep(orgId: string, now = Date.now()): Promise<ReadOnlyKeepStep | null> {
    return this.underBillingLock(orgId, async () => {
      const org = this.orgs.get(orgId);
      const billing = this.billing.get(orgId);
      this.readOnlyChecked.set(orgId, now);
      if (!org || !billing || this.closedOrgs.has(orgId)) return null;
      const clock = this.readOnlyClocks.get(orgId) ?? { since: null, subscriptionId: null, firstMailAt: null, lastMailAt: null };
      const act = readOnlyKeepAct(billing, this.housePlans.get(orgId) ?? null, clock, now);
      const at = new Date(now).toISOString();
      if (act === "clear") this.readOnlyClocks.delete(orgId);
      if (act === "start") this.readOnlyClocks.set(orgId, { since: at, subscriptionId: billing.stripeSubscriptionId, firstMailAt: null, lastMailAt: null });
      if (act === "first_mail" || act === "last_mail") {
        const owner = this.memberships.find((m) => m.orgId === orgId && m.role === "owner" && m.status === "active");
        if (!owner) return null;
        const which = act === "first_mail" ? "first" : "last";
        this.readOnlyClocks.set(orgId, { ...clock, ...(which === "first" ? { firstMailAt: at } : { lastMailAt: at }) });
        return { kind: "mail", mail: { to: owner.email, workspaceName: org.name, which, deleteOn: readOnlyDeleteDay(clock.since!, which, now) } };
      }
      if (act === "delete") {
        this.closedOrgs.set(orgId, now);
        org.status = "closed";
        for (const k of Array.from(this.byok.keys())) {
          if (k.startsWith(`${orgId}:`)) this.byok.delete(k);
        }
        // A restored workspace gets new days.
        this.readOnlyClocks.delete(orgId);
        this.logAudit(orgId, "org.close", "organisation", orgId, "ok", { reason: "plan_ended" });
        return { kind: "deleted" };
      }
      return null;
    });
  }

  async releaseReadOnlyMail(orgId: string, which: "first" | "last"): Promise<void> {
    const clock = this.readOnlyClocks.get(orgId);
    if (clock) this.readOnlyClocks.set(orgId, { ...clock, ...(which === "first" ? { firstMailAt: null } : { lastMailAt: null }) });
  }

  private housePlans = new Map<string, HousePlan>();
  private hadHousePlans = new Set<string>();

  async getHousePlan(orgId: string): Promise<HousePlan | null> {
    return this.housePlans.get(orgId) ?? null;
  }

  async hadHousePlan(orgId: string): Promise<boolean> {
    return this.hadHousePlans.has(orgId);
  }

  /** For tests: what `scripts/house-plan.mjs` does in the database. The Store has no such method. */
  setHousePlanByHand(orgId: string, plan: HousePlan | null) {
    if (plan) {
      this.housePlans.set(orgId, plan);
      this.hadHousePlans.add(orgId);
      this.readOnlyClocks.delete(orgId);
    } else this.housePlans.delete(orgId);
  }

  private trialCards = new Map<string, { cardHash: string; orgId: string; repeat: boolean }>();

  async claimTrialCard(input: { subscriptionId: string; cardHash: string; orgId: string }): Promise<"first" | "repeat"> {
    const mine = this.trialCards.get(input.subscriptionId);
    if (mine) return mine.repeat ? "repeat" : "first";
    const repeat = [...this.trialCards.values()].some((row) => row.cardHash === input.cardHash);
    this.trialCards.set(input.subscriptionId, { cardHash: input.cardHash, orgId: input.orgId, repeat });
    return repeat ? "repeat" : "first";
  }

  private billingSetups = new Map<string, OrgBillingSetup>();

  async withOrgBillingLock<T>(
    orgId: string,
    fn: (state: { billing: OrgBillingRecord | null; setup: OrgBillingSetup | null; house: HousePlan | null; hadHouse: boolean }) => Promise<{ answer: T; setup?: OrgBillingSetup; billing?: OrgBillingInput }>,
    mails?: (before: OrgBillingRecord | null, after: OrgBillingInput) => PlanMailDraft[],
  ): Promise<T | null> {
    const before = this.billingLocks.get(orgId) ?? Promise.resolve();
    const run = before.then(async () => {
      if (!this.orgs.has(orgId) || this.closedOrgs.has(orgId)) return null;
      const out = await fn({ billing: this.billing.get(orgId) ?? null, setup: this.billingSetups.get(orgId) ?? null, house: this.housePlans.get(orgId) ?? null, hadHouse: this.hadHousePlans.has(orgId) });
      if (out.setup && this.orgs.has(orgId)) this.billingSetups.set(orgId, out.setup);
      if (out.billing && this.orgs.has(orgId)) for (const mail of mails?.(this.billing.get(orgId) ?? null, out.billing) ?? []) this.owePlanMail(orgId, mail);
      if (out.billing && this.orgs.has(orgId)) this.billing.set(orgId, { ...out.billing, pending: out.billing.pending ?? null, orgId, openDisputes: this.billing.get(orgId)?.openDisputes ?? [], updatedAt: new Date().toISOString() });
      return out.answer;
    });
    this.billingLocks.set(orgId, run.catch(() => undefined));
    return run;
  }

  private dropOrg(orgId: string): void {
    this.closedOrgs.delete(orgId);
    this.readOnlyClocks.delete(orgId);
    this.readOnlyChecked.delete(orgId);
    for (const [key, mail] of this.planMails) if (mail.orgId === orgId) this.planMails.delete(key);
    this.billing.delete(orgId);
    this.billingSetups.delete(orgId);
    this.housePlans.delete(orgId);
    this.hadHousePlans.delete(orgId);
    for (const [id, bin] of this.bins) {
      if (bin.orgId === orgId) this.bins.delete(id);
    }
    this.orgs.delete(orgId);
    this.memberships = this.memberships.filter((m) => m.orgId !== orgId);
    this.brands = this.brands.filter((b) => b.orgId !== orgId);
    this.products = this.products.filter((p) => p.orgId !== orgId);
    this.facts = this.facts.filter((f) => f.orgId !== orgId);
    this.grants = this.grants.filter((g) => g.orgId !== orgId);
    this.batches = this.batches.filter((b) => b.orgId !== orgId);
    this.jobsList = this.jobsList.filter((j) => j.orgId !== orgId);
    this.campaignsList = this.campaignsList.filter((c) => c.orgId !== orgId);
    this.changeRequestsList = this.changeRequestsList.filter((r) => r.orgId !== orgId);
    this.creativesList = this.creativesList.filter((c) => c.orgId !== orgId);
    this.sharesList = this.sharesList.filter((s) => s.orgId !== orgId);
    this.invitesList = this.invitesList.filter((i) => i.orgId !== orgId);
    this.exportsList = this.exportsList.filter((e) => e.orgId !== orgId);
    this.visualRefs = this.visualRefs.filter((r) => r.orgId !== orgId);
    this.outbox = this.outbox.filter((o) => o.orgId !== orgId);
    this.audits = this.audits.filter((a) => a.orgId !== orgId);
    for (const k of Array.from(this.byok.keys())) {
      if (k.startsWith(`${orgId}:`)) this.byok.delete(k);
    }
  }

  async listAuditEvents(orgId: string, limit = 50, beforeId?: string): Promise<AuditEventRecord[]> {
    const events = this.audits.filter((a) => a.orgId === orgId);
    const start = beforeId ? events.findIndex((event) => event.id === beforeId) + 1 : 0;
    if (beforeId && !start) return [];
    return events.slice(start, start + limit);
  }

  async recordSignIn(userSub: string): Promise<void> {
    for (const org of await this.listUserOrgs(userSub)) this.logAudit(org.id, "auth.sign_in", "member", userSub, "ok", { actorSub: userSub });
  }

  async recordResearchRequest(orgId: string, actorSub: string): Promise<void> {
    this.logAudit(orgId, "research.request", "provider", "parallel", "ok", { actorSub });
  }

  async recordExportDownload(orgId: string, exportId: string, asked: ExportRequester, outcome: ExportOutcome): Promise<void> {
    this.logAudit(orgId, "export.download", "export_request", exportId, outcome, asked);
  }

  private enqueueOutbox(
    orgId: string,
    entityType: SearchEntityType,
    entityId: string,
    operation: "upsert" | "delete",
    payload: Record<string, unknown>,
  ) {
    this.outbox.push({
      id: randomUUID(),
      orgId,
      entityType,
      entityId,
      operation,
      payload,
      status: "pending",
      attempts: 0,
      lastError: null,
      createdAt: new Date().toISOString(),
      processedAt: null,
    });
  }

  async listVisualReferences(orgId: string, brandId?: string, productId?: string, selection?: string[]): Promise<VisualReferenceRecord[]> {
    return this.visualRefs.filter(
      (r) => r.orgId === orgId && (!selection || selection.includes(r.brandId)) && (!brandId || r.brandId === brandId) && (!productId || r.productId === productId),
    );
  }

  async getVisualReference(orgId: string, refId: string): Promise<VisualReferenceRecord | null> {
    return this.visualRefs.find((r) => r.orgId === orgId && r.id === refId) ?? null;
  }

  async createVisualReference(
    orgId: string,
    actorSub: string,
    input: CreateVisualReferenceInput,
  ): Promise<VisualReferenceRecord | null> {
    if (!this.brands.some((b) => b.orgId === orgId && b.id === input.brandId)) return null;
    if (
      input.productId &&
      !this.products.some((p) => p.orgId === orgId && p.id === input.productId && p.brandId === input.brandId)
    ) {
      return null;
    }
    const rec: VisualReferenceRecord = {
      id: randomUUID(),
      orgId,
      brandId: input.brandId,
      productId: input.productId ?? null,
      kind: input.kind,
      label: input.label,
      mediaKey: `obj/${randomUUID()}.${extForContentType(input.contentType)}`,
      contentType: input.contentType,
      width: null,
      height: null,
      aspectRatio: null,
      status: "pending_upload",
      createdAt: new Date().toISOString(),
    };
    this.visualRefs.push(rec);
    this.logAudit(orgId, "visual_reference.create", "visual_reference", rec.id, "ok", { actorSub, kind: rec.kind });
    return rec;
  }

  async verifyVisualReference(
    orgId: string,
    actorSub: string,
    refId: string,
    meta: { width: number; height: number; aspectRatio: string; status: VisualReferenceStatus; mediaKey?: string },
  ): Promise<VisualReferenceRecord | null> {
    // Only an upload that waits for its check can be decided, and only once.
    const rec = this.visualRefs.find((r) => r.orgId === orgId && r.id === refId && r.status === "pending_upload");
    if (!rec) return null;
    if (meta.mediaKey) rec.mediaKey = meta.mediaKey;
    rec.width = meta.width;
    rec.height = meta.height;
    rec.aspectRatio = meta.aspectRatio;
    rec.status = meta.status;
    if (meta.status === "verified") {
      this.enqueueOutbox(orgId, "visual_reference", rec.id, "upsert", visualRefSearchPayload(rec));
    }
    this.logAudit(orgId, "visual_reference.verify", "visual_reference", rec.id, meta.status === "verified" ? "ok" : "rejected", {
      actorSub,
      width: meta.width,
      height: meta.height,
    });
    return rec;
  }

  async deleteVisualReference(
    orgId: string,
    actorSub: string,
    refId: string,
  ): Promise<{ deleted: boolean; mediaKey: string | null }> {
    const idx = this.visualRefs.findIndex((r) => r.orgId === orgId && r.id === refId);
    if (idx < 0) return { deleted: false, mediaKey: null };
    const [removed] = this.visualRefs.splice(idx, 1);
    this.enqueueOutbox(orgId, "visual_reference", refId, "delete", {});
    this.logAudit(orgId, "visual_reference.delete", "visual_reference", refId, "ok", { actorSub });
    return { deleted: true, mediaKey: removed?.mediaKey ?? null };
  }

  async getProductLockReference(orgId: string, productId: string): Promise<VisualReferenceRecord | null> {
    return (
      this.visualRefs.find(
        (r) => r.orgId === orgId && r.productId === productId && r.kind === "product_lock" && r.status === "verified",
      ) ?? null
    );
  }

  async listPendingSearchOutbox(orgId: string, limit = 50): Promise<SearchOutboxRecord[]> {
    return this.outbox
      .filter((o) => o.orgId === orgId && (o.status === "pending" || o.status === "failed"))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit);
  }

  async markSearchOutboxStatus(
    orgId: string,
    outboxId: string,
    status: "indexed" | "failed" | "dead_letter",
    lastError: string | null = null,
  ): Promise<void> {
    const rec = this.outbox.find((o) => o.orgId === orgId && o.id === outboxId);
    if (!rec) return;
    rec.status = status;
    rec.attempts += 1;
    rec.lastError = lastError;
    rec.processedAt = status === "failed" ? null : new Date().toISOString();
  }

  async reconcileSearchOutbox(orgId: string, actorSub: string): Promise<{ enqueued: number }> {
    let enqueued = 0;
    for (const b of this.brands.filter((x) => x.orgId === orgId)) {
      this.enqueueOutbox(orgId, "brand", b.id, "upsert", brandSearchPayload(b));
      enqueued += 1;
    }
    for (const p of this.products.filter((x) => x.orgId === orgId)) {
      this.enqueueOutbox(orgId, "product", p.id, "upsert", productSearchPayload(p));
      enqueued += 1;
    }
    for (const f of this.facts.filter((x) => x.orgId === orgId)) {
      this.enqueueOutbox(orgId, "fact", f.id, "upsert", factSearchPayload(f));
      enqueued += 1;
    }
    for (const r of this.visualRefs.filter((x) => x.orgId === orgId && x.status === "verified")) {
      this.enqueueOutbox(orgId, "visual_reference", r.id, "upsert", visualRefSearchPayload(r));
      enqueued += 1;
    }
    this.logAudit(orgId, "search.reconcile", "search_outbox", orgId, "ok", { actorSub, enqueued });
    return { enqueued };
  }

  async searchWorkspace(orgId: string, input: SearchQueryInput, selection?: string[]): Promise<SearchHit[]> {
    const docs: SearchHit[] = [
      ...this.brands.filter((b) => b.orgId === orgId).map(brandHit),
      ...this.products.filter((p) => p.orgId === orgId).map(productHit),
      ...this.facts.filter((f) => f.orgId === orgId).map(factHit),
      ...this.visualRefs.filter((r) => r.orgId === orgId && r.status === "verified").map(visualRefHit),
    ];
    return filterHits(selection ? docs.filter((hit) => hit.brandId !== null && selection.includes(hit.brandId)) : docs, input);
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
      // A closed workspace has no members for any request: this one check shuts the web routes and the AI apps.
      if (!(await this.orgIsOpen(tx, orgId))) return null;
      return (await this.activeMemberships(tx, orgId, userSub))[0] ?? null;
    });
  }

  /** One entry in Activity of each workspace the person is in. The person has no workspace of their own. */
  private async auditInEachOrg(tx: Parameters<Parameters<PapaDb["transaction"]>[0]>[0], userSub: string, action: string) {
    const orgs = await tx
      .select({ orgId: orgMemberships.orgId })
      .from(orgMemberships)
      .where(and(eq(orgMemberships.userSub, userSub), eq(orgMemberships.status, "active")));
    for (const { orgId } of orgs) {
      await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
      await insertAudit(tx, { orgId, action, targetType: "member", targetId: userSub, outcome: "ok", metadata: { actorSub: userSub } });
    }
  }

  async replaceMfaRecoveryCodes(userSub: string, codeHashes: string[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lockAccount(tx, userSub);
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userSub, userSub));
      if (codeHashes.length > 0) await tx.insert(mfaRecoveryCodes).values(codeHashes.map((codeHash) => ({ userSub, codeHash })));
      await this.auditInEachOrg(tx, userSub, "mfa.recovery_codes_made");
    });
  }

  async countMfaRecoveryCodes(userSub: string): Promise<number> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      const rows = await tx
        .select({ codeHash: mfaRecoveryCodes.codeHash })
        .from(mfaRecoveryCodes)
        .where(and(eq(mfaRecoveryCodes.userSub, userSub), isNull(mfaRecoveryCodes.usedAt)));
      return rows.length;
    });
  }

  async useMfaRecoveryCode(userSub: string, codeHash: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      // The check and the write are one statement, so a code works once even when two requests race.
      const spent = await tx
        .update(mfaRecoveryCodes)
        .set({ usedAt: new Date() })
        .where(and(eq(mfaRecoveryCodes.userSub, userSub), eq(mfaRecoveryCodes.codeHash, codeHash), isNull(mfaRecoveryCodes.usedAt)))
        .returning({ codeHash: mfaRecoveryCodes.codeHash });
      return spent.length > 0;
    });
  }

  async finishMfaRecovery(userSub: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      // Only the list the spent code came from. A new list made in the same moment has no spent code, so the
      // inner query finds nothing and the new list stays.
      await tx.execute(sql`
        DELETE FROM mfa_recovery_codes
        WHERE user_sub = ${userSub}
          AND created_at <= (SELECT max(created_at) FROM mfa_recovery_codes WHERE user_sub = ${userSub} AND used_at IS NOT NULL)
      `);
      // A link from the set-up of the lost app must not switch the next app off.
      await tx.delete(mfaUndoLinks).where(eq(mfaUndoLinks.userSub, userSub));
      await this.auditInEachOrg(tx, userSub, "mfa.recovery_code_used");
    });
  }

  async addTrustedDevice(userSub: string, tokenHash: string, ttlMs: number, max: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lockAccount(tx, userSub);
      await tx.insert(trustedDevices).values({ userSub, tokenHash, expiresAt: new Date(Date.now() + ttlMs) });
      // Ended devices go, and so do the oldest past the limit.
      await tx.execute(sql`
        DELETE FROM trusted_devices
        WHERE user_sub = ${userSub}
          AND (expires_at <= now() OR token_hash NOT IN (
            SELECT token_hash FROM trusted_devices WHERE user_sub = ${userSub} ORDER BY created_at DESC LIMIT ${max}
          ))
      `);
      await this.auditInEachOrg(tx, userSub, "security.device_remembered");
    });
  }

  async hasTrustedDevice(userSub: string, tokenHash: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      const rows = await tx
        .select({ tokenHash: trustedDevices.tokenHash })
        .from(trustedDevices)
        .where(and(eq(trustedDevices.userSub, userSub), eq(trustedDevices.tokenHash, tokenHash), gt(trustedDevices.expiresAt, new Date())))
        .limit(1);
      return rows.length > 0;
    });
  }

  async clearTrustedDevices(userSub: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      const gone = await tx.delete(trustedDevices).where(eq(trustedDevices.userSub, userSub)).returning({ tokenHash: trustedDevices.tokenHash });
      if (gone.length > 0) await this.auditInEachOrg(tx, userSub, "security.devices_forgotten");
    });
  }

  /** Runs one person's inbox-code steps one after the other, so two at the same moment cannot both win. */
  private async withInboxCode<T>(
    userSub: string,
    run: (tx: Parameters<Parameters<PapaDb["transaction"]>[0]>[0], row: typeof mfaInboxCodes.$inferSelect | undefined) => Promise<T>,
  ): Promise<T> {
    return this.db.transaction(async (tx) => {
      await this.lockAccount(tx, userSub);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mfa-inbox:${userSub}`}, 0))`);
      const [row] = await tx.select().from(mfaInboxCodes).where(eq(mfaInboxCodes.userSub, userSub)).limit(1);
      return run(tx, row);
    });
  }

  async issueMfaInboxCode(userSub: string, codeHash: string): Promise<boolean> {
    return this.withInboxCode(userSub, async (tx, old) => {
      const now = Date.now();
      const inWindow = old !== undefined && old.windowStart.getTime() > now - MFA_RECOVERY_WINDOW_MS;
      if (inWindow && old.sends >= MFA_INBOX_CODE_SENDS) return false;
      const next = {
        codeHash,
        expiresAt: new Date(now + MFA_INBOX_CODE_TTL_MS),
        tries: 0,
        used: false,
        sends: inWindow ? old.sends + 1 : 1,
        windowStart: inWindow ? old.windowStart : new Date(now),
      };
      if (old) await tx.update(mfaInboxCodes).set(next).where(eq(mfaInboxCodes.userSub, userSub));
      else await tx.insert(mfaInboxCodes).values({ userSub, ...next });
      return true;
    });
  }

  async useMfaInboxCode(userSub: string, codeHash: string): Promise<boolean> {
    return this.withInboxCode(userSub, async (tx, row) => {
      if (!row || row.used || row.expiresAt.getTime() <= Date.now() || row.tries >= MFA_INBOX_CODE_TRIES) return false;
      const right = row.codeHash === codeHash;
      // The right code ends here, so it works once. A wrong one costs a try.
      await tx
        .update(mfaInboxCodes)
        .set(right ? { used: true } : { tries: row.tries + 1 })
        .where(eq(mfaInboxCodes.userSub, userSub));
      return right;
    });
  }

  async restoreMfaInboxCode(userSub: string, codeHash: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      await tx
        .update(mfaInboxCodes)
        .set({ used: false })
        .where(and(eq(mfaInboxCodes.userSub, userSub), eq(mfaInboxCodes.codeHash, codeHash)));
    });
  }

  async addMfaUndoLink(userSub: string, tokenHash: string, ttlMs: number): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.lockAccount(tx, userSub);
      await tx.delete(mfaUndoLinks).where(and(eq(mfaUndoLinks.userSub, userSub), lt(mfaUndoLinks.expiresAt, new Date())));
      await tx.insert(mfaUndoLinks).values({ userSub, tokenHash, expiresAt: new Date(Date.now() + ttlMs) });
    });
  }

  async claimMfaUndoLink(userSub: string, tokenHash: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      const now = new Date();
      // One statement: of two requests at one moment, only one finds the link unclaimed.
      const rows = await tx
        .update(mfaUndoLinks)
        .set({ claimedAt: now })
        .where(
          and(
            eq(mfaUndoLinks.userSub, userSub),
            eq(mfaUndoLinks.tokenHash, tokenHash),
            gte(mfaUndoLinks.expiresAt, now),
            or(isNull(mfaUndoLinks.claimedAt), lt(mfaUndoLinks.claimedAt, new Date(now.getTime() - MFA_UNDO_CLAIM_MS))),
          ),
        )
        .returning({ tokenHash: mfaUndoLinks.tokenHash });
      return rows.length > 0;
    });
  }

  async releaseMfaUndoLink(userSub: string, tokenHash: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      await tx.update(mfaUndoLinks).set({ claimedAt: null }).where(and(eq(mfaUndoLinks.userSub, userSub), eq(mfaUndoLinks.tokenHash, tokenHash)));
    });
  }

  async finishMfaUndo(userSub: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userSub, userSub));
      await tx.delete(mfaInboxCodes).where(eq(mfaInboxCodes.userSub, userSub));
      await tx.delete(mfaUndoLinks).where(eq(mfaUndoLinks.userSub, userSub));
      await this.auditInEachOrg(tx, userSub, "mfa.app_off_by_link");
    });
  }

  async restoreMfaRecoveryCode(userSub: string, codeHash: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      await tx
        .update(mfaRecoveryCodes)
        .set({ usedAt: null })
        .where(and(eq(mfaRecoveryCodes.userSub, userSub), eq(mfaRecoveryCodes.codeHash, codeHash)));
    });
  }

  async allowMfaRecoveryAttempt(emailHash: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.recovery_email_hash', ${emailHash}, true)`);
      // Tries for one address run one after the other, so two at the same moment cannot both be the last one.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mfa-recovery:${emailHash}`}, 0))`);
      const since = new Date(Date.now() - MFA_RECOVERY_WINDOW_MS);
      // Old tries of every address go here (the row rule lets any request delete a try older than the window),
      // so an address that is tried once does not leave a row for ever.
      await tx.delete(mfaRecoveryAttempts).where(lt(mfaRecoveryAttempts.attemptedAt, since));
      const recent = await tx
        .select({ at: mfaRecoveryAttempts.attemptedAt })
        .from(mfaRecoveryAttempts)
        .where(and(eq(mfaRecoveryAttempts.emailHash, emailHash), gte(mfaRecoveryAttempts.attemptedAt, since)))
        .limit(MFA_RECOVERY_TRIES);
      if (recent.length >= MFA_RECOVERY_TRIES) return false;
      await tx.insert(mfaRecoveryAttempts).values({ emailHash });
      return true;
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
        .where(and(eq(orgMemberships.userSub, userSub), eq(orgMemberships.status, "active"), eq(organisations.status, "active")));
      return rows.map((r) => ({
        ...r,
        role: r.role as OrgRole,
        createdAt: r.createdAt.toISOString(),
      }));
    });
  }

  /** Serialise creation of memberships and personal sign-in data with self-deletion.
   * An already issued token may still pass local JWT checks after global sign-out. */
  private async lockAccount(tx: Tx, userSub: string) {
    await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`account:${userSub}`}, 0))`);
    const [removed] = await tx.select().from(accountDeletions).where(eq(accountDeletions.userSub, userSub));
    if (removed) throw new AccountDeletedError();
  }

  async beginAccountDeletion(userSub: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await this.lockAccount(tx, userSub);
      // Discover only this person's workspaces. Lock them in a fixed order, including
      // closed ones: a restore must not race the last Owner's departure.
      const mine = await tx.select({ orgId: orgMemberships.orgId }).from(orgMemberships)
        .where(and(eq(orgMemberships.userSub, userSub), eq(orgMemberships.status, "active")))
        .orderBy(orgMemberships.orgId);
      const removals: (typeof orgMemberships.$inferSelect)[] = [];
      for (const { orgId } of mine) {
        await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
        const [org] = await tx.select({ status: organisations.status }).from(organisations)
          .where(eq(organisations.id, orgId)).for("update");
        if (!org) continue;
        const members = await tx.select().from(orgMemberships)
          .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.status, "active"),
            or(eq(orgMemberships.role, "owner"), eq(orgMemberships.userSub, userSub))))
          .orderBy(orgMemberships.userSub).for("update");
        const me = members.find((m) => m.userSub === userSub);
        if (!me) continue;
        if (org.status === "active" && me.role === "owner" && members.length === 1) return false;
        removals.push(me);
      }
      for (const member of removals) {
        const { orgId, role } = member;
        await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
        await this.clearBrandAccess(tx, orgId, userSub);
        await tx.update(orgMemberships).set({ status: "removed", allBrands: true, removedAt: new Date() })
          .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.userSub, userSub)));
        await this.revokeMemberInvites(tx, member);
        await insertAudit(tx, { orgId, action: "member.remove", targetType: "member", targetId: userSub,
          outcome: "ok", metadata: { actorSub: userSub, role, accountDeleted: true } });
      }
      await this.clearSignInData(tx, userSub);
      await tx.insert(accountDeletions).values({ userSub });
      return true;
    });
  }

  async pendingAccountDeletions() {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.account_purge', 'on', true)`);
      await tx.delete(accountDeletions).where(sql`${accountDeletions.completedAt} < now() - interval '1 day'`);
      const pending = await tx.select({ sub: accountDeletions.userSub }).from(accountDeletions)
        .where(isNull(accountDeletions.completedAt)).orderBy(accountDeletions.requestedAt).limit(50);
      return pending.map((row) => row.sub);
    });
  }

  async finishAccountDeletion(userSub: string) {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      await tx.update(accountDeletions).set({ completedAt: new Date() })
        .where(and(eq(accountDeletions.userSub, userSub), isNull(accountDeletions.completedAt)));
    });
  }

  async syncAccountEmail(userSub: string, readVerified: () => Promise<string | null>) {
    const active = (tx: Tx) => tx.select({ orgId: orgMemberships.orgId, email: orgMemberships.email }).from(orgMemberships)
      .where(and(eq(orgMemberships.userSub, userSub), eq(orgMemberships.status, "active")))
      .orderBy(orgMemberships.orgId);
    const before = await this.db.transaction(async (tx) => {
      await this.lockAccount(tx, userSub);
      return new Map((await active(tx)).map((m) => [m.orgId, m.email]));
    });
    const email = await readVerified();
    return this.db.transaction(async (tx) => {
      await this.lockAccount(tx, userSub);
      if (!email) return null;
      for (const { orgId } of emailChanges(before, await active(tx), email)) {
        await tx.execute(sql`SELECT set_config('app.org_id', ${orgId}, true)`);
        await tx.update(orgMemberships).set({ email })
          .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.userSub, userSub), eq(orgMemberships.status, "active")));
      }
      return email;
    });
  }

  async createOrg(ownerSub: string, ownerEmail: string, input: CreateOrgInput): Promise<OrgRecord> {
    const orgId = randomUUID();
    return withTenantTx(this.db, orgId, async (tx) => {
      await this.lockAccount(tx, ownerSub);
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
      await insertAudit(tx, {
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

  private selectedBatches(tx: Tx, orgId: string, selection: string[]) {
    return tx.select({ id: creativeBatches.id }).from(creativeBatches)
      .where(and(eq(creativeBatches.orgId, orgId), isNull(creativeBatches.binId), inArray(creativeBatches.brandId, selection)));
  }

  async listBrands(orgId: string, selection?: string[]): Promise<BrandRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx.select().from(brands)
        .where(and(eq(brands.orgId, orgId), selection ? inArray(brands.id, selection) : undefined))
        .orderBy(desc(brands.createdAt));
      return rows.map(brandOut);
    });
  }

  /**
   * The brands that are not deleted and the plan's number of them. It holds the workspace's row until the
   * transaction ends: the lock a purchase and Stripe's messages take, so of two brands added at one
   * moment the second counts the first, and a plan cannot change between the count and the write.
   */
  private async brandRoom(tx: Tx, orgId: string): Promise<{ used: number; limit: number | null }> {
    const { billing, house } = await this.lockedPlan(tx, orgId);
    return { used: await this.brandCount(tx, orgId), limit: brandLimitOf(billing, house) };
  }

  /** The plan of the workspace, read with the workspace's row held until the transaction ends. The free plan from Papa. first, then Stripe's. */
  private async lockedPlan(tx: Tx, orgId: string): Promise<{ billing: OrgBillingRecord | null; house: HousePlan | null }> {
    await tx.select({ id: organisations.id }).from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
    const [houseRow] = await tx.select().from(orgHousePlan).where(eq(orgHousePlan.orgId, orgId)).limit(1);
    const house = houseRow && !houseRow.endedAt ? { plan: houseRow.plan as HousePlan["plan"], brandLimit: houseRow.brandLimit } : null;
    const [billingRow] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
    return { billing: billingRow ? billingRecord(billingRow) : null, house };
  }

  /** The briefs with an image being made at this moment: queued, and not stuck (see `renderIsRunning`). */
  private async briefsInMaking(tx: Tx, orgId: string, selection?: string[]): Promise<string[]> {
    const rows = await tx
      .selectDistinct({ batchId: creatives.batchId })
      .from(creatives)
      .where(
        and(
          eq(creatives.orgId, orgId),
          isNull(creatives.binId),
          selection ? inArray(creatives.batchId, this.selectedBatches(tx, orgId, selection)) : undefined,
          eq(creatives.productionState, "queued"),
          gt(creatives.updatedAt, new Date(Date.now() - RENDER_STUCK_AFTER_MS)),
        ),
      );
    return rows.map((r) => r.batchId);
  }

  async countBriefsInMaking(orgId: string, selection?: string[]): Promise<number> {
    return withTenantTx(this.db, orgId, async (tx) => (await this.briefsInMaking(tx, orgId, selection)).length);
  }

  /**
   * Refuses an image of one more brief than the fair-use guard lets through, whatever the plan. The workspace's row is held, so of two
   * images asked for at one moment in two briefs the second counts the first. A brief that is being made
   * takes no new room. The caller has run `lockedPlan`, which holds that row before the ad's own row is locked,
   * so two requests take the locks in one order. Call it after the ad's own refusals: those are told first.
   */
  private async holdBriefRoom(tx: Tx, orgId: string, batchId: string): Promise<void> {
    const limit = BRIEFS_AT_A_TIME;
    const making = await this.briefsInMaking(tx, orgId);
    if (!making.includes(batchId) && making.length >= limit) throw new BriefLimitError(limit);
  }

  private async brandCount(tx: Tx, orgId: string, selection?: string[]): Promise<number> {
    const [count] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(brands)
      .where(and(eq(brands.orgId, orgId), isNull(brands.binId), isNull(brands.pausedAt), selection ? inArray(brands.id, selection) : undefined));
    return Number(count?.n ?? 0);
  }

  async countBrands(orgId: string, selection?: string[]): Promise<number> {
    return withTenantTx(this.db, orgId, (tx) => this.brandCount(tx, orgId, selection));
  }

  async countPausedBrands(orgId: string, selection?: string[]): Promise<number> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [count] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(brands)
        .where(and(eq(brands.orgId, orgId), isNull(brands.binId), isNotNull(brands.pausedAt), selection ? inArray(brands.id, selection) : undefined));
      return Number(count?.n ?? 0);
    });
  }

  async allowsBrandRefs(orgId: string, selection: string[], ref: BrandRef): Promise<boolean> {
    if (!selection.length || (ref.brandId && !selection.includes(ref.brandId))) return false;
    return withTenantTx(this.db, orgId, async (tx) => {
      const batches = this.selectedBatches(tx, orgId, selection);
      const ads = tx.select({ id: creatives.id }).from(creatives)
        .where(and(eq(creatives.orgId, orgId), inArray(creatives.batchId, batches)));
      const checks = [];
      if (ref.productId) checks.push(exists(tx.select().from(brandProducts).where(and(
        eq(brandProducts.orgId, orgId), eq(brandProducts.id, ref.productId), inArray(brandProducts.brandId, selection)))));
      if (ref.campaignId) checks.push(exists(tx.select().from(campaigns).where(and(
        eq(campaigns.orgId, orgId), eq(campaigns.id, ref.campaignId), inArray(campaigns.brandId, selection)))));
      if (ref.refId) checks.push(exists(tx.select().from(visualReferences).where(and(
        eq(visualReferences.orgId, orgId), eq(visualReferences.id, ref.refId), inArray(visualReferences.brandId, selection)))));
      if (ref.batchId) checks.push(sql`${ref.batchId}::uuid in (${batches})`);
      if (ref.creativeId) checks.push(sql`${ref.creativeId}::uuid in (${ads})`);
      if (ref.shareId) checks.push(exists(tx.select().from(shareLinks).where(and(
        eq(shareLinks.orgId, orgId), eq(shareLinks.id, ref.shareId), inArray(shareLinks.batchId, batches)))));
      const changes = referencedChanges(ref);
      if (changes.size) {
        const found = tx.select({ n: sql`count(*)` }).from(changeRequests).where(and(
          eq(changeRequests.orgId, orgId), inArray(changeRequests.id, [...changes]), inArray(changeRequests.creativeId, ads)));
        checks.push(sql`(${found}) = ${changes.size}`);
      }
      if (ref.verifiedFactIds?.length) {
        const found = tx.select({ n: sql`count(*)` }).from(brandFacts).where(and(
          eq(brandFacts.orgId, orgId), inArray(brandFacts.id, ref.verifiedFactIds), inArray(brandFacts.brandId, selection)));
        checks.push(sql`(${found}) = ${ref.verifiedFactIds.length}`);
      }
      const [visible] = await tx.select({ id: organisations.id }).from(organisations)
        .where(and(eq(organisations.id, orgId), eq(organisations.status, "active"), ...checks));
      return Boolean(visible);
    });
  }

  async brandHold(orgId: string, ref: BrandRef): Promise<BrandHold | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Every brand the change names, by each thing it names: one open brand beside a paused one opens nothing.
      const one = async (query: Promise<Array<{ id: string | null }>>) => (await query)[0]?.id ?? undefined;
      const ofBatch = (batchId: string | undefined) =>
        batchId ? one(tx.select({ id: creativeBatches.brandId }).from(creativeBatches).where(and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.id, batchId))).limit(1)) : undefined;
      const ofAd = async (creativeId: string | undefined) =>
        creativeId ? ofBatch(await one(tx.select({ id: creatives.batchId }).from(creatives).where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId))).limit(1))) : undefined;
      const ids = new Set<string>();
      const add = (id: string | undefined) => void (id && ids.add(id));
      add(ref.brandId);
      if (ref.productId) add(await one(tx.select({ id: brandProducts.brandId }).from(brandProducts).where(and(eq(brandProducts.orgId, orgId), eq(brandProducts.id, ref.productId))).limit(1)));
      if (ref.campaignId) add(await one(tx.select({ id: campaigns.brandId }).from(campaigns).where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, ref.campaignId))).limit(1)));
      if (ref.refId) add(await one(tx.select({ id: visualReferences.brandId }).from(visualReferences).where(and(eq(visualReferences.orgId, orgId), eq(visualReferences.id, ref.refId))).limit(1)));
      add(await ofBatch(ref.batchId));
      add(await ofAd(ref.creativeId));
      if (ref.shareId) {
        const batchId = await one(tx.select({ id: shareLinks.batchId }).from(shareLinks)
          .where(and(eq(shareLinks.orgId, orgId), eq(shareLinks.id, ref.shareId))));
        add(await ofBatch(batchId));
      }
      const changes = referencedChanges(ref);
      if (changes.size) {
        const rows = await tx.select({ brandId: creativeBatches.brandId }).from(changeRequests)
          .innerJoin(creatives, and(eq(creatives.orgId, orgId), eq(creatives.id, changeRequests.creativeId)))
          .innerJoin(creativeBatches, and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.id, creatives.batchId)))
          .where(and(eq(changeRequests.orgId, orgId), inArray(changeRequests.id, [...changes])));
        for (const row of rows) add(row.brandId);
      }
      if (ref.verifiedFactIds?.length) {
        const rows = await tx.select({ brandId: brandFacts.brandId }).from(brandFacts)
          .where(and(eq(brandFacts.orgId, orgId), inArray(brandFacts.id, ref.verifiedFactIds)));
        for (const row of rows) add(row.brandId);
      }
      if (!ids.size) return null;
      // A brand that is deleted or not this workspace's: the route gives its own answer.
      const named = await tx.select({ pausedAt: brands.pausedAt }).from(brands).where(and(eq(brands.orgId, orgId), isNull(brands.binId), inArray(brands.id, [...ids])));
      if (!named.length) return null;
      // A plain read, with no lock: this only refuses, and the next request reads again. A change that is
      // let through a moment before a pause lands as if it came just before it.
      const [houseRow] = await tx.select().from(orgHousePlan).where(eq(orgHousePlan.orgId, orgId)).limit(1);
      const house = houseRow && !houseRow.endedAt ? { plan: houseRow.plan as HousePlan["plan"], brandLimit: houseRow.brandLimit } : null;
      const [billingRow] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
      const limit = brandLimitOf(billingRow ? billingRecord(billingRow) : null, house);
      if (limit !== null && (await this.brandCount(tx, orgId)) > limit) return "over";
      return named.some((b) => b.pausedAt) ? "paused" : null;
    });
  }

  async setOpenBrands(orgId: string, actorSub: string, brandIds: string[]): Promise<OpenBrandsResult> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The workspace's row is held, so the plan cannot change and no brand is added while the pick is written.
      const { limit } = await this.brandRoom(tx, orgId);
      if (limit === null) return { ok: false, reason: "no_limit" };
      const open = new Set(brandIds);
      const all = await tx.select({ id: brands.id, pausedAt: brands.pausedAt }).from(brands).where(and(eq(brands.orgId, orgId), isNull(brands.binId)));
      if ([...open].some((id) => !all.some((b) => b.id === id))) return { ok: false, reason: "unknown_brand" };
      if (open.size > limit) return { ok: false, reason: "too_many", limit };
      for (const b of all) {
        const resume = open.has(b.id) && b.pausedAt !== null;
        const pause = !open.has(b.id) && b.pausedAt === null;
        if (!resume && !pause) continue;
        await tx.update(brands).set({ pausedAt: pause ? new Date() : null }).where(and(eq(brands.orgId, orgId), eq(brands.id, b.id)));
        await insertAudit(tx, {
          orgId,
          action: pause ? "brand.pause" : "brand.resume",
          targetType: "brand",
          targetId: b.id,
          outcome: "ok",
          metadata: { actorSub },
        });
      }
      return { ok: true, used: open.size, limit, paused: all.length - open.size };
    });
  }

  async createBrand(orgId: string, actorSub: string, input: CreateBrandInput): Promise<BrandRecord> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const room = await this.brandRoom(tx, orgId);
      if (room.limit !== null && room.used >= room.limit) throw new BrandLimitError(room.limit);
      const [row] = await tx
        .insert(brands)
        .values({
          orgId, name: input.name, slug: input.slug, fontFamily: input.fontFamily ?? null,
          accentColour: input.accentColour ?? null, noLogo: input.noLogo, excludedPhrases: input.excludedPhrases,
        })
        .returning();
      await tx.insert(searchOutbox).values({
        orgId,
        entityType: "brand",
        entityId: row!.id,
        operation: "upsert",
        payload: brandSearchPayload(row!),
      });
      await insertAudit(tx, {
        orgId,
        action: "brand.create",
        targetType: "brand",
        targetId: row!.id,
        outcome: "ok",
        metadata: { actorSub, slug: row!.slug, ...brandRuleAudit(input) },
      });
      return brandOut(row!);
    });
  }

  async updateBrand(orgId: string, actorSub: string, brandId: string, input: UpdateBrandInput): Promise<BrandRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const patch: UpdateBrandInput = {};
      if (input.fontFamily !== undefined) patch.fontFamily = input.fontFamily;
      if (input.accentColour !== undefined) patch.accentColour = input.accentColour;
      if (input.noLogo !== undefined) patch.noLogo = input.noLogo;
      if (input.excludedPhrases !== undefined) patch.excludedPhrases = input.excludedPhrases;
      const [row] = await tx
        .update(brands)
        .set(patch)
        .where(and(eq(brands.orgId, orgId), eq(brands.id, brandId)))
        .returning();
      if (!row) return null;
      await insertAudit(tx, {
        orgId,
        action: "brand.update",
        targetType: "brand",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub, fontFamily: row.fontFamily, accentColour: row.accentColour, ...brandRuleAudit(patch) },
      });
      return brandOut(row);
    });
  }

  async listProducts(orgId: string, brandId?: string, selection?: string[]): Promise<ProductRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const cond = brandId
        ? and(eq(brandProducts.orgId, orgId), eq(brandProducts.brandId, brandId))
        : eq(brandProducts.orgId, orgId);
      const rows = await tx.select().from(brandProducts).where(and(cond, selection ? inArray(brandProducts.brandId, selection) : undefined)).orderBy(desc(brandProducts.createdAt));
      return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    });
  }

  async createProduct(orgId: string, actorSub: string, input: CreateProductInput): Promise<ProductRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const brandRows = await tx
        .select({ id: brands.id })
        .from(brands)
        .where(and(eq(brands.orgId, orgId), eq(brands.id, input.brandId)))
        .limit(1)
        .for("share");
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
          labelText: input.labelText || null,
        })
        .returning();
      await tx.insert(searchOutbox).values({
        orgId,
        entityType: "product",
        entityId: row!.id,
        operation: "upsert",
        payload: productSearchPayload(row!),
      });
      await insertAudit(tx, {
        orgId,
        action: "product.create",
        targetType: "product",
        targetId: row!.id,
        outcome: "ok",
        metadata: { actorSub, brandId: input.brandId, labelLines: labelLineCount(row!.labelText) },
      });
      return { ...row!, createdAt: row!.createdAt.toISOString() };
    });
  }

  async updateProduct(orgId: string, actorSub: string, productId: string, input: UpdateProductInput): Promise<ProductRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const labelText = input.labelText || null;
      const [row] = await tx
        .update(brandProducts)
        .set({ labelText })
        .where(and(eq(brandProducts.orgId, orgId), eq(brandProducts.id, productId)))
        .returning();
      if (!row) return null;
      await insertAudit(tx, {
        orgId,
        action: "product.update",
        targetType: "product",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub, labelLines: labelLineCount(labelText) },
      });
      return { ...row, createdAt: row.createdAt.toISOString() };
    });
  }

  async listFacts(orgId: string, brandId: string, selection?: string[]): Promise<BrandFactRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(brandFacts)
        .where(and(eq(brandFacts.orgId, orgId), eq(brandFacts.brandId, brandId), selection ? inArray(brandFacts.brandId, selection) : undefined))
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
        .limit(1)
        .for("share");
      if (!brandRows[0]) return null;
      if (input.productId) {
        const prodRows = await tx
          .select({ id: brandProducts.id })
          .from(brandProducts)
          .where(and(eq(brandProducts.orgId, orgId), eq(brandProducts.brandId, input.brandId), eq(brandProducts.id, input.productId)))
          .limit(1)
        .for("share");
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
      await tx.insert(searchOutbox).values({
        orgId,
        entityType: "fact",
        entityId: row!.id,
        operation: "upsert",
        payload: factSearchPayload(row!),
      });
      await insertAudit(tx, {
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
      await insertAudit(tx, {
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

  async createKeySetupLink(orgId: string, actorSub: string, provider: ProviderName): Promise<CreatedKeySetupLink | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`key_setup:${orgId}`}, 0))`);
      const now = Date.now();
      const pruneBefore = new Date(now - 24 * 60 * 60 * 1000);
      await tx
        .delete(keySetupLinks)
        .where(and(eq(keySetupLinks.orgId, orgId), lt(keySetupLinks.expiresAt, pruneBefore)));
      const windowStart = new Date(now - 60 * 60 * 1000);
      const recent = await tx
        .select({ id: keySetupLinks.id })
        .from(keySetupLinks)
        .where(and(eq(keySetupLinks.orgId, orgId), gt(keySetupLinks.createdAt, windowStart)));
      if (recent.length >= KEY_SETUP_LINK_HOURLY_LIMIT) return null;
      const token = `papa_ks_${randomBytes(24).toString("base64url")}`;
      const tokenHash = hashShareToken(token);
      const expiresAt = new Date(now + KEY_SETUP_LINK_TTL_MS);
      const [row] = await tx
        .insert(keySetupLinks)
        .values({
          orgId,
          provider,
          issuedBySub: actorSub,
          tokenHash,
          expiresAt,
        })
        .returning({ id: keySetupLinks.id });
      await insertAudit(tx, {
        orgId,
        action: "key.setup_link_issued",
        targetType: "provider_credential",
        targetId: provider,
        outcome: "ok",
        metadata: { actorSub, provider },
      });
      return { id: row!.id, orgId, provider, token, expiresAt: expiresAt.toISOString() };
    });
  }

  async resolveKeySetupLink(rawToken: string): Promise<ResolvedKeySetupLink | null> {
    const tokenHash = hashShareToken(rawToken);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.key_setup_token_hash', ${tokenHash}, true)`);
      const [row] = await tx
        .select()
        .from(keySetupLinks)
        .where(eq(keySetupLinks.tokenHash, tokenHash))
        .limit(1);
      if (!row) return null;
      return {
        id: row.id,
        orgId: row.orgId,
        provider: row.provider as ProviderName,
        expiresAt: row.expiresAt.toISOString(),
        usedAt: row.usedAt ? row.usedAt.toISOString() : null,
      };
    });
  }

  async storeByokKeyWithSetupLink(
    orgId: string,
    actorSub: string,
    input: StoreByokKeyInput,
    rawToken: string,
  ): Promise<ByokKeySummary | null> {
    const tokenHash = hashShareToken(rawToken);
    const envelope = await this.vault.encrypt(orgId, input.provider, input.apiKey);
    return withTenantTx(this.db, orgId, async (tx) => {
      const now = new Date();
      const claimed = await tx
        .update(keySetupLinks)
        .set({ usedAt: now })
        .where(
          and(
            eq(keySetupLinks.orgId, orgId),
            eq(keySetupLinks.provider, input.provider),
            eq(keySetupLinks.tokenHash, tokenHash),
            isNull(keySetupLinks.usedAt),
            gt(keySetupLinks.expiresAt, now),
          ),
        )
        .returning({ id: keySetupLinks.id });
      if (claimed.length === 0) return null;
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
      await insertAudit(tx, {
        orgId,
        action: "byok.store",
        targetType: "provider_credential",
        targetId: input.provider,
        outcome: "ok",
        metadata: { actorSub, keyHint: envelope.keyHint, viaSetupLink: true },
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
        await insertAudit(tx, {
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
      await insertAudit(tx, {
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

  async setAgentGrantAccess(orgId: string, actorSub: string, input: CreateAgentGrantInput): Promise<{ grant: AgentGrantRecord; created: boolean }> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Two approvals of one app at the same moment wait for each other, so only one record is made.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent_grant:${orgId}:${input.clientIdUrl}`}::text, 0))`);
      const active = await tx
        .select()
        .from(agentGrants)
        .where(and(eq(agentGrants.orgId, orgId), eq(agentGrants.status, "active"), eq(agentGrants.clientIdUrl, input.clientIdUrl)))
        // The rows are held: a Disconnect at the same moment waits, then finds the record as this step left it.
        .for("update");
      const kept = active.find((g) => g.scopeMode === input.scopeMode);
      for (const g of active) {
        if (g === kept) continue;
        const gone = await tx
          .update(agentGrants)
          .set({ status: "revoked", revokedAt: new Date() })
          .where(and(eq(agentGrants.orgId, orgId), eq(agentGrants.id, g.id), eq(agentGrants.status, "active")))
          .returning({ id: agentGrants.id });
        if (gone.length === 0) continue;
        await insertAudit(tx, { orgId, action: "agent_grant.revoke", targetType: "agent_grant", targetId: g.id, outcome: "ok", metadata: { actorSub } });
      }
      if (kept) return { grant: { ...kept, createdAt: kept.createdAt.toISOString(), revokedAt: null }, created: false };
      const [row] = await tx
        .insert(agentGrants)
        .values({ orgId, clientIdUrl: input.clientIdUrl, scopeMode: input.scopeMode, status: "active" })
        .returning();
      await insertAudit(tx, {
        orgId,
        action: "agent_grant.create",
        targetType: "agent_grant",
        targetId: row!.id,
        outcome: "ok",
        metadata: { actorSub, clientIdUrl: row!.clientIdUrl },
      });
      return { grant: { ...row!, createdAt: row!.createdAt.toISOString(), revokedAt: null }, created: true };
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
        await insertAudit(tx, {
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

  async listBatches(orgId: string, brandId?: string, selection?: string[]): Promise<CreativeBatchRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(creativeBatches)
        .where(and(
          eq(creativeBatches.orgId, orgId),
          brandId ? eq(creativeBatches.brandId, brandId) : undefined,
          selection ? inArray(creativeBatches.brandId, selection) : undefined,
        ))
        .orderBy(desc(creativeBatches.createdAt));
      return rows.map((r) => ({
        ...r,
        treatment: r.treatment as Treatment,
        look: r.look as Look | null,
        productionState: r.productionState as ProductionState,
        createdAt: r.createdAt.toISOString(),
      }));
    });
  }

  async listCampaigns(orgId: string, brandId?: string, selection?: string[]): Promise<CampaignRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(campaigns)
        .where(and(
          eq(campaigns.orgId, orgId),
          brandId ? eq(campaigns.brandId, brandId) : undefined,
          selection ? inArray(campaigns.brandId, selection) : undefined,
        ))
        .orderBy(desc(campaigns.createdAt));
      return rows.map(campaignOf);
    });
  }

  async createCampaign(orgId: string, actorSub: string, input: CreateCampaignInput): Promise<CampaignRecord | null | "campaign_id_taken"> {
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
        .limit(1)
        .for("share");
      if (prod.length === 0) return null;
      const [row] = await tx.insert(campaigns).values({ orgId, ...input }).onConflictDoNothing({ target: campaigns.id }).returning();
      if (!row) {
        // The id is taken: the request came again. An id of another workspace is not seen here, so it is refused.
        const [again] = await tx
          .select()
          .from(campaigns)
          .where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, input.id ?? ""), eq(campaigns.productId, input.productId)))
          .limit(1);
        return again ? campaignOf(again) : "campaign_id_taken";
      }
      await insertAudit(tx, {
        orgId,
        action: "campaign.create",
        targetType: "campaign",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub, targetMarket: input.targetMarket },
      });
      return campaignOf(row);
    });
  }

  async updateCampaign(
    orgId: string,
    actorSub: string,
    campaignId: string,
    input: UpdateCampaignInput,
  ): Promise<CampaignRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const changes = definedOnly(input);
      const [row] = await tx
        .update(campaigns)
        .set({ ...changes, updatedAt: new Date() })
        .where(and(eq(campaigns.orgId, orgId), eq(campaigns.id, campaignId)))
        .returning();
      if (!row) return null;
      await insertAudit(tx, {
        orgId,
        action: "campaign.update",
        targetType: "campaign",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub, changed: Object.keys(changes) },
      });
      return campaignOf(row);
    });
  }

  async createBatch(
    orgId: string,
    actorSub: string,
    input: CreateBatchInput,
  ): Promise<CreatedBatch | null | "campaign_not_found" | "accent_colour_missing" | "copy_excluded"> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const prod = await tx
        .select({ accentColour: brands.accentColour, excludedPhrases: brands.excludedPhrases })
        .from(brandProducts)
        .innerJoin(brands, and(eq(brands.id, brandProducts.brandId), eq(brands.orgId, brandProducts.orgId)))
        .where(
          and(
            eq(brandProducts.orgId, orgId),
            eq(brandProducts.id, input.productId),
            eq(brandProducts.brandId, input.brandId),
          ),
        )
        .limit(1)
        .for("share");
      if (!prod[0]) return null;
      if (briefCopyIsExcluded(prod[0].excludedPhrases, input)) return "copy_excluded";
      const { accentColour } = prod[0];
      if (!accentColour && input.ideas?.some((idea) => idea.accentWord)) return "accent_colour_missing";

      if (input.campaignId) {
        // FOR SHARE: the campaign cannot be archived between this check and the insert.
        const found = await tx
          .select({ id: campaigns.id })
          .from(campaigns)
          .where(
            and(
              eq(campaigns.orgId, orgId),
              eq(campaigns.id, input.campaignId),
              eq(campaigns.brandId, input.brandId),
              eq(campaigns.productId, input.productId),
              eq(campaigns.status, "active"),
            ),
          )
          .limit(1)
          .for("share");
        if (found.length === 0) return "campaign_not_found";
      }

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
          look: input.look ?? null,
          verifiedFactIds: input.verifiedFactIds,
          campaignId: input.campaignId ?? null,
          productionState: "review_ready",
        })
        .returning();
      if (!batchRow) throw new Error("Failed to insert creative batch.");

      const draftRows = await tx
        .insert(creatives)
        .values(
          plannedDrafts(input).map((planned) => ({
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
            ...ideaFields(planned, accentColour),
          })),
        )
        .returning();
      const drafts = draftRows
        .map(
          (row): CreativeRecord => ({
            ...row,
            stage: row.stage as CreativeStage,
            treatment: row.treatment as Treatment,
            width: Number(row.width),
            height: Number(row.height),
            productionState: row.productionState as ProductionState,
            approvalState: row.approvalState as ApprovalState,
            qaStatus: row.qaStatus as QaStatus,
            qaDefects: row.qaDefects as QaDefect[],
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          }),
        )
        .sort((x, y) => (x.draftNumber ?? 0) - (y.draftNumber ?? 0));
      const first = drafts[0];
      if (!first) throw new Error("Failed to insert draft creative.");

      await insertAudit(tx, {
        orgId,
        action: "batch.create",
        targetType: "creative_batch",
        targetId: batchRow.id,
        outcome: "ok",
        metadata: { actorSub, treatment: input.treatment, draftId: first.id, drafts: drafts.length },
      });

      return {
        batch: {
          ...batchRow,
          treatment: batchRow.treatment as Treatment,
          look: batchRow.look as Look | null,
          productionState: batchRow.productionState as ProductionState,
          createdAt: batchRow.createdAt.toISOString(),
        },
        draft: first,
        drafts,
      };
    });
  }

  async listCreatives(orgId: string, batchId?: string, selection?: string[]): Promise<CreativeRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(creatives)
        .where(and(
          eq(creatives.orgId, orgId),
          batchId ? eq(creatives.batchId, batchId) : undefined,
          selection ? inArray(creatives.batchId, this.selectedBatches(tx, orgId, selection)) : undefined,
        ))
        .orderBy(desc(creatives.createdAt), asc(creatives.draftNumber));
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
  ): Promise<CreativeRecord | "stale" | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Serialise with render completion so a review cannot overwrite a new image's checks.
      const [existing] = await tx
        .select()
        .from(creatives)
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .limit(1)
        .for("update");
      if (!existing) return null;
      if (!canReviewImage(existing, input)) return "stale";

      const defects = reviewedDefects(existing.qaDefects as QaDefect[], existing.treatment, input);
      const qaStatus = deriveQaStatus(defects);
      const [updated] = await tx
        .update(creatives)
        .set({ qaDefects: defects, qaStatus, updatedAt: new Date() })
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .returning();
      if (!updated) return null;

      await insertAudit(tx, {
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
  ): Promise<CreativeRecord | ApprovalRefusal | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rejecting = input.approvalState === "rejected";
      // Hold the ad's row first: promoteToFinal holds it too, so a final made at this moment is seen below, and a
      // final cannot be made from a draft that is being rejected.
      const [held] = await tx
        .select({ stage: creatives.stage, mediaKey: creatives.mediaKey, refinementRound: creatives.refinementRound, approvalState: creatives.approvalState })
        .from(creatives)
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .for("update")
        .limit(1);
      if (!held) return null;
      // The same order of checks as the memory store: the seen image, then a final, then a running render.
      if (decisionNeedsSeenImage(input.approvalState) && held.mediaKey && held.mediaKey !== input.reviewedMediaKey) return "stale";
      if (rejecting) {
        if (held.stage === "final") return "is_final";
        const [final] = await tx
          .select({ id: creatives.id })
          .from(creatives)
          .where(
            and(
              eq(creatives.orgId, orgId),
              eq(creatives.stage, "final"),
              eq(creatives.sourceDraftId, creativeId),
              eq(creatives.sourceRound, held.refinementRound),
            ),
          )
          .limit(1);
        if (final) return "has_final";
      }
      const [updated] = await tx
        .update(creatives)
        .set({
          approvalState: input.approvalState,
          approvalNote: input.note ?? null,
          rejectKinds: rejectKindsOf(input),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(creatives.orgId, orgId),
            eq(creatives.id, creativeId),
            // The check and the write are one statement, so a render that lands in between cannot be decided unseen.
            decisionNeedsSeenImage(input.approvalState)
              ? sql`(${creatives.mediaKey} IS NULL OR ${creatives.mediaKey} = ${input.reviewedMediaKey ?? ""})`
              : undefined,
            // A new image is being made and will replace this one: no decision lands meanwhile.
            NO_RENDER_RUNNING,
            // Points that name an image version are saved only while the ad still shows that version.
            pointsOf(input).length > 0 && input.reviewedMediaKey !== undefined
              ? sql`${creatives.mediaKey} = ${input.reviewedMediaKey}`
              : undefined,
          ),
        )
        .returning();
      // The row is held, so a missing update means a running render or points on an older image.
      if (!updated) return "stale";

      const audit = approvalAudit(input, actorSub, held.approvalState === "rejected");
      await insertAudit(tx, {
        orgId,
        action: audit.action,
        targetType: "creative",
        targetId: creativeId,
        outcome: input.approvalState,
        metadata: audit.metadata,
      });
      await insertChangeRequests(tx, updated, pointsOf(input), "workspace", actorSub, input.reviewedMediaKey ?? null);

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

  async listChangeRequests(orgId: string, filter: ChangeRequestFilter = {}, selection?: string[]): Promise<ChangeRequestRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.orgId, orgId),
            filter.creativeId ? eq(changeRequests.creativeId, filter.creativeId) : undefined,
            filter.batchId || selection
              ? inArray(
                  changeRequests.creativeId,
                  tx
                    .select({ id: creatives.id })
                    .from(creatives)
                    .where(and(eq(creatives.orgId, orgId),
                      filter.batchId ? eq(creatives.batchId, filter.batchId) : undefined,
                      selection ? inArray(creatives.batchId, this.selectedBatches(tx, orgId, selection)) : undefined)),
                )
              : undefined,
          ),
        )
        .orderBy(desc(changeRequests.createdAt));
      return rows.map(changeRequestOf);
    });
  }

  async resolveChangeRequest(
    orgId: string,
    actorSub: string,
    changeRequestId: string,
    status: ChangeRequestStatus,
  ): Promise<ChangeRequestRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const open = status === "open";
      const [row] = await tx
        .update(changeRequests)
        .set({ status, resolvedAt: open ? null : new Date(), resolvedBy: open ? null : actorSub })
        .where(and(eq(changeRequests.orgId, orgId), eq(changeRequests.id, changeRequestId)))
        .returning();
      if (!row) return null;
      await insertAudit(tx, {
        orgId,
        action: "change_request.resolve",
        targetType: "change_request",
        targetId: row.id,
        outcome: status,
        metadata: { actorSub },
      });
      return changeRequestOf(row);
    });
  }

  async promoteToFinal(
    orgId: string,
    actorSub: string,
    creativeId: string,
  ): Promise<PromotionResult> {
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
        .where(
          and(
            eq(creatives.orgId, orgId),
            eq(creatives.stage, "final"),
            eq(creatives.sourceDraftId, source.id),
            eq(creatives.sourceRound, source.refinementRound),
          ),
        )
        .limit(1);
      if (existingFinals.length > 0) return { ok: false, reason: FINAL_EXISTS };

      if (source.treatment === "headline") {
        const [row] = await tx
          .select({ headline: creativeBatches.headline, subline: creativeBatches.subline, excludedPhrases: brands.excludedPhrases })
          .from(creativeBatches)
          .innerJoin(brands, and(eq(brands.id, creativeBatches.brandId), eq(brands.orgId, creativeBatches.orgId)))
          .where(and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.id, source.batchId)))
          .for("share", { of: brands });
        if (!row) return { ok: false, reason: "Creative not found in active organisation." };
        const words = copyOf(source, row);
        if (copyIsExcluded(row.excludedPhrases, words.headline, words.subline)) return EXCLUDED_PROMOTION;
      }

      if (!source.mediaKey) return { ok: false, reason: NO_IMAGE_FOR_FINAL };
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
          sourceDraftId: source.id,
          sourceRound: source.refinementRound,
          sourceMediaKey: source.mediaKey,
        })
        .returning();
      if (!finalRow) throw new Error("Failed to insert final creative.");

      await insertAudit(tx, {
        orgId,
        action: "creative.promote_final",
        targetType: "creative",
        targetId: finalRow.id,
        outcome: "ok",
        metadata: { actorSub, sourceDraftId: source.id, sourceRound: source.refinementRound },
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

  async getCreativeWithBatch(
    orgId: string,
    creativeId: string,
  ): Promise<CreativeWithBatch | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [c] = await tx
        .select()
        .from(creatives)
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .limit(1);
      if (!c) return null;
      const [row] = await tx
        .select({
          batch: creativeBatches,
          brand: { fontFamily: brands.fontFamily, noLogo: brands.noLogo, excludedPhrases: brands.excludedPhrases },
        })
        .from(creativeBatches)
        .innerJoin(brands, and(eq(brands.id, creativeBatches.brandId), eq(brands.orgId, creativeBatches.orgId)))
        .where(and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.id, c.batchId)))
        .limit(1);
      if (!row) return null;
      const { batch: b, brand } = row;
      return {
        brand,
        creative: {
          ...c,
          stage: c.stage as CreativeStage,
          treatment: c.treatment as Treatment,
          width: Number(c.width),
          height: Number(c.height),
          productionState: c.productionState as ProductionState,
          approvalState: c.approvalState as ApprovalState,
          qaStatus: c.qaStatus as QaStatus,
          qaDefects: c.qaDefects as QaDefect[],
          createdAt: c.createdAt.toISOString(),
          updatedAt: c.updatedAt.toISOString(),
        },
        batch: {
          ...b,
          treatment: b.treatment as Treatment,
          look: b.look as Look | null,
          productionState: b.productionState as ProductionState,
          createdAt: b.createdAt.toISOString(),
        },
      };
    });
  }

  async refineCreative(
    orgId: string,
    actorSub: string,
    creativeId: string,
    input: RefineCreativeInput,
  ): Promise<{ job: RenderJobRecord; creative: CreativeRecord } | RefineRefusal> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [seen] = await tx.select({ batchId: creatives.batchId }).from(creatives).where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId))).limit(1);
      if (!seen) return "not_found";
      await this.lockedPlan(tx, orgId);
      // The row lock makes two requests for one ad run one after the other, so the one round is used once.
      const [row] = await tx
        .select()
        .from(creatives)
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .limit(1)
        .for("update");
      if (!row) return "not_found";
      // A deleted final is not counted: the policy on deleted rows hides it here.
      const [finalOfImage] = await tx
        .select({ mediaKey: creatives.mediaKey, productionState: creatives.productionState, updatedAt: creatives.updatedAt })
        .from(creatives)
        .where(
          and(
            eq(creatives.orgId, orgId),
            eq(creatives.stage, "final"),
            eq(creatives.sourceDraftId, creativeId),
            eq(creatives.sourceRound, row.refinementRound),
          ),
        )
        .limit(1);
      const refusal = refineRefusal({ ...row, updatedAt: row.updatedAt.toISOString() }, input, finalOfImage);
      if (refusal) return refusal;
      const ids = [...new Set(input.changeRequestIds)];
      if (ids.length > 0) {
        const answered = await tx
          .update(changeRequests)
          .set({ status: "done", resolvedAt: new Date(), resolvedBy: actorSub })
          .where(
            and(
              eq(changeRequests.orgId, orgId),
              eq(changeRequests.creativeId, creativeId),
              eq(changeRequests.status, "open"),
              inArray(changeRequests.id, ids),
            ),
          )
          .returning({ id: changeRequests.id });
        // A request of another ad, or one that is not open: nothing is saved.
        if (answered.length !== ids.length) throw new RefineRollback();
      }
      // A throw: the answered requests above are undone with it.
      await this.holdBriefRoom(tx, orgId, row.batchId);
      const [jobRow] = await tx
        .insert(jobs)
        .values({
          orgId,
          kind: "render_creative",
          targetId: creativeId,
          idempotencyKey: `render:${creativeId}:${randomUUID()}`,
          status: "queued",
        })
        .returning();
      if (!jobRow) throw new Error("Failed to insert render job.");
      const [updated] = await tx
        .update(creatives)
        .set({ ...refinedFields(row, input), productionState: "queued", failureReason: null, updatedAt: new Date() })
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .returning();
      if (!updated) throw new Error("Failed to update the refined creative.");
      await insertAudit(tx, {
        orgId,
        action: "creative.refine",
        targetType: "creative",
        targetId: creativeId,
        outcome: "ok",
        metadata: refineAudit(actorSub, jobRow.id, input),
      });
      return {
        job: {
          id: jobRow.id,
          orgId: jobRow.orgId,
          kind: jobRow.kind,
          targetId: jobRow.targetId,
          status: jobRow.status,
          createdAt: jobRow.createdAt.toISOString(),
        },
        creative: {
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
        },
      };
    }).catch((err: unknown) => {
      if (err instanceof RefineRollback) return "change_request_not_found" as const;
      throw err;
    });
  }

  async queueRenderJob(orgId: string, actorSub: string, creativeId: string): Promise<RenderJobRecord | RenderRefusal | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [seen] = await tx.select({ batchId: creatives.batchId }).from(creatives).where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId))).limit(1);
      if (!seen) return null;
      await this.lockedPlan(tx, orgId);
      // The row lock makes two requests for one creative run one after the other, so only one job is made.
      const [existing] = await tx
        .select()
        .from(creatives)
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .limit(1)
        .for("update");
      if (!existing) return null;
      if (renderIsRunning(existing.productionState, existing.updatedAt)) return "busy";
      if (existing.stage === "draft") {
        // Making a final locks the draft first, so this sees a final made a moment ago.
        const [finalOfImage] = await tx
          .select({ id: creatives.id })
          .from(creatives)
          .where(
            and(
              eq(creatives.orgId, orgId),
              eq(creatives.stage, "final"),
              eq(creatives.sourceDraftId, existing.id),
              eq(creatives.sourceRound, existing.refinementRound),
            ),
          )
          .limit(1);
        if (finalOfImage) return "final_made";
      } else if (existing.sourceDraftId) {
        const [draft] = await tx
          .select({
            refinementRound: creatives.refinementRound,
            mediaKey: creatives.mediaKey,
            productionState: creatives.productionState,
            updatedAt: creatives.updatedAt,
          })
          .from(creatives)
          .where(and(eq(creatives.orgId, orgId), eq(creatives.id, existing.sourceDraftId)))
          .limit(1);
        if (!finalIsOfCurrentDraft(existing, draft)) return "earlier_final";
      }
      await this.holdBriefRoom(tx, orgId, existing.batchId);
      const [jobRow] = await tx
        .insert(jobs)
        .values({
          orgId,
          kind: "render_creative",
          targetId: creativeId,
          idempotencyKey: `render:${creativeId}:${randomUUID()}`,
          status: "queued",
        })
        .returning();
      if (!jobRow) throw new Error("Failed to insert render job.");
      await tx
        .update(creatives)
        .set({ productionState: "queued", failureReason: null, updatedAt: new Date() })
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)));
      await insertAudit(tx, {
        orgId,
        action: "creative.render_queued",
        targetType: "creative",
        targetId: creativeId,
        outcome: "ok",
        metadata: { actorSub, jobId: jobRow.id },
      });
      return {
        id: jobRow.id,
        orgId: jobRow.orgId,
        kind: jobRow.kind,
        targetId: jobRow.targetId,
        status: jobRow.status,
        createdAt: jobRow.createdAt.toISOString(),
      };
    });
  }

  async claimRenderJob(orgId: string, jobId: string): Promise<boolean> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The Data API sends a Date in raw SQL as text, so the cast is required.
      const staleCutoff = new Date(Date.now() - 120_000).toISOString();
      const rows = await tx
        .update(jobs)
        .set({ status: "running", updatedAt: new Date() })
        .where(
          and(
            eq(jobs.orgId, orgId),
            eq(jobs.id, jobId),
            sql`(${jobs.status} = 'queued' OR (${jobs.status} = 'running' AND ${jobs.updatedAt} < ${staleCutoff}::timestamptz))`,
          ),
        )
        .returning({ id: jobs.id });
      return rows.length > 0;
    });
  }

  // Queue and refine lock the creative first too. A late callback must never publish over a replacement.
  private async lockRender(tx: Tx, orgId: string, jobId: string, creativeId: string) {
    const [creative] = await tx.select({
      productionState: creatives.productionState, approvalState: creatives.approvalState, mediaKey: creatives.mediaKey,
    }).from(creatives).where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId))).for("update");
    const [latest] = await tx.select({ id: jobs.id, status: jobs.status }).from(jobs)
      .where(and(eq(jobs.orgId, orgId), eq(jobs.targetId, creativeId), eq(jobs.kind, "render_creative")))
      .orderBy(desc(jobs.createdAt)).limit(1).for("update");
    if (!latest || latest.id !== jobId || !["queued", "running"].includes(latest.status)) return null;
    return { creative };
  }

  async completeRenderJob(
    orgId: string,
    jobId: string,
    creativeId: string,
    mediaKey: string,
    qaDefects: QaDefect[],
    qaStatus: QaStatus,
    rules?: RenderRules,
  ): Promise<{ previousMediaKey: string | null }> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Keep a rule change from slipping between the last check and publishing the image.
      if (rules) {
        const [brand] = await tx.select({ noLogo: brands.noLogo, excludedPhrases: brands.excludedPhrases }).from(brands)
          .where(and(eq(brands.orgId, orgId), eq(brands.id, rules.brandId)))
          .for("share");
        checkRenderRules(brand, rules);
      }
      const active = await this.lockRender(tx, orgId, jobId, creativeId);
      if (active?.creative?.productionState !== "queued") throw new Error("This render is no longer active.");
      const now = new Date();
      await tx
        .update(jobs)
        .set({ status: "completed", updatedAt: now })
        .where(and(eq(jobs.orgId, orgId), eq(jobs.id, jobId)));
      const [updated] = await tx
        .update(creatives)
        .set({
          mediaKey,
          productionState: "review_ready",
          failureReason: null,
          approvalState: "pending",
          approvalNote: null,
          rejectKinds: [],
          qaDefects,
          qaStatus,
          updatedAt: now,
        })
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)))
        .returning({ previousMediaKey: creatives.previousMediaKey });
      await insertAudit(tx, {
        orgId,
        action: "creative.render_completed",
        targetType: "creative",
        targetId: creativeId,
        outcome: qaStatus,
        metadata: { jobId },
      });
      return { previousMediaKey: updated?.previousMediaKey ?? null };
    });
  }

  async failRenderJob(orgId: string, jobId: string, creativeId: string, reason: string): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      const active = await this.lockRender(tx, orgId, jobId, creativeId);
      if (!active) return;
      const now = new Date();
      await tx
        .update(jobs)
        .set({ status: "failed", result: { reason }, updatedAt: now })
        .where(and(eq(jobs.orgId, orgId), eq(jobs.id, jobId)));
      if (active.creative?.productionState === "queued") {
        await tx
          .update(creatives)
          .set({ ...renderFailureFields(active.creative, reason), updatedAt: now })
          .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId)));
      }
      await insertAudit(tx, {
        orgId,
        action: "creative.render_failed",
        targetType: "creative",
        targetId: creativeId,
        outcome: "failed",
        metadata: { jobId, reason },
      });
    });
  }

  /** One statement so the flag and its grants always come from the same committed selection. */
  private async activeMemberships(tx: Tx, orgId: string, userSub?: string): Promise<MembershipRecord[]> {
    const rows = await tx.select({ member: orgMemberships, brandId: memberBrandAccess.brandId })
      .from(orgMemberships)
      .leftJoin(memberBrandAccess, and(
        eq(memberBrandAccess.orgId, orgMemberships.orgId),
        eq(memberBrandAccess.userSub, orgMemberships.userSub),
        eq(orgMemberships.allBrands, false),
      ))
      .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.status, "active"),
        userSub === undefined ? undefined : eq(orgMemberships.userSub, userSub)))
      .orderBy(orgMemberships.createdAt);
    const members = new Map<string, MembershipRecord>();
    for (const { member, brandId } of rows) {
      const { userSub, email, role, status } = member;
      const allBrands = role !== "client_reviewer" && (role !== "member" || member.allBrands);
      const record = members.get(userSub) ?? { orgId, userSub, email, role: role as OrgRole, status, allBrands, brandIds: [] as string[] };
      if (!allBrands && brandId) record.brandIds!.push(brandId);
      members.set(userSub, record);
    }
    return [...members.values()];
  }

  async listMembers(orgId: string): Promise<MembershipRecord[]> {
    return withTenantTx(this.db, orgId, (tx) => this.activeMemberships(tx, orgId));
  }

  private async clearBrandAccess(tx: Tx, orgId: string, userSub: string) {
    await tx.delete(memberBrandAccess).where(and(eq(memberBrandAccess.orgId, orgId), eq(memberBrandAccess.userSub, userSub)));
  }

  async setMemberBrands(orgId: string, actorSub: string, targetSub: string, selection: BrandSelection): Promise<MembershipRecord | "forbidden" | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [org] = await tx.select().from(organisations).where(eq(organisations.id, orgId)).for("update");
      if (org?.status !== "active") return "forbidden";
      const locked = await tx.select().from(orgMemberships).where(and(eq(orgMemberships.orgId, orgId),
        inArray(orgMemberships.userSub, [actorSub, targetSub]), eq(orgMemberships.status, "active"))).for("update");
      const actor = locked.find((m) => m.userSub === actorSub);
      if (actor?.role !== "owner" && actor?.role !== "admin") return "forbidden";
      const target = locked.find((m) => m.userSub === targetSub);
      if (target?.role !== "member" && target?.role !== "client_reviewer") return null;
      if (target.role === "client_reviewer" && selection.allBrands) return "forbidden";
      const ids = [...new Set(selection.brandIds)];
      if (ids.length) {
        const found = await tx.select({ id: brands.id }).from(brands).where(and(eq(brands.orgId, orgId),
          eq(brands.status, "active"), isNull(brands.binId), inArray(brands.id, ids))).for("share");
        if (found.length !== ids.length) return null;
      }
      const { allBrands } = selection;
      const brandIds = allBrands ? [] : ids;
      await tx.update(orgMemberships).set({ allBrands }).where(eq(orgMemberships.id, target.id));
      await this.clearBrandAccess(tx, orgId, targetSub);
      if (brandIds.length) await tx.insert(memberBrandAccess).values(brandIds.map((brandId) => ({ orgId, userSub: targetSub, brandId })));
      await insertAudit(tx, { orgId, action: "member.brands", targetType: "member", targetId: targetSub,
        outcome: "ok", metadata: { actorSub, allBrands, brandIds } });
      return { orgId, userSub: targetSub, email: target.email, role: target.role, status: target.status, allBrands, brandIds };
    });
  }

  async getReviewMailTeam(orgId: string, batchId?: string): Promise<ReviewMailTeam | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Older queued decisions have no brief id. Only unrestricted recipients qualify then.
      const assigned = batchId ? exists(tx.select().from(memberBrandAccess)
        .innerJoin(creativeBatches, and(eq(creativeBatches.orgId, memberBrandAccess.orgId),
          eq(creativeBatches.brandId, memberBrandAccess.brandId)))
        .where(and(eq(memberBrandAccess.orgId, orgId), eq(memberBrandAccess.userSub, orgMemberships.userSub),
          eq(creativeBatches.id, batchId)))) : undefined;
      const rows = await tx
        .select({ workspaceName: organisations.name, email: orgMemberships.email, role: orgMemberships.role })
        .from(orgMemberships)
        .innerJoin(organisations, eq(organisations.id, orgMemberships.orgId))
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.status, "active"), eq(organisations.status, "active"),
          or(sql`${orgMemberships.role} <> 'member'`, sql`${orgMemberships.allBrands}`, assigned)))
        .orderBy(orgMemberships.createdAt);
      return rows[0] ? reviewMailTeam(rows[0].workspaceName, rows) : null;
    });
  }

  private async clearSignInData(tx: Tx, userSub: string) {
    // Cognito and recovery data belong to the person. Serialise resets even across their workspaces.
    await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mfa-inbox:${userSub}`}, 0))`);
    await tx.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userSub, userSub));
    await tx.delete(mfaInboxCodes).where(eq(mfaInboxCodes.userSub, userSub));
    await tx.delete(mfaUndoLinks).where(eq(mfaUndoLinks.userSub, userSub));
    await tx.delete(trustedDevices).where(eq(trustedDevices.userSub, userSub));
  }

  private async revokeMemberInvites(tx: Tx, target: typeof orgMemberships.$inferSelect) {
    const { orgId, userSub } = target;
    // An open invite for this person, or one this person made, would let them back in with no new decision.
    await tx
      .update(orgInvites)
      .set({ status: "revoked" })
      .where(
        and(
          eq(orgInvites.orgId, orgId),
          or(eq(orgInvites.email, target.email.toLowerCase()), eq(orgInvites.invitedBy, userSub)),
          eq(orgInvites.status, "pending"),
        ),
      );
  }

  async resetMemberMfa(orgId: string, actorSub: string, targetSub: string, reset: () => Promise<void>): Promise<string | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Hold the workspace and both roles through the provider calls. A removal or demotion must wait.
      const rows = await tx
        .select({ member: orgMemberships, name: organisations.name })
        .from(orgMemberships)
        .innerJoin(organisations, eq(organisations.id, orgMemberships.orgId))
        .where(and(eq(orgMemberships.orgId, orgId), eq(organisations.status, "active"),
          eq(orgMemberships.status, "active"), inArray(orgMemberships.userSub, [actorSub, targetSub])))
        .for("share");
      const actor = rows.find((r) => r.member.userSub === actorSub);
      const target = rows.find((r) => r.member.userSub === targetSub);
      if (!actor || !mayResetMemberMfa(actor.member, target?.member)) return null;

      await this.clearSignInData(tx, targetSub);
      await insertAudit(tx, { orgId, action: "mfa.owner_reset", targetType: "member", targetId: targetSub, outcome: "ok", metadata: { actorSub } });
      // Stage all writes first. A provider failure rolls back the cleanup and the success event.
      await reset();
      return actor.name;
    });
  }

  async transferOwnership(orgId: string, actorSub: string, targetSub: string) {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Lock the open workspace and its active Owners first, as for closure and account deletion.
      const org = await this.orgForOwner(tx, orgId, actorSub, "active");
      if (typeof org === "string") return null;
      const [target] = await tx.select().from(orgMemberships)
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.userSub, targetSub), eq(orgMemberships.status, "active")))
        .for("update");
      if (!target || !eligibleForOwnership(target, actorSub)) return null;
      const from = target.role;
      if (from !== "owner") {
        await this.clearBrandAccess(tx, orgId, target.userSub);
        await tx.update(orgMemberships).set({ role: "owner", allBrands: true }).where(eq(orgMemberships.id, target.id));
      }
      await tx.update(orgMemberships).set({ role: "admin" })
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.userSub, actorSub)));
      await insertAudit(tx, { orgId, action: "member.ownership_transferred", targetType: "member",
        targetId: targetSub, outcome: "ok", metadata: { actorSub, from } });
      return org.name;
    });
  }

  /** Changes one active member inside one transaction. The Owner rows are locked, so two changes cannot both remove the last Owner. */
  private async changeMember(
    orgId: string,
    actorSub: string,
    targetSub: string,
    change: { role?: AssignableRole; status?: string },
    audit: (target: { role: string }) => { action: string; metadata: Record<string, unknown> },
  ): Promise<MemberChange> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Count Owners only after any concurrent transfer has committed.
      const [org] = await tx.select({ status: organisations.status }).from(organisations)
        .where(eq(organisations.id, orgId)).for("update");
      if (org?.status !== "active") return "forbidden";
      const owners = await tx
        .select({ userSub: orgMemberships.userSub })
        .from(orgMemberships)
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.status, "active"), eq(orgMemberships.role, "owner")))
        .for("update");
      const locked = await tx
        .select()
        .from(orgMemberships)
        .where(
          and(
            eq(orgMemberships.orgId, orgId),
            inArray(orgMemberships.userSub, [actorSub, targetSub]),
            eq(orgMemberships.status, "active"),
          ),
        )
        .for("update");
      const target = locked.find((m) => m.userSub === targetSub);
      const actor = locked.find((m) => m.userSub === actorSub);
      if (!target) return null;
      // Both rows are locked and read again here, so a role that changed after the request's first check cannot slip through.
      const leaves = actorSub === targetSub && change.status === "removed";
      const allowed =
        actor !== undefined &&
        (leaves ||
          (change.role
            ? canChangeRole(actor.role as OrgRole, target.role as OrgRole, change.role)
            : canManageRole(actor.role as OrgRole, target.role as OrgRole)));
      if (!allowed) return "forbidden";
      if (change.role === "owner") return "forbidden";
      if (target.role === "owner" && owners.length === 1) return "last_owner";
      if (change.role && target.role === "owner") return "forbidden";
      const reset = change.status === "removed" || change.role !== target.role;
      if (reset) await this.clearBrandAccess(tx, orgId, targetSub);
      const [row] = await tx
        .update(orgMemberships)
        .set({ ...change, allBrands: reset ? change.role !== "client_reviewer" : target.allBrands, removedAt: change.status === "removed" ? new Date() : null })
        .where(eq(orgMemberships.id, target.id))
        .returning();
      if (!row) return null;
      if (change.status === "removed") {
        await this.revokeMemberInvites(tx, target);
      }
      const { action, metadata } = audit(target);
      await insertAudit(tx, { orgId, action, targetType: "member", targetId: targetSub, outcome: "ok", metadata });
      return { orgId: row.orgId, userSub: row.userSub, email: row.email, role: row.role as OrgRole, status: row.status };
    });
  }

  async setMemberRole(orgId: string, actorSub: string, targetSub: string, role: AssignableRole): Promise<MemberChange> {
    return this.changeMember(orgId, actorSub, targetSub, { role }, (target) => ({
      action: "member.role",
      metadata: { actorSub, from: target.role, to: role },
    }));
  }

  async removeMember(orgId: string, actorSub: string, targetSub: string): Promise<MemberChange> {
    return this.changeMember(orgId, actorSub, targetSub, { status: "removed" }, (target) => ({
      action: "member.remove",
      metadata: { actorSub, role: target.role },
    }));
  }

  private inviteRecord(r: typeof orgInvites.$inferSelect): InviteRecord {
    return {
      id: r.id,
      orgId: r.orgId,
      email: r.email,
      role: r.role as AssignableRole,
      status: r.status,
      expiresAt: r.expiresAt.toISOString(),
      createdAt: r.createdAt.toISOString(),
    };
  }

  async listInvites(orgId: string): Promise<InviteRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(orgInvites)
        .where(and(eq(orgInvites.orgId, orgId), eq(orgInvites.status, "pending"), sql`${orgInvites.expiresAt} > now()`))
        .orderBy(desc(orgInvites.createdAt));
      return rows.map((r) => this.inviteRecord(r));
    });
  }

  /** Locks the actor's membership row, so the role cannot change before this transaction ends. */
  private async lockedActorRole(tx: Parameters<Parameters<PapaDb["transaction"]>[0]>[0], orgId: string, actorSub: string): Promise<OrgRole | undefined> {
    const [actor] = await tx
      .select({ role: orgMemberships.role })
      .from(orgMemberships)
      .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.userSub, actorSub), eq(orgMemberships.status, "active")))
      .for("share");
    return actor?.role as OrgRole | undefined;
  }

  async createInvite(
    orgId: string,
    actorSub: string,
    input: CreateInviteInput,
  ): Promise<{ invite: InviteRecord; rawToken: string } | "forbidden" | "rate_limited"> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const actorRole = await this.lockedActorRole(tx, orgId, actorSub);
      if (!actorRole || !canManageRole(actorRole, input.role)) return "forbidden";
      // One count-and-insert at a time for a workspace, so a burst cannot pass the daily limit.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${orgId}:invites`}, 0))`);
      const [recent] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(orgInvites)
        .where(and(eq(orgInvites.orgId, orgId), gt(orgInvites.createdAt, new Date(Date.now() - 24 * 3600_000))));
      if ((recent?.n ?? 0) >= INVITES_PER_DAY) return "rate_limited";
      const rawToken = generateInviteToken();
      const [row] = await tx
        .insert(orgInvites)
        .values({
          orgId,
          email: input.email,
          role: input.role,
          tokenHash: hashShareToken(rawToken),
          invitedBy: actorSub,
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        })
        .returning();
      if (!row) throw new Error("Failed to insert invite.");
      await insertAudit(tx, {
        orgId,
        action: "invite.create",
        targetType: "invite",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub, role: input.role },
      });
      return { invite: this.inviteRecord(row), rawToken };
    });
  }

  async revokeInvite(orgId: string, actorSub: string, inviteId: string): Promise<InviteRecord | "forbidden" | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const actorRole = await this.lockedActorRole(tx, orgId, actorSub);
      const [pending] = await tx
        .select()
        .from(orgInvites)
        .where(and(eq(orgInvites.orgId, orgId), eq(orgInvites.id, inviteId), eq(orgInvites.status, "pending")))
        .for("update");
      if (!pending) return null;
      if (!actorRole || !canManageRole(actorRole, pending.role as OrgRole)) return "forbidden";
      const [row] = await tx.update(orgInvites).set({ status: "revoked" }).where(eq(orgInvites.id, pending.id)).returning();
      if (!row) return null;
      await insertAudit(tx, {
        orgId,
        action: "invite.revoke",
        targetType: "invite",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub },
      });
      return this.inviteRecord(row);
    });
  }

  async acceptInvite(rawToken: string, userSub: string, verifiedEmail: string): Promise<InviteAcceptance> {
    const tokenHash = hashShareToken(rawToken);
    return this.db.transaction(async (tx) => {
      await this.lockAccount(tx, userSub);
      // The token lets this transaction see one pending invite. It gives no other reach.
      await tx.execute(sql`SELECT set_config('app.invite_token_hash', ${tokenHash}, true)`);
      const [invite] = await tx.select().from(orgInvites).where(eq(orgInvites.tokenHash, tokenHash)).limit(1);
      if (!invite || invite.status !== "pending" || invite.expiresAt.getTime() <= Date.now()) return null;
      if (invite.email !== verifiedEmail.trim().toLowerCase()) return "email_mismatch";
      await tx.execute(sql`SELECT set_config('app.org_id', ${invite.orgId}, true)`);
      if (!(await this.orgIsOpen(tx, invite.orgId))) return null;
      // Two invites for one person, accepted at the same moment, run one after the other. Only one adds the membership.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${invite.orgId}:${userSub}`}, 0))`);
      const [existing] = await tx
        .select()
        .from(orgMemberships)
        .where(and(eq(orgMemberships.orgId, invite.orgId), eq(orgMemberships.userSub, userSub)))
        .for("update");
      if (existing?.status === "active") return "already_member";
      // A removed person returns only by an invite made after the removal. The email match on removal
      // can miss an invite (a first Owner's record may hold no real address), so the time decides.
      if (existing?.removedAt && invite.createdAt.getTime() <= existing.removedAt.getTime()) return null;
      // The check and the write are one statement, so the link works once even when two requests race.
      const [used] = await tx
        .update(orgInvites)
        .set({ status: "accepted", acceptedAt: new Date() })
        .where(and(eq(orgInvites.id, invite.id), eq(orgInvites.status, "pending"), sql`${orgInvites.expiresAt} > now()`))
        .returning({ id: orgInvites.id });
      if (!used) return null;
      if (existing) {
        await this.clearBrandAccess(tx, invite.orgId, userSub);
        await tx
          .update(orgMemberships)
          .set({ status: "active", allBrands: invite.role !== "client_reviewer", role: invite.role, email: invite.email, removedAt: null })
          .where(eq(orgMemberships.id, existing.id));
      } else {
        await tx
          .insert(orgMemberships)
          .values({ orgId: invite.orgId, userSub, email: invite.email, role: invite.role, status: "active", allBrands: invite.role !== "client_reviewer" });
      }
      await insertAudit(tx, {
        orgId: invite.orgId,
        action: "invite.accept",
        targetType: "member",
        targetId: userSub,
        outcome: "ok",
        metadata: { inviteId: invite.id, role: invite.role },
      });
      return { orgId: invite.orgId, role: invite.role as AssignableRole };
    });
  }

  async listShareLinks(orgId: string, batchId?: string, selection?: string[]): Promise<ShareLinkRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(shareLinks)
        .where(and(
          eq(shareLinks.orgId, orgId),
          batchId ? eq(shareLinks.batchId, batchId) : undefined,
          selection ? inArray(shareLinks.batchId, this.selectedBatches(tx, orgId, selection)) : undefined,
        ))
        .orderBy(desc(shareLinks.createdAt));
      return rows.map((r) => ({
        id: r.id,
        orgId: r.orgId,
        batchId: r.batchId,
        label: r.label,
        status: r.status,
        canApprove: r.canApprove,
        expiresAt: r.expiresAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
        revokedAt: r.revokedAt ? r.revokedAt.toISOString() : null,
        copyable: r.tokenEnvelope !== null,
      }));
    });
  }

  async createShareLink(
    orgId: string,
    actorSub: string,
    input: CreateShareLinkInput,
  ): Promise<{ share: ShareLinkRecord; rawToken: string } | null> {
    // KMS is asked before the brief row is locked, so the lock is not held during the call.
    const rawToken = generateShareToken();
    const id = randomUUID();
    const tokenEnvelope = await this.vault.encrypt(orgId, `share_link:${id}`, rawToken);
    return withTenantTx(this.db, orgId, async (tx) => {
      const [batch] = await tx
        .select({ id: creativeBatches.id })
        .from(creativeBatches)
        .where(and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.id, input.batchId)))
        .limit(1)
        .for("share");
      if (!batch) return null;
      const expiresAt = new Date(Date.now() + input.expiresInHours * 3600_000);
      const [row] = await tx
        .insert(shareLinks)
        .values({
          id,
          orgId,
          batchId: input.batchId,
          tokenHash: hashShareToken(rawToken),
          tokenEnvelope,
          label: input.label,
          status: "active",
          canApprove: input.canApprove,
          expiresAt,
        })
        .returning();
      if (!row) throw new Error("Failed to insert share link.");
      await insertAudit(tx, {
        orgId,
        action: "share.create",
        targetType: "share_link",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub, batchId: input.batchId },
      });
      return {
        share: {
          id: row.id,
          orgId: row.orgId,
          batchId: row.batchId,
          label: row.label,
          status: row.status,
          canApprove: row.canApprove,
          expiresAt: row.expiresAt.toISOString(),
          createdAt: row.createdAt.toISOString(),
          revokedAt: null,
          copyable: true,
        },
        rawToken,
      };
    });
  }

  async revokeShareLink(orgId: string, actorSub: string, shareId: string): Promise<ShareLinkRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const now = new Date();
      const [row] = await tx
        .update(shareLinks)
        .set({ status: "revoked", revokedAt: now })
        .where(and(eq(shareLinks.orgId, orgId), eq(shareLinks.id, shareId)))
        .returning();
      if (!row) return null;
      await insertAudit(tx, {
        orgId,
        action: "share.revoke",
        targetType: "share_link",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub },
      });
      return {
        id: row.id,
        orgId: row.orgId,
        batchId: row.batchId,
        label: row.label,
        status: row.status,
        canApprove: row.canApprove,
        expiresAt: row.expiresAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
        revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
        copyable: row.tokenEnvelope !== null,
      };
    });
  }

  async copyShareLink(orgId: string, actorSub: string, shareId: string): Promise<ShareLinkCopy> {
    const found = await withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx
        .select()
        .from(shareLinks)
        .where(and(eq(shareLinks.orgId, orgId), eq(shareLinks.id, shareId)))
        .limit(1)
        // Held until the copy is logged, so a revoke at the same moment waits and the copy never hands out a revoked link.
        .for("share");
      if (!row) return { ok: false as const, reason: "not_found" as const };
      if (row.status !== "active" || row.expiresAt.getTime() <= Date.now()) return { ok: false as const, reason: "inactive" as const };
      if (!row.tokenEnvelope) return { ok: false as const, reason: "not_kept" as const };
      // Decrypted first, so a KMS failure records no successful copy.
      const rawToken = await this.vault.decrypt(orgId, `share_link:${row.id}`, row.tokenEnvelope);
      await insertAudit(tx, {
        orgId,
        action: "share.copy",
        targetType: "share_link",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub },
      });
      return { ok: true as const, rawToken };
    });
    return found;
  }

  async getShareOrgId(rawToken: string): Promise<string | null> {
    const tokenHash = hashShareToken(rawToken);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.share_token_hash', ${tokenHash}, true)`);
      const [share] = await tx.select().from(shareLinks).where(eq(shareLinks.tokenHash, tokenHash)).limit(1);
      if (!share || share.status !== "active" || share.expiresAt.getTime() <= Date.now()) return null;
      await tx.execute(sql`SELECT set_config('app.org_id', ${share.orgId}, true)`);
      if (!(await this.orgIsOpen(tx, share.orgId))) return null;
      return share.orgId;
    });
  }

  async getPublicShareView(rawToken: string): Promise<PublicShareView | null> {
    const tokenHash = hashShareToken(rawToken);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.share_token_hash', ${tokenHash}, true)`);
      const [share] = await tx
        .select()
        .from(shareLinks)
        .where(eq(shareLinks.tokenHash, tokenHash))
        .limit(1);
      if (!share || share.status !== "active" || share.expiresAt.getTime() <= Date.now()) {
        return null;
      }
      await tx.execute(sql`SELECT set_config('app.org_id', ${share.orgId}, true)`);
      if (!(await this.orgIsOpen(tx, share.orgId))) return null;
      const [batch] = await tx
        .select()
        .from(creativeBatches)
        .where(and(eq(creativeBatches.orgId, share.orgId), eq(creativeBatches.id, share.batchId)))
        .limit(1);
      if (!batch) return null;
      const items = await tx
        .select()
        .from(creatives)
        .where(and(eq(creatives.orgId, share.orgId), eq(creatives.batchId, batch.id)))
        .orderBy(desc(creatives.createdAt));
      return {
        label: share.label,
        canApprove: share.canApprove,
        expiresAt: share.expiresAt.toISOString(),
        batch: {
          id: batch.id,
          title: batch.title,
          treatment: batch.treatment as Treatment,
          headline: batch.headline,
          subline: batch.subline,
        },
        // A client sees the newest final of each draft, not the ones before it, and no draft the team rejected.
        creatives: forClientReview(items).map((c) => ({
          id: c.id,
          stage: c.stage as CreativeStage,
          treatment: c.treatment as Treatment,
          width: Number(c.width),
          height: Number(c.height),
          productionState: c.productionState as ProductionState,
          qaStatus: c.qaStatus as QaStatus,
          approvalState: c.approvalState as ApprovalState,
          mediaKey: c.mediaKey,
        })),
      };
    });
  }

  /** For a decision, lock the brief's ads and live links until Activity and feedback commit. */
  private async reviewAdsFor(tx: Tx, orgId: string, brandIds: string[], creativeId?: string) {
    if (!brandIds.length) return [];
    const target = creativeId ? tx.select({ batchId: creatives.batchId }).from(creatives)
      .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId), isNull(creatives.binId))) : undefined;
    const batches = await tx.select({ id: creativeBatches.id, title: creativeBatches.title, brandId: creativeBatches.brandId })
      .from(creativeBatches).where(and(eq(creativeBatches.orgId, orgId), isNull(creativeBatches.binId),
        inArray(creativeBatches.brandId, brandIds), target && inArray(creativeBatches.id, target)));
    if (!batches.length) return [];
    const ids = batches.map((b) => b.id);
    const ads = tx.select({
      id: creatives.id, stage: creatives.stage, batchId: creatives.batchId, mediaKey: creatives.mediaKey,
      sourceDraftId: creatives.sourceDraftId, sourceRound: creatives.sourceRound, qaStatus: creatives.qaStatus,
      approvalState: creatives.approvalState, productionState: creatives.productionState,
    }).from(creatives).where(and(eq(creatives.orgId, orgId), isNull(creatives.binId), inArray(creatives.batchId, ids)))
      .orderBy(desc(creatives.createdAt), creatives.id);
    const links = tx.select({ batchId: shareLinks.batchId, canApprove: shareLinks.canApprove, expiresAt: shareLinks.expiresAt })
      .from(shareLinks).where(and(eq(shareLinks.orgId, orgId), inArray(shareLinks.batchId, ids),
        isNull(shareLinks.binId), eq(shareLinks.status, "active"), sql`${shareLinks.expiresAt} > now()`));
    // Match the public decision order: workspace, links, then creatives.
    const shares = await (creativeId ? links.for("share") : links);
    const items = await (creativeId ? ads.for("update") : ads);
    return reviewAds(items, batches, shares.filter((s) => s.expiresAt.getTime() > Date.now()));
  }

  async listReviewAds(orgId: string, brandIds: string[]) {
    return withTenantTx(this.db, orgId, (tx) => this.reviewAdsFor(tx, orgId, brandIds));
  }

  async decideReview(orgId: string, actorSub: string, creativeId: string, input: ShareDecisionInput, billingLock: boolean): Promise<ReviewResult> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Brand assignments, role changes, closure and plan updates all take the workspace lock first.
      const { billing, house } = await this.lockedPlan(tx, orgId);
      if (!(await this.orgIsOpen(tx, orgId))) return null;
      const [member] = await this.activeMemberships(tx, orgId, actorSub);
      if (member?.role !== "client_reviewer") return null;
      if (billingLock && (hasNoPlanYet(billing, house) || planHasEnded(billing, house))) return "view_only";
      const items = await this.reviewAdsFor(tx, orgId, selectedBrands(member) ?? [], creativeId);
      const ad = items.find((c) => c.id === creativeId);
      if (!ad) return null;
      if (!ad.canApprove) return "view_only";
      if (imageVersion(ad.mediaKey) !== input.imageVersion) return "stale";
      const [updated] = await tx.update(creatives)
        .set({ approvalState: input.decision, approvalNote: input.note ?? null, updatedAt: new Date() })
        .where(and(eq(creatives.orgId, orgId), eq(creatives.id, creativeId))).returning();
      if (!updated) return null;
      await insertAudit(tx, { orgId, action: "creative.approval", targetType: "creative", targetId: creativeId,
        outcome: input.decision, metadata: { actorSub } });
      await insertChangeRequests(tx, updated, input.changes ?? [], "workspace", actorSub, ad.mediaKey);
      return { ...ad, approvalState: input.decision };
    });
  }

  async setCreativeApprovalByShare(
    rawToken: string,
    creativeId: string,
    input: SetApprovalInput,
    options: { refuseEndedPlan?: boolean } = {},
  ): Promise<CreativeRecord | "stale" | "view_only" | null> {
    const tokenHash = hashShareToken(rawToken);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.share_token_hash', ${tokenHash}, true)`);
      const [share] = await tx.select().from(shareLinks).where(eq(shareLinks.tokenHash, tokenHash)).limit(1);
      if (!share || share.status !== "active" || share.expiresAt.getTime() <= Date.now()) return null;
      if (!share.canApprove) return "view_only";
      await tx.execute(sql`SELECT set_config('app.org_id', ${share.orgId}, true)`);
      // The workspace's row is held first, as everywhere: Stripe's message that ends the plan waits, or was
      // saved. Whether the workspace is open is read after it, so a workspace closed at that moment takes no decision.
      const plan = options.refuseEndedPlan ? await this.lockedPlan(tx, share.orgId) : null;
      if (!(await this.orgIsOpen(tx, share.orgId))) return null;
      if (plan && planHasEnded(plan.billing, plan.house)) return "view_only";
      // Hold the link row until this decision commits, so a revoke cannot land between the check and the write.
      const [live] = await tx
        .select({ id: shareLinks.id })
        .from(shareLinks)
        .where(and(eq(shareLinks.id, share.id), eq(shareLinks.status, "active"), sql`${shareLinks.expiresAt} > now()`))
        .for("update");
      if (!live) return null;
      // Only an image of the shared brief that passed its checks. The link gives no other reach.
      const inShare = and(
        eq(creatives.orgId, share.orgId),
        eq(creatives.batchId, share.batchId),
        eq(creatives.id, creativeId),
        eq(creatives.qaStatus, "pass"),
        sql`${creatives.mediaKey} IS NOT NULL`,
        // A draft the team rejected is not on the link, so a client cannot decide on it either.
        sql`${creatives.approvalState} <> 'rejected'`,
      );
      const [updated] = await tx
        .update(creatives)
        .set({ approvalState: input.approvalState, approvalNote: input.note ?? null, updatedAt: new Date() })
        // The check and the write are one statement, so the client cannot decide on an image they did not see.
        .where(
          and(
            inShare,
            sql`${creatives.mediaKey} = ${input.reviewedMediaKey ?? ""}`,
            NO_RENDER_RUNNING,
          ),
        )
        .returning();
      if (!updated) {
        const [exists] = await tx.select({ id: creatives.id }).from(creatives).where(inShare);
        return exists ? "stale" : null;
      }
      await insertAudit(tx, {
        orgId: share.orgId,
        action: "creative.approval",
        targetType: "creative",
        targetId: creativeId,
        outcome: input.approvalState,
        metadata: { shareId: share.id, shareLabel: share.label },
      });
      await insertChangeRequests(tx, updated, pointsOf(input), "review_link", share.label, updated.mediaKey);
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

  async listExports(orgId: string): Promise<ExportSummary[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(exportRequests)
        .where(and(eq(exportRequests.orgId, orgId), eq(exportRequests.status, "completed")))
        .orderBy(desc(exportRequests.createdAt));
      return rows.map((row) => exportSummary(exportRecord(row)));
    });
  }

  async getExport(orgId: string, exportId: string): Promise<ExportRequestRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx
        .select()
        .from(exportRequests)
        .where(and(eq(exportRequests.orgId, orgId), eq(exportRequests.id, exportId), eq(exportRequests.status, "completed")))
        .limit(1);
      return row ? exportRecord(row) : null;
    });
  }

  async buildExportBundle(
    orgId: string,
    scope: "org_snapshot" | "batch_pack",
    batchId: string | null,
  ): Promise<Record<string, unknown>> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const batchRows =
        scope === "batch_pack" && batchId
          ? await tx
              .select()
              .from(creativeBatches)
              .where(and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.id, batchId)))
          : await tx.select().from(creativeBatches).where(eq(creativeBatches.orgId, orgId));
      const creativeRows =
        scope === "batch_pack" && batchId
          ? await tx
              .select()
              .from(creatives)
              .where(and(eq(creatives.orgId, orgId), eq(creatives.batchId, batchId)))
          : await tx.select().from(creatives).where(eq(creatives.orgId, orgId));
      const brandRows =
        scope === "org_snapshot" ? await tx.select().from(brands).where(eq(brands.orgId, orgId)) : [];
      const productRows =
        scope === "org_snapshot" ? await tx.select().from(brandProducts).where(eq(brandProducts.orgId, orgId)) : [];
      const factRows =
        scope === "org_snapshot" ? await tx.select().from(brandFacts).where(eq(brandFacts.orgId, orgId)) : [];
      const campaignRows =
        scope === "org_snapshot" ? await tx.select().from(campaigns).where(eq(campaigns.orgId, orgId)) : [];

      const creativeIds = creativeRows.map((c) => c.id);
      // The whole workspace needs no list of ads. One brief takes the points of its own ads.
      const changeRequestRows =
        scope === "org_snapshot"
          ? await tx.select().from(changeRequests).where(eq(changeRequests.orgId, orgId))
          : creativeIds.length > 0
            ? await tx
                .select()
                .from(changeRequests)
                .where(and(eq(changeRequests.orgId, orgId), inArray(changeRequests.creativeId, creativeIds)))
            : [];

      return {
        version: "papa.export.v1",
        exportedAt: new Date().toISOString(),
        scope,
        orgId,
        brands: brandRows,
        products: productRows,
        facts: factRows,
        campaigns: campaignRows,
        batches: batchRows,
        creatives: creativeRows,
        changeRequests: changeRequestRows,
      };
    });
  }

  async collectOrgMediaKeys(orgId: string): Promise<string[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // A deleted brand, product or ad still has its files until it is removed for good.
      await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      // Run sequentially: RDS Data API rejects concurrent statements on one transaction.
      const cRows = await tx
        .select({ mediaKey: creatives.mediaKey, previousMediaKey: creatives.previousMediaKey })
        .from(creatives)
        .where(eq(creatives.orgId, orgId));
      const eRows = await tx
        .select({ artifactKey: exportRequests.artifactKey })
        .from(exportRequests)
        .where(eq(exportRequests.orgId, orgId));
      const rRows = await tx
        .select({ mediaKey: visualReferences.mediaKey })
        .from(visualReferences)
        .where(eq(visualReferences.orgId, orgId));
      const keys = new Set<string>();
      for (const r of cRows) {
        if (r.mediaKey) keys.add(r.mediaKey);
        if (r.previousMediaKey) keys.add(r.previousMediaKey);
      }
      for (const r of eRows) {
        if (r.artifactKey) keys.add(r.artifactKey);
      }
      for (const r of rRows) {
        if (r.mediaKey) keys.add(r.mediaKey);
      }
      // An image a change request names is removed when a new one replaces it. This covers a removal that failed.
      const crRows = await tx
        .select({ mediaKey: changeRequests.mediaKey })
        .from(changeRequests)
        .where(eq(changeRequests.orgId, orgId));
      for (const r of crRows) {
        if (r.mediaKey) keys.add(r.mediaKey);
      }
      return [...keys];
    });
  }

  async beginExport(orgId: string, input: CreateExportInput): Promise<ExportRequestRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      let scopedBatchId: string | null = null;
      if (input.scope === "batch_pack") {
        if (!input.batchId) return null;
        const [batch] = await tx
          .select({ id: creativeBatches.id })
          .from(creativeBatches)
          .where(and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.id, input.batchId)))
          .limit(1)
        .for("share");
        if (!batch) return null;
        scopedBatchId = batch.id;
      }
      const [row] = await tx
        .insert(exportRequests)
        .values({
          orgId,
          scope: input.scope,
          batchId: scopedBatchId,
          status: "pending",
          artifactKey: `obj/${randomUUID()}.${input.scope === "batch_pack" ? "zip" : "json"}`,
        })
        .returning();
      if (!row) throw new Error("Failed to insert export request.");
      return exportRecord(row);
    });
  }

  async finishExport(orgId: string, exportId: string, asked: ExportRequester, outcome: ExportOutcome): Promise<ExportSummary | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // A brief deleted during upload cannot publish its ZIP. Its pending file still needs cleanup.
      if (outcome === "failed") await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      const [row] = await tx
        .update(exportRequests)
        .set({ status: outcome === "ok" ? "completed" : "failed", completedAt: new Date() })
        .where(and(eq(exportRequests.orgId, orgId), eq(exportRequests.id, exportId), eq(exportRequests.status, "pending")))
        .returning();
      if (!row) return null;
      await insertAudit(tx, {
        orgId,
        action: "export.create",
        targetType: "export_request",
        targetId: exportId,
        outcome,
        metadata: { ...asked, scope: row.scope },
      });
      return exportSummary(exportRecord(row));
    });
  }

  async deleteFailedExport(orgId: string, exportId: string): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      await tx.delete(exportRequests).where(
        and(eq(exportRequests.orgId, orgId), eq(exportRequests.id, exportId), eq(exportRequests.status, "failed")),
      );
    });
  }

  async beginOrgRemoval(
    orgId: string,
    actorSub: string,
    confirmSlug: string,
    plan?: OrgPlanStep<void>,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const org = await this.orgForOwner(tx, orgId, actorSub, "closed");
      if (typeof org === "string") return { ok: false, reason: org };
      if (org.slug !== confirmSlug) return { ok: false, reason: "confirmSlug does not match organisation slug." };
      if (plan) await plan(await this.planState(tx, orgId));
      await tx.update(organisations).set({ status: "removing" }).where(eq(organisations.id, orgId));
      return { ok: true };
    });
  }

  /** The workspace's plan and the start of its purchase, read under the workspace's lock. */
  private async planState(tx: Tx, orgId: string): Promise<{ billing: OrgBillingRecord | null; setup: OrgBillingSetup | null }> {
    const [billing] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
    const [setup] = await tx.select().from(orgBillingSetup).where(eq(orgBillingSetup.orgId, orgId)).limit(1);
    return {
      billing: billing ? billingRecord(billing) : null,
      setup: setup
        ? { stripeCustomerId: setup.stripeCustomerId, checkoutSessionId: setup.checkoutSessionId, checkoutExpiresAt: setup.checkoutExpiresAt ? setup.checkoutExpiresAt.toISOString() : null }
        : null,
    };
  }

  /** Reads a workspace in the wanted state for one of its Owners, under a lock, or says why not. */
  private async orgForOwner(tx: Tx, orgId: string, actorSub: string, status: "active" | "closed") {
    // The lock makes a close, a restore and a removal of one workspace run one after the other.
    const [org] = await tx.select().from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
    if (!org || org.status !== status) return "Organisation not found.";
    // Read the Owner rows again under the lock a role change takes. A person demoted a moment ago cannot delete.
    const owners = await tx
      .select({ userSub: orgMemberships.userSub })
      .from(orgMemberships)
      .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.status, "active"), eq(orgMemberships.role, "owner")))
      .for("update");
    if (!owners.some((o) => o.userSub === actorSub)) return "forbidden";
    return org;
  }

  async hasStripeEvent(eventId: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.stripe_webhook', 'on', true)`);
      const rows = await tx.select({ eventId: stripeEvents.eventId }).from(stripeEvents).where(eq(stripeEvents.eventId, eventId)).limit(1);
      return rows.length > 0;
    });
  }

  async recordStripeEvent(eventId: string, type: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.stripe_webhook', 'on', true)`);
      await tx.insert(stripeEvents).values({ eventId, type }).onConflictDoNothing();
    });
  }

  async updateOrgBilling(
    orgId: string,
    event: { id: string; type: string } | null,
    next: (current: OrgBillingRecord | null) => Promise<OrgBillingInput | null>,
    mails?: (before: OrgBillingRecord | null, after: OrgBillingInput) => PlanMailDraft[],
  ): Promise<"saved" | "kept_as_is" | "repeat" | "unknown_workspace"> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The lock makes two messages about one workspace, and a removal of it, run one after the other.
      const [org] = await tx.select({ id: organisations.id }).from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
      // The mark is part of this transaction. A second copy of the message waits here for the first: it finds
      // the mark when the first commits, and adds its own when the first failed.
      if (event) {
        await tx.execute(sql`SELECT set_config('app.stripe_webhook', 'on', true)`);
        const marked = await tx.insert(stripeEvents).values({ eventId: event.id, type: event.type }).onConflictDoNothing().returning({ eventId: stripeEvents.eventId });
        if (marked.length === 0) return "repeat";
      }
      if (!org) return "unknown_workspace";
      const [row] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
      const billing = await next(row ? billingRecord(row) : null);
      if (!billing) return "kept_as_is";
      const values = billingValues(billing);
      const owed = mails?.(row ? billingRecord(row) : null, billing) ?? [];
      if (owed.length) await tx.insert(planMail).values(owed.map((m) => ({ orgId, kind: m.kind, key: m.key, facts: m.facts }))).onConflictDoNothing();
      await tx.insert(orgBilling).values({ orgId, ...values }).onConflictDoUpdate({ target: orgBilling.orgId, set: values });
      // A plan that is on again ends the 90 days of a read-only workspace and clears the completed Checkout
      // session. A late event for an ended subscription must never clear a newer open Checkout session.
      if (!planHasEnded(billing, null)) {
        await tx.update(orgBilling).set({ readOnlySince: null, readOnlySubscriptionId: null, readOnlyFirstMailAt: null, readOnlyLastMailAt: null }).where(eq(orgBilling.orgId, orgId));
        await tx.update(orgBillingSetup).set({ checkoutSessionId: null, checkoutExpiresAt: null, updatedAt: new Date() }).where(eq(orgBillingSetup.orgId, orgId));
      }
      return "saved";
    });
  }

  async listOpenDisputes(limit: number) {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.plan_check', 'on', true)`);
      return tx.select({ orgId: orgBilling.orgId, ids: orgBilling.openDisputes })
        .from(orgBilling)
        .where(sql`${orgBilling.openDisputes} <> '{}'`)
        // A slow Stripe read must not leave the same customers at the back every hour.
        .orderBy(sql`random()`)
        .limit(limit);
    });
  }

  async setOrgDispute(
    orgId: string,
    event: { id: string; type: string } | null,
    next: (current: OrgBillingRecord | null) => Promise<{ id: string; open: boolean } | null>,
  ): Promise<"saved" | "kept_as_is" | "repeat" | "unknown_workspace" | "no_plan"> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The same lock and the same mark as a message about the plan: see `updateOrgBilling`.
      const [org] = await tx.select({ id: organisations.id }).from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
      const [row] = org ? await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1) : [];
      // No plan is kept yet: nothing is marked, so the message can come again after the one that brings the plan.
      if (org && !row) return "no_plan";
      if (event) {
        await tx.execute(sql`SELECT set_config('app.stripe_webhook', 'on', true)`);
        const marked = await tx.insert(stripeEvents).values({ eventId: event.id, type: event.type }).onConflictDoNothing().returning({ eventId: stripeEvents.eventId });
        if (marked.length === 0) return "repeat";
      }
      if (!org || !row) return "unknown_workspace";
      const dispute = await next(billingRecord(row));
      if (!dispute) return "kept_as_is";
      const others = row.openDisputes.filter((id) => id !== dispute.id);
      if (dispute.open && !row.openDisputes.includes(dispute.id)) {
        await tx.insert(planMail).values({ orgId, kind: "dispute_opened", key: `dispute_opened:${dispute.id}`, facts: {} }).onConflictDoNothing();
      }
      await tx
        .update(orgBilling)
        .set({
          openDisputes: dispute.open ? [...others, dispute.id] : others,
          // The 90 days of a read-only workspace do not run in a dispute: they start from the top when it closes.
          ...(dispute.open ? { readOnlySince: null, readOnlySubscriptionId: null, readOnlyFirstMailAt: null, readOnlyLastMailAt: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(orgBilling.orgId, orgId));
      return "saved";
    });
  }

  async claimTrialCard(input: { subscriptionId: string; cardHash: string; orgId: string }): Promise<"first" | "repeat"> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.stripe_webhook', 'on', true)`);
      const kept = async () => (await tx.select({ repeat: trialCards.repeat }).from(trialCards).where(eq(trialCards.subscriptionId, input.subscriptionId)).limit(1))[0];
      const row = { subscriptionId: input.subscriptionId, cardHash: input.cardHash, orgId: input.orgId };
      let mine = await kept();
      if (!mine) {
        // The database allows one row with repeat = false per card (a unique index). Of two subscriptions with
        // one card at the same moment the second insert waits for the first, then adds nothing.
        const first = await tx.insert(trialCards).values({ ...row, repeat: false }).onConflictDoNothing().returning({ repeat: trialCards.repeat });
        if (first.length > 0) return "first";
        // The card is taken, or another request kept this subscription a moment ago.
        await tx.insert(trialCards).values({ ...row, repeat: true }).onConflictDoNothing();
        mine = await kept();
      }
      if (!mine) throw new Error("The trial card was not kept.");
      return mine.repeat ? "repeat" : "first";
    });
  }

  async getOrgBilling(orgId: string): Promise<OrgBillingRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
      return row ? billingRecord(row) : null;
    });
  }

  async getHousePlan(orgId: string): Promise<HousePlan | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx.select().from(orgHousePlan).where(eq(orgHousePlan.orgId, orgId)).limit(1);
      return row && !row.endedAt ? { plan: row.plan as HousePlan["plan"], brandLimit: row.brandLimit } : null;
    });
  }

  async listTrialsDueFirstDraftsMail(): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      // With no workspace set, the tenant rule shows no row. The rule of migration 0025 shows this step the
      // trials on day 3 to day 9 with no such email yet, and no other.
      await tx.execute(sql`SELECT set_config('app.trial_mail', 'on', true)`);
      // No small limit: a workspace this email is not for (closed, an image made, no Owner) stays on this list
      // for its 7 days, and must not keep the others off it. The step stops by the clock, not by a count.
      const rows = await tx.select({ orgId: orgBilling.orgId }).from(orgBilling).orderBy(orgBilling.trialEnd, orgBilling.orgId).limit(5000);
      return rows.map((r) => r.orgId);
    });
  }

  async claimFirstDraftsMail(orgId: string): Promise<FirstDraftsMailClaim | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The lock makes two runs, and a message from Stripe about this workspace, go one after the other.
      const [org] = await tx.select({ name: organisations.name, status: organisations.status }).from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
      if (!org || org.status !== "active") return null;
      const [row] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
      if (!row || row.firstDraftsMailAt || !isTrialMailDue(row.status, row.trialEnd?.toISOString())) return null;
      // An image made and then deleted counts as made. A deleted ad keeps its row for 30 days, hidden from a
      // read unless the transaction asks for the bin (0017_item_recovery.sql). Nothing after this reads a
      // table with a bin.
      await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      const [made] = await tx.select({ id: creatives.id }).from(creatives).where(and(eq(creatives.orgId, orgId), isNotNull(creatives.mediaKey))).limit(1);
      if (made) return null;
      const [owner] = await tx
        .select({ email: orgMemberships.email })
        .from(orgMemberships)
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, "owner"), eq(orgMemberships.status, "active")))
        .limit(1);
      if (!owner) return null;
      await tx.update(orgBilling).set({ firstDraftsMailAt: new Date() }).where(eq(orgBilling.orgId, orgId));
      return { to: owner.email, workspaceName: org.name, trialEnd: row.trialEnd!.toISOString() };
    });
  }

  async releaseFirstDraftsMail(orgId: string): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await tx.update(orgBilling).set({ firstDraftsMailAt: null }).where(eq(orgBilling.orgId, orgId));
    });
  }

  async listPlanDateOrgs(): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      // With no workspace set, the tenant rule shows no row. The rule of migration 0030 shows this step the
      // trials that end within 3 days and the plans with an open payment, and no other. In pages: one answer
      // of the database has a largest size.
      await tx.execute(sql`SELECT set_config('app.plan_mail', 'on', true)`);
      const orgs: string[] = [];
      for (;;) {
        const page = await tx.select({ orgId: orgBilling.orgId }).from(orgBilling).orderBy(asc(orgBilling.orgId)).limit(PLAN_MAIL_PAGE).offset(orgs.length);
        orgs.push(...page.map((r) => r.orgId));
        if (page.length < PLAN_MAIL_PAGE) return orgs;
      }
    });
  }

  async owePlanDateMails(orgId: string, mails: (billing: OrgBillingRecord, failedAt: string | null) => PlanMailDraft[]): Promise<number> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The lock makes this and a message from Stripe about the workspace go one after the other.
      const [org] = await tx.select({ status: organisations.status }).from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
      if (org?.status !== "active") return 0;
      const [row] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
      if (!row) return 0;
      const [failed] = await tx
        .select({ createdAt: planMail.createdAt })
        .from(planMail)
        .where(and(eq(planMail.orgId, orgId), eq(planMail.kind, "payment_failed")))
        .orderBy(desc(planMail.createdAt))
        .limit(1);
      const owed = mails(billingRecord(row), failed ? failed.createdAt.toISOString() : null);
      if (!owed.length) return 0;
      const kept = await tx
        .insert(planMail)
        .values(owed.map((m) => ({ orgId, kind: m.kind, key: m.key, facts: m.facts })))
        .onConflictDoNothing()
        .returning({ id: planMail.id });
      return kept.length;
    });
  }

  async listPlanMailsDue(): Promise<Array<{ orgId: string; id: string }>> {
    return this.db.transaction(async (tx) => {
      // With no workspace set, the tenant rule shows no row. The rule of migration 0029 shows this step the
      // emails of the last 3 days that are not sent, and no other. The oldest come first, and a run sends as
      // many as its time allows. All are listed, so the count of what is left is true, in pages: one answer
      // of the database has a largest size.
      await tx.execute(sql`SELECT set_config('app.plan_mail', 'on', true)`);
      const now = Date.now();
      const due: Array<{ orgId: string; id: string }> = [];
      for (;;) {
        const page = await tx
          .select({ orgId: planMail.orgId, id: planMail.id })
          .from(planMail)
          .where(
            and(
              isNull(planMail.sentAt),
              gt(planMail.createdAt, new Date(now - PLAN_MAIL_KEEP_MS)),
              or(isNull(planMail.takenAt), lt(planMail.takenAt, new Date(now - PLAN_MAIL_HOLD_MS))),
            ),
          )
          .orderBy(asc(planMail.createdAt), asc(planMail.id))
          .limit(PLAN_MAIL_PAGE)
          .offset(due.length);
        due.push(...page);
        if (page.length < PLAN_MAIL_PAGE) return due;
      }
    });
  }

  async claimPlanMail(orgId: string, id: string): Promise<PlanMailClaim | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The lock makes two runs take one email one after the other.
      const [org] = await tx.select({ name: organisations.name, status: organisations.status }).from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
      if (!org || org.status !== "active") return null;
      const [mail] = await tx.select().from(planMail).where(and(eq(planMail.orgId, orgId), eq(planMail.id, id))).limit(1);
      const now = Date.now();
      if (!mail || mail.sentAt || mail.createdAt.getTime() <= now - PLAN_MAIL_KEEP_MS) return null;
      if (mail.takenAt && mail.takenAt.getTime() > now - PLAN_MAIL_HOLD_MS) return null;
      const [owner] = await tx
        .select({ email: orgMemberships.email })
        .from(orgMemberships)
        .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, "owner"), eq(orgMemberships.status, "active")))
        .limit(1);
      if (!owner) return null;
      // The moment of the taking names it. A whole millisecond, so the database keeps it as it is given.
      const takenAt = new Date(now);
      await tx.update(planMail).set({ takenAt }).where(and(eq(planMail.orgId, orgId), eq(planMail.id, id)));
      return { kind: mail.kind as PlanMailKind, facts: mail.facts as PlanMailFacts, to: owner.email, workspaceName: org.name, token: takenAt.toISOString() };
    });
  }

  async releasePlanMail(orgId: string, id: string, token: string): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await tx
        .update(planMail)
        .set({ takenAt: null })
        .where(and(eq(planMail.orgId, orgId), eq(planMail.id, id), eq(planMail.takenAt, new Date(token)), isNull(planMail.sentAt)));
    });
  }

  async markPlanMailSent(orgId: string, id: string, token: string): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await tx.update(planMail).set({ sentAt: new Date() }).where(and(eq(planMail.orgId, orgId), eq(planMail.id, id), eq(planMail.takenAt, new Date(token))));
    });
  }

  async listPlansToCheck(checkedBefore: Date, writtenBefore: Date, limit: number): Promise<Array<{ orgId: string; subscriptionId: string }>> {
    return this.db.transaction(async (tx) => {
      // With no workspace set, the tenant rule shows no row. The rule of migration 0031 shows this step the plans.
      await tx.execute(sql`SELECT set_config('app.plan_check', 'on', true)`);
      const checked = orgBilling.planCheckedAt;
      return tx
        .select({ orgId: orgBilling.orgId, subscriptionId: orgBilling.stripeSubscriptionId })
        .from(orgBilling)
        .where(
          sql`${orgBilling.updatedAt} < ${writtenBefore.toISOString()}::timestamptz
            AND (${checked} IS NULL OR (
              ${checked} < ${checkedBefore.toISOString()}::timestamptz
              AND (${orgBilling.status} NOT IN ('canceled', 'incomplete_expired') OR ${checked} < ${orgBilling.updatedAt})
            ))`,
        )
        .orderBy(sql`${checked} ASC NULLS FIRST`, asc(orgBilling.orgId))
        .limit(limit);
    });
  }

  async listKnownSubscriptionIds(subscriptionIds: string[]): Promise<Set<string>> {
    if (subscriptionIds.length === 0) return new Set();
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.plan_check', 'on', true)`);
      const rows = await tx
        .select({ subscriptionId: orgBilling.stripeSubscriptionId })
        .from(orgBilling)
        .where(
          and(
            inArray(orgBilling.stripeSubscriptionId, subscriptionIds),
            sql`${orgBilling.status} NOT IN ('canceled', 'incomplete_expired')`,
          ),
        );
      return new Set(rows.map((r) => r.subscriptionId));
    });
  }

  async markPlanChecked(orgId: string): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await tx.update(orgBilling).set({ planCheckedAt: new Date() }).where(eq(orgBilling.orgId, orgId));
    });
  }

  async getPlanCheckGateSummary(): Promise<{ hasOpenDisputes: boolean; nextPlanDueAt: number | null }> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.plan_check', 'on', true)`);
      const [row] = await tx
        .select({
          hasOpenDisputes: sql<boolean>`COALESCE(BOOL_OR(${orgBilling.openDisputes} <> '{}'), false)`,
          nextPlanDueAtMs: sql<string | null>`MIN(
            CASE
              WHEN ${orgBilling.planCheckedAt} IS NULL THEN FLOOR(EXTRACT(EPOCH FROM (${orgBilling.updatedAt} + INTERVAL '1 hour')) * 1000)
              WHEN ${orgBilling.status} NOT IN ('canceled', 'incomplete_expired') OR ${orgBilling.planCheckedAt} < ${orgBilling.updatedAt}
                THEN FLOOR(EXTRACT(EPOCH FROM GREATEST(${orgBilling.planCheckedAt} + INTERVAL '1 day', ${orgBilling.updatedAt} + INTERVAL '1 hour')) * 1000)
              ELSE NULL
            END
          )::text`,
        })
        .from(orgBilling);
      const n = row?.nextPlanDueAtMs !== null && row?.nextPlanDueAtMs !== undefined ? Number(row.nextPlanDueAtMs) : Number.NaN;
      return {
        hasOpenDisputes: Boolean(row?.hasOpenDisputes),
        nextPlanDueAt: Number.isFinite(n) ? n : null,
      };
    });
  }

  async getPlanMailGateSummary(now = new Date()): Promise<{ planMailPending: boolean; nextMailDueAt: number | null }> {
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const keepSinceIso = new Date(nowMs - PLAN_MAIL_KEEP_MS).toISOString();
    // Single transaction with batched active-org queries (no N+1 tenant transactions; closed/removing workspaces excluded).
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.plan_mail', 'on', true)`);
      await tx.execute(sql`SELECT set_config('app.plan_check', 'on', true)`);
      await tx.execute(sql`SELECT set_config('app.billing_gate_summary', '1', true)`);
      const [unsentRow] = await tx
        .select({ id: planMail.id })
        .from(planMail)
        .innerJoin(organisations, eq(organisations.id, planMail.orgId))
        .where(
          and(
            isNull(planMail.sentAt),
            gt(planMail.createdAt, new Date(keepSinceIso)),
            eq(organisations.status, "active"),
            isNull(organisations.closedAt),
          ),
        )
        .limit(1);
      const [aggRow] = await tx
        .select({
          hasDue: sql<boolean>`COALESCE(BOOL_OR(
            (
              ${orgBilling.status} = 'trialing'
              AND NOT ${orgBilling.cancelAtPeriodEnd}
              AND ${orgBilling.trialEnd} IS NOT NULL
              AND ${orgBilling.trialEnd} > ${nowIso}::timestamptz
              AND ${orgBilling.trialEnd} - INTERVAL '3 days' <= ${nowIso}::timestamptz
              AND NOT EXISTS (
                SELECT 1 FROM plan_mail pm
                WHERE pm.org_id = ${orgBilling.orgId}
                  AND pm.key = 'charge_soon:' || ${orgBilling.stripeSubscriptionId}
              )
            )
            OR (
              ${orgBilling.status} = 'past_due'
              AND NOT EXISTS (
                SELECT 1 FROM plan_mail pm
                WHERE pm.org_id = ${orgBilling.orgId}
                  AND pm.key = 'read_only_soon:' || ${orgBilling.stripeSubscriptionId} || ':' || to_char(${orgBilling.currentPeriodEnd} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              )
              AND (
                SELECT MAX(pm.created_at) FROM plan_mail pm
                WHERE pm.org_id = ${orgBilling.orgId} AND pm.kind = 'payment_failed'
              ) + INTERVAL '5 days' <= ${nowIso}::timestamptz
              AND ${nowIso}::timestamptz < (
                SELECT MAX(pm.created_at) FROM plan_mail pm
                WHERE pm.org_id = ${orgBilling.orgId} AND pm.kind = 'payment_failed'
              ) + INTERVAL '7 days'
            )
          ), false)`,
          nextMailDueAtMs: sql<string | null>`MIN(
            CASE
              WHEN ${orgBilling.status} = 'trialing'
                AND NOT ${orgBilling.cancelAtPeriodEnd}
                AND ${orgBilling.trialEnd} IS NOT NULL
                AND ${orgBilling.trialEnd} - INTERVAL '3 days' > ${nowIso}::timestamptz
                THEN FLOOR(EXTRACT(EPOCH FROM (${orgBilling.trialEnd} - INTERVAL '3 days')) * 1000)
              WHEN ${orgBilling.status} = 'past_due'
                AND NOT EXISTS (
                  SELECT 1 FROM plan_mail pm
                  WHERE pm.org_id = ${orgBilling.orgId}
                    AND pm.key = 'read_only_soon:' || ${orgBilling.stripeSubscriptionId} || ':' || to_char(${orgBilling.currentPeriodEnd} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                )
                AND (
                  SELECT MAX(pm.created_at) FROM plan_mail pm
                  WHERE pm.org_id = ${orgBilling.orgId} AND pm.kind = 'payment_failed'
                ) + INTERVAL '5 days' > ${nowIso}::timestamptz
                THEN FLOOR(EXTRACT(EPOCH FROM ((
                  SELECT MAX(pm.created_at) FROM plan_mail pm
                  WHERE pm.org_id = ${orgBilling.orgId} AND pm.kind = 'payment_failed'
                ) + INTERVAL '5 days')) * 1000)
              ELSE NULL
            END
          )::text`,
        })
        .from(orgBilling)
        .innerJoin(organisations, eq(organisations.id, orgBilling.orgId))
        .where(and(eq(organisations.status, "active"), isNull(organisations.closedAt)));
      const nextNum = aggRow?.nextMailDueAtMs !== null && aggRow?.nextMailDueAtMs !== undefined ? Number(aggRow.nextMailDueAtMs) : Number.NaN;
      return {
        planMailPending: Boolean(unsentRow) || Boolean(aggRow?.hasDue),
        nextMailDueAt: Number.isFinite(nextNum) ? nextNum : null,
      };
    });
  }

  async listReadOnlyKeepDue(): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      // With no workspace set, the tenant rule shows no row. The rule of migration 0028 shows this step the
      // plans that have ended or whose 90 days run, and no other. Of those, only the ones with something to do.
      await tx.execute(sql`SELECT set_config('app.read_only_keep', 'on', true)`);
      const ended = sql`${orgBilling.status} IN ('canceled', 'unpaid', 'paused') AND ${orgBilling.openDisputes} = '{}'`;
      const since = orgBilling.readOnlySince;
      const rows = await tx
        .select({ orgId: orgBilling.orgId })
        .from(orgBilling)
        .where(
          sql`(${since} IS NULL AND ${ended})
            OR (${since} IS NOT NULL AND (
              NOT (${ended})
              OR ${orgBilling.readOnlySubscriptionId} IS DISTINCT FROM ${orgBilling.stripeSubscriptionId}
              OR (${orgBilling.readOnlyFirstMailAt} IS NULL AND ${since} <= now() - make_interval(days => ${READ_ONLY_FIRST_MAIL_DAY}::int))
              OR (${orgBilling.readOnlyLastMailAt} IS NULL AND ${orgBilling.readOnlyFirstMailAt} IS NOT NULL AND ${since} <= now() - make_interval(days => ${READ_ONLY_LAST_MAIL_DAY}::int))
              OR (${orgBilling.readOnlyLastMailAt} <= now() - make_interval(days => ${READ_ONLY_NOTICE_DAYS}::int) AND ${since} <= now() - make_interval(days => ${READ_ONLY_KEEP_DAYS}::int))
            ))`,
        )
        .orderBy(sql`${orgBilling.readOnlyCheckedAt} ASC NULLS FIRST`, sql`${since} ASC NULLS LAST`, orgBilling.orgId)
        .limit(5000);
      return rows.map((r) => r.orgId);
    });
  }

  async stepReadOnlyKeep(orgId: string, now = Date.now()): Promise<ReadOnlyKeepStep | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The lock makes two runs, a message from Stripe, and an Owner's delete or restore go one after the other.
      const [org] = await tx.select({ name: organisations.name, status: organisations.status }).from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
      // Looked at now, so the next run takes the others first.
      if (org) await tx.update(orgBilling).set({ readOnlyCheckedAt: new Date(now) }).where(eq(orgBilling.orgId, orgId));
      if (!org || org.status !== "active") return null;
      const [row] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
      if (!row) return null;
      const [houseRow] = await tx.select().from(orgHousePlan).where(eq(orgHousePlan.orgId, orgId)).limit(1);
      const house = houseRow && !houseRow.endedAt ? { plan: houseRow.plan as HousePlan["plan"], brandLimit: houseRow.brandLimit } : null;
      const clock: ReadOnlyClock = {
        since: row.readOnlySince?.toISOString() ?? null,
        subscriptionId: row.readOnlySubscriptionId,
        firstMailAt: row.readOnlyFirstMailAt?.toISOString() ?? null,
        lastMailAt: row.readOnlyLastMailAt?.toISOString() ?? null,
      };
      const act = readOnlyKeepAct(billingRecord(row), house, clock, now);
      const at = new Date(now);
      const none = { readOnlySince: null, readOnlySubscriptionId: null, readOnlyFirstMailAt: null, readOnlyLastMailAt: null };
      const set = (values: Partial<typeof orgBilling.$inferInsert>) => tx.update(orgBilling).set(values).where(eq(orgBilling.orgId, orgId));
      if (act === "clear") await set(none);
      if (act === "start") await set({ ...none, readOnlySince: at, readOnlySubscriptionId: row.stripeSubscriptionId });
      if (act === "first_mail" || act === "last_mail") {
        const [owner] = await tx
          .select({ email: orgMemberships.email })
          .from(orgMemberships)
          .where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.role, "owner"), eq(orgMemberships.status, "active")))
          .limit(1);
        if (!owner) return null;
        const which = act === "first_mail" ? "first" : "last";
        await set(which === "first" ? { readOnlyFirstMailAt: at } : { readOnlyLastMailAt: at });
        return { kind: "mail", mail: { to: owner.email, workspaceName: org.name, which, deleteOn: readOnlyDeleteDay(clock.since!, which, now) } };
      }
      if (act === "delete") {
        // As an Owner's delete: closed and kept 30 days, its keys gone. No person is named. A restored workspace gets new days.
        await tx.update(organisations).set({ status: "closed", closedAt: at, closedBy: null }).where(eq(organisations.id, orgId));
        await tx.delete(providerCredentials).where(eq(providerCredentials.orgId, orgId));
        await set(none);
        await insertAudit(tx, { orgId, action: "org.close", targetType: "organisation", targetId: orgId, outcome: "ok", metadata: { reason: "plan_ended" } });
        return { kind: "deleted" };
      }
      return null;
    });
  }

  async releaseReadOnlyMail(orgId: string, which: "first" | "last"): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await tx.update(orgBilling).set(which === "first" ? { readOnlyFirstMailAt: null } : { readOnlyLastMailAt: null }).where(eq(orgBilling.orgId, orgId));
    });
  }

  async hadHousePlan(orgId: string): Promise<boolean> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx.select({ orgId: orgHousePlan.orgId }).from(orgHousePlan).where(eq(orgHousePlan.orgId, orgId)).limit(1);
      return Boolean(row);
    });
  }

  async withOrgBillingLock<T>(
    orgId: string,
    fn: (state: { billing: OrgBillingRecord | null; setup: OrgBillingSetup | null; house: HousePlan | null; hadHouse: boolean }) => Promise<{ answer: T; setup?: OrgBillingSetup; billing?: OrgBillingInput }>,
    mails?: (before: OrgBillingRecord | null, after: OrgBillingInput) => PlanMailDraft[],
  ): Promise<T | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // The same lock as Stripe's messages take: a purchase and a message about one workspace run one after the other.
      const [org] = await tx.select({ status: organisations.status }).from(organisations).where(eq(organisations.id, orgId)).limit(1).for("update");
      if (org?.status !== "active") return null;
      const [billing] = await tx.select().from(orgBilling).where(eq(orgBilling.orgId, orgId)).limit(1);
      const [setup] = await tx.select().from(orgBillingSetup).where(eq(orgBillingSetup.orgId, orgId)).limit(1);
      // The owner's script takes the same lock, so the free plan cannot arrive in the middle of a purchase.
      const [house] = await tx.select().from(orgHousePlan).where(eq(orgHousePlan.orgId, orgId)).limit(1);
      const out = await fn({
        house: house && !house.endedAt ? { plan: house.plan as HousePlan["plan"], brandLimit: house.brandLimit } : null,
        hadHouse: Boolean(house),
        billing: billing ? billingRecord(billing) : null,
        setup: setup
          ? {
              stripeCustomerId: setup.stripeCustomerId,
              checkoutSessionId: setup.checkoutSessionId,
              checkoutExpiresAt: setup.checkoutExpiresAt ? setup.checkoutExpiresAt.toISOString() : null,
            }
          : null,
      });
      if (out.setup) {
        const values = {
          stripeCustomerId: out.setup.stripeCustomerId,
          checkoutSessionId: out.setup.checkoutSessionId,
          checkoutExpiresAt: out.setup.checkoutExpiresAt ? new Date(out.setup.checkoutExpiresAt) : null,
          updatedAt: new Date(),
        };
        await tx.insert(orgBillingSetup).values({ orgId, ...values }).onConflictDoUpdate({ target: orgBillingSetup.orgId, set: values });
      }
      if (out.billing) {
        const values = billingValues(out.billing);
        const owed = mails?.(billing ? billingRecord(billing) : null, out.billing) ?? [];
        if (owed.length) await tx.insert(planMail).values(owed.map((m) => ({ orgId, kind: m.kind, key: m.key, facts: m.facts }))).onConflictDoNothing();
        await tx.insert(orgBilling).values({ orgId, ...values }).onConflictDoUpdate({ target: orgBilling.orgId, set: values });
      }
      return out.answer;
    });
  }

  private async orgIsOpen(tx: Tx, orgId: string): Promise<boolean> {
    const [org] = await tx.select({ status: organisations.status }).from(organisations).where(eq(organisations.id, orgId)).limit(1);
    return org?.status === "active";
  }

  async closeOrg(
    orgId: string,
    actorSub: string,
    confirmSlug: string,
    plan?: OrgPlanStep<{ refuse?: string; setup?: OrgBillingSetup }>,
  ): Promise<{ ok: true; removeAfter: string } | { ok: false; reason: string }> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const org = await this.orgForOwner(tx, orgId, actorSub, "active");
      if (typeof org === "string") return { ok: false, reason: org };
      if (org.slug !== confirmSlug) return { ok: false, reason: "confirmSlug does not match organisation slug." };
      const step = plan ? await plan(await this.planState(tx, orgId)) : null;
      if (step?.setup) {
        const values = {
          stripeCustomerId: step.setup.stripeCustomerId,
          checkoutSessionId: step.setup.checkoutSessionId,
          checkoutExpiresAt: step.setup.checkoutExpiresAt ? new Date(step.setup.checkoutExpiresAt) : null,
          updatedAt: new Date(),
        };
        await tx.insert(orgBillingSetup).values({ orgId, ...values }).onConflictDoUpdate({ target: orgBillingSetup.orgId, set: values });
      }
      if (step?.refuse) return { ok: false, reason: step.refuse };
      const closedAt = new Date();
      await tx.update(organisations).set({ status: "closed", closedAt, closedBy: actorSub }).where(eq(organisations.id, orgId));
      // A restored workspace gets new days.
      await tx.update(orgBilling).set({ readOnlySince: null, readOnlySubscriptionId: null, readOnlyFirstMailAt: null, readOnlyLastMailAt: null }).where(eq(orgBilling.orgId, orgId));
      // A key for a workspace nobody can open is only a risk. A restored workspace asks for its keys again.
      await tx.delete(providerCredentials).where(eq(providerCredentials.orgId, orgId));
      await insertAudit(tx, { orgId, action: "org.close", targetType: "organisation", targetId: orgId, outcome: "ok", metadata: { actorSub } });
      return { ok: true, removeAfter: new Date(closedAt.getTime() + ORG_KEEP_MS).toISOString() };
    });
  }

  async listClosedOrgs(userSub: string): Promise<ClosedOrgRecord[]> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      const rows = await tx
        .select({ id: organisations.id, name: organisations.name, slug: organisations.slug, closedAt: organisations.closedAt })
        .from(orgMemberships)
        .innerJoin(organisations, eq(organisations.id, orgMemberships.orgId))
        .where(
          and(
            eq(orgMemberships.userSub, userSub),
            eq(orgMemberships.status, "active"),
            eq(orgMemberships.role, "owner"),
            eq(organisations.status, "closed"),
          ),
        );
      return rows.flatMap((r) =>
        r.closedAt
          ? [{ id: r.id, name: r.name, slug: r.slug, closedAt: r.closedAt.toISOString(), removeAfter: new Date(r.closedAt.getTime() + ORG_KEEP_MS).toISOString() }]
          : [],
      );
    });
  }

  async restoreOrg(orgId: string, actorSub: string, plan?: OrgPlanStep<OrgBillingInput | null>): Promise<boolean> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const org = await this.orgForOwner(tx, orgId, actorSub, "closed");
      if (typeof org === "string") return false;
      // Inside its 30 days, by the database's clock: only then is Stripe asked about the plan.
      const [inTime] = await tx
        .select({ id: organisations.id })
        .from(organisations)
        .where(and(eq(organisations.id, orgId), sql`${organisations.closedAt} > now() - make_interval(days => ${ORG_KEEP_DAYS}::int)`))
        .limit(1);
      if (!inTime) return false;
      const billing = plan ? await plan(await this.planState(tx, orgId)) : null;
      if (billing) {
        const values = billingValues(billing);
        await tx.insert(orgBilling).values({ orgId, ...values }).onConflictDoUpdate({ target: orgBilling.orgId, set: values });
      }
      // After its 30 days a workspace belongs to the daily removal, which may have taken its files already.
      // The database's own clock decides, the same clock the removal reads.
      const opened = await tx
        .update(organisations)
        .set({ status: "active", closedAt: null, closedBy: null })
        .where(and(eq(organisations.id, orgId), sql`${organisations.closedAt} > now() - make_interval(days => ${ORG_KEEP_DAYS}::int)`))
        .returning({ id: organisations.id });
      if (opened.length === 0) return false;
      await insertAudit(tx, { orgId, action: "org.restore", targetType: "organisation", targetId: orgId, outcome: "ok", metadata: { actorSub } });
      return true;
    });
  }

  private removalDue() {
    return or(
      eq(organisations.status, "removing"),
      and(eq(organisations.status, "closed"), sql`${organisations.closedAt} < now() - make_interval(days => ${ORG_KEEP_DAYS}::int)`),
    );
  }

  async listOrgsPastKeep(): Promise<string[]> {
    return this.db.transaction(async (tx) => {
      // Migration 0038 permits this read only for workspaces due for removal.
      await tx.execute(sql`SELECT set_config('app.org_purge', 'on', true)`);
      const rows = await tx
        .select({ id: organisations.id })
        .from(organisations)
        .where(this.removalDue())
        .limit(50);
      return rows.map((r) => r.id);
    });
  }

  /** Runs the plan step under the lock of a workspace due for removal. False: no such workspace. */
  private async expiredOrgPlan(tx: Tx, orgId: string, plan: OrgPlanStep<void>): Promise<boolean> {
    // Under the workspace's lock, so a message of Stripe cannot change the plan between the read and the call.
    const [due] = await tx
      .select({ id: organisations.id })
      .from(organisations)
      .where(and(eq(organisations.id, orgId), this.removalDue()))
      .limit(1)
      .for("update");
    if (!due) return false;
    await plan(await this.planState(tx, orgId));
    return true;
  }

  async endExpiredOrgPlan(orgId: string, plan: OrgPlanStep<void>): Promise<boolean> {
    return withTenantTx(this.db, orgId, (tx) => this.expiredOrgPlan(tx, orgId, plan));
  }

  async removeExpiredOrg(orgId: string, plan?: OrgPlanStep<void>): Promise<boolean> {
    return withTenantTx(this.db, orgId, async (tx) => {
      if (plan && !(await this.expiredOrgPlan(tx, orgId, plan))) return false;
      // The check and the removal are one statement: a workspace restored a moment ago stays.
      const gone = await tx
        .delete(organisations)
        .where(and(eq(organisations.id, orgId), this.removalDue()))
        .returning({ id: organisations.id });
      return gone.length > 0;
    });
  }

  async deleteItem(orgId: string, actorSub: string, kind: DeletableKind, itemId: string): Promise<DeleteItemResult> {
    return withTenantTx(this.db, orgId, async (tx): Promise<DeleteItemResult> => {
      // A row with a bin_id is shown to no query. This step must see the rows it marks: see 0017_item_recovery.sql.
      await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      let label: string;
      if (kind === "creative") {
        const [ad] = await tx
          .select({ title: creativeBatches.title })
          .from(creatives)
          .innerJoin(creativeBatches, and(eq(creativeBatches.id, creatives.batchId), isNull(creativeBatches.binId)))
          .where(and(eq(creatives.orgId, orgId), eq(creatives.id, itemId), isNull(creatives.binId)))
          .limit(1);
        if (!ad) return { ok: false, reason: "not_found" };
        label = ad.title;
      } else {
        const table = kind === "brand" ? brands : brandProducts;
        const [item] = await tx
          .select({ name: table.name })
          .from(table)
          .where(and(eq(table.orgId, orgId), eq(table.id, itemId), isNull(table.binId)))
          .limit(1)
          .for("no key update");
        if (!item) return { ok: false, reason: "not_found" };
        label = item.name;
      }
      // The briefs that go with the item. An ad takes no brief with it.
      const owner = kind === "brand" ? creativeBatches.brandId : creativeBatches.productId;
      const itsBatches = tx
        .select({ id: creativeBatches.id })
        .from(creativeBatches)
        .where(and(eq(creativeBatches.orgId, orgId), eq(owner, itemId), isNull(creativeBatches.binId)));
      const itsAds = and(
        eq(creatives.orgId, orgId),
        isNull(creatives.binId),
        kind === "creative" ? eq(creatives.id, itemId) : inArray(creatives.batchId, itsBatches),
      );
      // Each insert under a brand, product or brief first locks that parent FOR SHARE. So these locks wait for
      // an insert that is under way, and a later insert finds its parent deleted. Each statement below then
      // sees every row that was committed before it. NO KEY UPDATE, not UPDATE: the foreign-key check of such
      // an insert passes it, so an insert that holds one parent never waits here for another (no deadlock).
      if (kind === "brand") {
        await tx
          .select({ id: brandProducts.id })
          .from(brandProducts)
          .where(and(eq(brandProducts.orgId, orgId), eq(brandProducts.brandId, itemId), isNull(brandProducts.binId)))
          .for("no key update");
      }
      if (kind !== "creative") {
        await tx
          .select({ id: creativeBatches.id })
          .from(creativeBatches)
          .where(and(eq(creativeBatches.orgId, orgId), eq(owner, itemId), isNull(creativeBatches.binId)))
          .for("no key update");
      }
      // The row lock makes a render request for one of these ads wait, so it finds the ad deleted.
      await tx.select({ id: creatives.id }).from(creatives).where(itsAds).for("no key update");

      const [bin] = await tx.insert(deletedItems).values({ orgId, kind, itemId, label, deletedBy: actorSub }).returning();
      if (!bin) throw new Error("Failed to record the deleted item.");
      const binId = bin.id;
      const mark = { binId };
      // Run sequentially: RDS Data API rejects concurrent statements on one transaction.
      // The ads and their points first, while the briefs can still be told from the briefs of an earlier delete.
      // Marked by the rule, not by the ids locked above: a final made while this delete waited is taken too.
      const ads = await tx
        .update(creatives)
        .set(mark)
        .where(itsAds)
        .returning({ id: creatives.id, productionState: creatives.productionState, updatedAt: creatives.updatedAt });
      // An image under way would arrive for nothing. Nothing of this delete is kept.
      if (ads.some((ad) => renderIsRunning(ad.productionState, ad.updatedAt))) throw new ItemBusyError();
      const adIds = ads.map((ad) => ad.id);
      if (adIds.length > 0) {
        await tx
          .update(changeRequests)
          .set(mark)
          .where(and(eq(changeRequests.orgId, orgId), inArray(changeRequests.creativeId, adIds), isNull(changeRequests.binId)));
      }
      if (kind !== "creative") {
        await tx.update(shareLinks).set(mark).where(and(eq(shareLinks.orgId, orgId), inArray(shareLinks.batchId, itsBatches), isNull(shareLinks.binId)));
        await tx
          .update(exportRequests)
          .set(mark)
          .where(and(eq(exportRequests.orgId, orgId), inArray(exportRequests.batchId, itsBatches), isNull(exportRequests.binId)));
        await tx.update(creativeBatches).set(mark).where(and(eq(creativeBatches.orgId, orgId), eq(owner, itemId), isNull(creativeBatches.binId)));
        await tx
          .update(campaigns)
          .set(mark)
          .where(and(eq(campaigns.orgId, orgId), eq(kind === "brand" ? campaigns.brandId : campaigns.productId, itemId), isNull(campaigns.binId)));
        const refs = await tx
          .update(visualReferences)
          .set(mark)
          .where(
            and(
              eq(visualReferences.orgId, orgId),
              eq(kind === "brand" ? visualReferences.brandId : visualReferences.productId, itemId),
              isNull(visualReferences.binId),
            ),
          )
          .returning({ id: visualReferences.id });
        const facts = await tx
          .update(brandFacts)
          .set(mark)
          .where(and(eq(brandFacts.orgId, orgId), eq(kind === "brand" ? brandFacts.brandId : brandFacts.productId, itemId), isNull(brandFacts.binId)))
          .returning({ id: brandFacts.id });
        const products = await tx
          .update(brandProducts)
          .set(mark)
          .where(and(eq(brandProducts.orgId, orgId), eq(kind === "brand" ? brandProducts.brandId : brandProducts.id, itemId), isNull(brandProducts.binId)))
          .returning({ id: brandProducts.id });
        if (kind === "brand") {
          await tx.update(brands).set(mark).where(and(eq(brands.orgId, orgId), eq(brands.id, itemId)));
          await tx.delete(memberBrandAccess).where(and(eq(memberBrandAccess.orgId, orgId), eq(memberBrandAccess.brandId, itemId)));
        }
        const gone: Array<typeof searchOutbox.$inferInsert> = [
          ...(kind === "brand" ? [{ entityType: "brand", entityId: itemId }] : []),
          ...products.map((r) => ({ entityType: "product", entityId: r.id })),
          ...facts.map((r) => ({ entityType: "fact", entityId: r.id })),
          ...refs.map((r) => ({ entityType: "visual_reference", entityId: r.id })),
        ].map((entry) => ({ ...entry, orgId, operation: "delete", payload: {} }));
        if (gone.length > 0) await tx.insert(searchOutbox).values(gone);
      }
      await insertAudit(tx, {
        orgId,
        action: `${kind}.delete`,
        targetType: kind,
        targetId: itemId,
        outcome: "ok",
        metadata: { actorSub },
      });
      return { ok: true, deleted: deletedItemRecord(bin) };
    }).catch((err: unknown) => {
      if (err instanceof ItemBusyError) return { ok: false, reason: "busy" } satisfies DeleteItemResult;
      throw err;
    });
  }

  async listDeletedItems(orgId: string, selection?: string[]): Promise<DeletedItemRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // A Member can restore only individual ads whose parent brief is still visible.
      if (selection) await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      const visible = selection ? and(eq(deletedItems.kind, "creative"), inArray(deletedItems.id,
        tx.select({ id: creatives.binId }).from(creatives).where(and(eq(creatives.orgId, orgId),
          inArray(creatives.batchId, this.selectedBatches(tx, orgId, selection)))))) : undefined;
      const rows = await tx
        .select()
        .from(deletedItems)
        .where(and(eq(deletedItems.orgId, orgId), visible, sql`${deletedItems.deletedAt} > now() - make_interval(days => ${ORG_KEEP_DAYS}::int)`))
        .orderBy(desc(deletedItems.deletedAt))
        .limit(DELETED_LIST_MAX + 1);
      return rows.map(deletedItemRecord);
    });
  }

  async restoreItem(
    orgId: string,
    actorSub: string,
    deletedId: string,
    mayRestore: (kind: DeletableKind) => boolean,
  ): Promise<RestoreItemResult> {
    return withTenantTx(this.db, orgId, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      const entry = and(
        eq(deletedItems.orgId, orgId),
        eq(deletedItems.id, deletedId),
        sql`${deletedItems.deletedAt} > now() - make_interval(days => ${ORG_KEEP_DAYS}::int)`,
      );
      // A plain read for the role rule: a refused person never locks or rewrites the entry.
      const [asked] = await tx.select({ kind: deletedItems.kind }).from(deletedItems).where(entry).limit(1);
      if (!asked) return { ok: false, reason: "not_found" };
      if (!mayRestore(asked.kind as DeletableKind)) return { ok: false, reason: "forbidden" };
      // A brand that comes back counts against the plan. The workspace's row is locked first, before the entry
      // is taken. One entry of the kind "brand" holds one brand.
      if (asked.kind === "brand") {
        const room = await this.brandRoom(tx, orgId);
        // A paused brand comes back paused and takes no room.
        const [gone] = await tx.select({ pausedAt: brands.pausedAt }).from(brands).where(and(eq(brands.orgId, orgId), eq(brands.binId, deletedId))).limit(1);
        if (room.limit !== null && !gone?.pausedAt && room.used + 1 > room.limit) return { ok: false, reason: "brand_limit", limit: room.limit };
      }
      // The entry goes first, in one statement with the 30-day check: of two restores at once, one finds no
      // entry, and an item past its 30 days stays with the daily removal. A refusal below puts it back.
      const [bin] = await tx.delete(deletedItems).where(entry).returning();
      if (!bin) return { ok: false, reason: "not_found" };
      const refuse = async (reason: "parent_deleted" | "final_exists"): Promise<RestoreItemResult> => {
        await tx.insert(deletedItems).values(bin);
        return { ok: false, reason };
      };
      if (bin.kind === "product") {
        const [parent] = await tx
          .select({ id: brands.id })
          .from(brandProducts)
          .innerJoin(brands, and(eq(brands.id, brandProducts.brandId), isNull(brands.binId)))
          .where(and(eq(brandProducts.orgId, orgId), eq(brandProducts.id, bin.itemId)))
          .limit(1);
        if (!parent) return refuse("parent_deleted");
      }
      if (bin.kind === "creative") {
        const [ad] = await tx
          .select({ stage: creatives.stage, sourceDraftId: creatives.sourceDraftId, sourceRound: creatives.sourceRound })
          .from(creatives)
          .innerJoin(creativeBatches, and(eq(creativeBatches.id, creatives.batchId), isNull(creativeBatches.binId)))
          .where(and(eq(creatives.orgId, orgId), eq(creatives.id, bin.itemId)))
          .limit(1);
        if (!ad) return refuse("parent_deleted");
        // A final made anew from the same image of the draft took its place.
        if (ad.stage === "final" && ad.sourceDraftId && ad.sourceRound !== null) {
          const finals = await tx
            .select({ id: creatives.id })
            .from(creatives)
            .where(
              and(
                eq(creatives.orgId, orgId),
                eq(creatives.stage, "final"),
                eq(creatives.sourceDraftId, ad.sourceDraftId),
                eq(creatives.sourceRound, ad.sourceRound),
                isNull(creatives.binId),
              ),
            )
            .limit(1);
          if (finals.length > 0) return refuse("final_exists");
        }
      }
      const back = { binId: null };
      // Run sequentially: RDS Data API rejects concurrent statements on one transaction.
      const brandRows = await tx.update(brands).set(back).where(and(eq(brands.orgId, orgId), eq(brands.binId, deletedId))).returning();
      const productRows = await tx.update(brandProducts).set(back).where(and(eq(brandProducts.orgId, orgId), eq(brandProducts.binId, deletedId))).returning();
      const factRows = await tx.update(brandFacts).set(back).where(and(eq(brandFacts.orgId, orgId), eq(brandFacts.binId, deletedId))).returning();
      const refRows = await tx.update(visualReferences).set(back).where(and(eq(visualReferences.orgId, orgId), eq(visualReferences.binId, deletedId))).returning();
      await tx.update(campaigns).set(back).where(and(eq(campaigns.orgId, orgId), eq(campaigns.binId, deletedId)));
      await tx.update(creativeBatches).set(back).where(and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.binId, deletedId)));
      await tx.update(creatives).set(back).where(and(eq(creatives.orgId, orgId), eq(creatives.binId, deletedId)));
      await tx.update(changeRequests).set(back).where(and(eq(changeRequests.orgId, orgId), eq(changeRequests.binId, deletedId)));
      await tx.update(shareLinks).set(back).where(and(eq(shareLinks.orgId, orgId), eq(shareLinks.binId, deletedId)));
      await tx.update(exportRequests).set(back).where(and(eq(exportRequests.orgId, orgId), eq(exportRequests.binId, deletedId)));
      const found: Array<typeof searchOutbox.$inferInsert> = [
        ...brandRows.map((b) => ({ entityType: "brand", entityId: b.id, payload: brandSearchPayload(b) })),
        ...productRows.map((p) => ({ entityType: "product", entityId: p.id, payload: productSearchPayload(p) })),
        ...factRows.map((f) => ({ entityType: "fact", entityId: f.id, payload: factSearchPayload(f) })),
        ...refRows
          .filter((r) => r.status === "verified")
          .map((r) => ({
            entityType: "visual_reference",
            entityId: r.id,
            payload: visualRefSearchPayload({ ...r, kind: r.kind as VisualReferenceKind, status: r.status as VisualReferenceStatus }),
          })),
      ].map((entry) => ({ ...entry, orgId, operation: "upsert" }));
      if (found.length > 0) await tx.insert(searchOutbox).values(found);
      await insertAudit(tx, {
        orgId,
        action: `${bin.kind}.restore`,
        targetType: bin.kind,
        targetId: bin.itemId,
        outcome: "ok",
        metadata: { actorSub },
      });
      return { ok: true, restored: deletedItemRecord(bin) };
    });
  }

  async listDeletedItemsPastKeep(): Promise<Array<{ orgId: string; deletedId: string }>> {
    return this.db.transaction(async (tx) => {
      // With no workspace set, the tenant rule shows no row. The rule of migration 0017 shows this step the
      // entries older than 30 days, and no other. Oldest first: an ad deleted before its brand goes before it.
      await tx.execute(sql`SELECT set_config('app.item_purge', 'on', true)`);
      const rows = await tx
        .select({ orgId: deletedItems.orgId, deletedId: deletedItems.id })
        .from(deletedItems)
        .where(sql`${deletedItems.deletedAt} < now() - make_interval(days => ${ORG_KEEP_DAYS}::int)`)
        .orderBy(asc(deletedItems.deletedAt))
        .limit(50);
      return rows;
    });
  }

  async collectDeletedItemMediaKeys(orgId: string, deletedId: string): Promise<string[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      // Run sequentially: RDS Data API rejects concurrent statements on one transaction.
      return mediaKeysOf({
        creatives: await tx
          .select({ mediaKey: creatives.mediaKey, previousMediaKey: creatives.previousMediaKey })
          .from(creatives)
          .where(and(eq(creatives.orgId, orgId), eq(creatives.binId, deletedId))),
        exports: await tx
          .select({ artifactKey: exportRequests.artifactKey })
          .from(exportRequests)
          .where(and(eq(exportRequests.orgId, orgId), eq(exportRequests.binId, deletedId))),
        visualRefs: await tx
          .select({ mediaKey: visualReferences.mediaKey })
          .from(visualReferences)
          .where(and(eq(visualReferences.orgId, orgId), eq(visualReferences.binId, deletedId))),
        changeRequests: await tx
          .select({ mediaKey: changeRequests.mediaKey })
          .from(changeRequests)
          .where(and(eq(changeRequests.orgId, orgId), eq(changeRequests.binId, deletedId))),
      });
    });
  }

  async removeExpiredDeletedItem(orgId: string, deletedId: string): Promise<boolean> {
    return withTenantTx(this.db, orgId, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.show_binned', 'on', true)`);
      // The check and the removal of the entry are one statement: an item restored a moment ago stays.
      const gone = await tx
        .delete(deletedItems)
        .where(
          and(
            eq(deletedItems.orgId, orgId),
            eq(deletedItems.id, deletedId),
            sql`${deletedItems.deletedAt} < now() - make_interval(days => ${ORG_KEEP_DAYS}::int)`,
          ),
        )
        .returning({ id: deletedItems.id });
      if (gone.length === 0) return false;
      // What hangs on a row goes before the row. Run sequentially: RDS Data API rejects concurrent statements.
      await tx.delete(changeRequests).where(and(eq(changeRequests.orgId, orgId), eq(changeRequests.binId, deletedId)));
      await tx.delete(shareLinks).where(and(eq(shareLinks.orgId, orgId), eq(shareLinks.binId, deletedId)));
      await tx.delete(exportRequests).where(and(eq(exportRequests.orgId, orgId), eq(exportRequests.binId, deletedId)));
      await tx.delete(creatives).where(and(eq(creatives.orgId, orgId), eq(creatives.binId, deletedId)));
      await tx.delete(creativeBatches).where(and(eq(creativeBatches.orgId, orgId), eq(creativeBatches.binId, deletedId)));
      await tx.delete(campaigns).where(and(eq(campaigns.orgId, orgId), eq(campaigns.binId, deletedId)));
      await tx.delete(visualReferences).where(and(eq(visualReferences.orgId, orgId), eq(visualReferences.binId, deletedId)));
      await tx.delete(brandFacts).where(and(eq(brandFacts.orgId, orgId), eq(brandFacts.binId, deletedId)));
      await tx.delete(brandProducts).where(and(eq(brandProducts.orgId, orgId), eq(brandProducts.binId, deletedId)));
      await tx.delete(brands).where(and(eq(brands.orgId, orgId), eq(brands.binId, deletedId)));
      return true;
    });
  }

  async listAuditEvents(orgId: string, limit = 50, beforeId?: string): Promise<AuditEventRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      // Compare in Postgres to keep microseconds. Events in one transaction share a timestamp.
      const older = beforeId
        ? sql`(${auditEvents.createdAt}, ${auditEvents.id}) < (
            SELECT created_at, id FROM audit_events WHERE org_id = ${orgId}::uuid AND id = ${beforeId}::uuid
          )`
        : undefined;
      const rows = await tx
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.orgId, orgId), older))
        .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
        .limit(limit);
      return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
    });
  }

  async recordSignIn(userSub: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.user_sub', ${userSub}, true)`);
      await this.auditInEachOrg(tx, userSub, "auth.sign_in");
    });
  }

  async recordResearchRequest(orgId: string, actorSub: string): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await insertAudit(tx, { orgId, action: "research.request", targetType: "provider", targetId: "parallel", outcome: "ok", metadata: { actorSub } });
    });
  }

  async recordExportDownload(orgId: string, exportId: string, asked: ExportRequester, outcome: ExportOutcome): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await insertAudit(tx, { orgId, action: "export.download", targetType: "export_request", targetId: exportId, outcome, metadata: asked });
    });
  }

  async listVisualReferences(orgId: string, brandId?: string, productId?: string, selection?: string[]): Promise<VisualReferenceRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const conds = [eq(visualReferences.orgId, orgId)];
      if (selection) conds.push(inArray(visualReferences.brandId, selection));
      if (brandId) conds.push(eq(visualReferences.brandId, brandId));
      if (productId) conds.push(eq(visualReferences.productId, productId));
      const rows = await tx
        .select()
        .from(visualReferences)
        .where(and(...conds))
        .orderBy(desc(visualReferences.createdAt));
      return rows.map((r) => ({
        ...r,
        kind: r.kind as VisualReferenceKind,
        status: r.status as VisualReferenceStatus,
        createdAt: r.createdAt.toISOString(),
      }));
    });
  }

  async getVisualReference(orgId: string, refId: string): Promise<VisualReferenceRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [r] = await tx
        .select()
        .from(visualReferences)
        .where(and(eq(visualReferences.orgId, orgId), eq(visualReferences.id, refId)))
        .limit(1);
      if (!r) return null;
      return {
        ...r,
        kind: r.kind as VisualReferenceKind,
        status: r.status as VisualReferenceStatus,
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  async createVisualReference(
    orgId: string,
    actorSub: string,
    input: CreateVisualReferenceInput,
  ): Promise<VisualReferenceRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [brand] = await tx
        .select({ id: brands.id })
        .from(brands)
        .where(and(eq(brands.orgId, orgId), eq(brands.id, input.brandId)))
        .limit(1)
        .for("share");
      if (!brand) return null;
      if (input.productId) {
        const [prod] = await tx
          .select({ id: brandProducts.id })
          .from(brandProducts)
          .where(
            and(
              eq(brandProducts.orgId, orgId),
              eq(brandProducts.brandId, input.brandId),
              eq(brandProducts.id, input.productId),
            ),
          )
          .limit(1)
        .for("share");
        if (!prod) return null;
      }
      const mediaKey = `obj/${randomUUID()}.${extForContentType(input.contentType)}`;
      const [row] = await tx
        .insert(visualReferences)
        .values({
          orgId,
          brandId: input.brandId,
          productId: input.productId ?? null,
          kind: input.kind,
          label: input.label,
          mediaKey,
          contentType: input.contentType,
          status: "pending_upload",
        })
        .returning();
      if (!row) throw new Error("Failed to insert visual reference.");
      await insertAudit(tx, {
        orgId,
        action: "visual_reference.create",
        targetType: "visual_reference",
        targetId: row.id,
        outcome: "ok",
        metadata: { actorSub, kind: row.kind },
      });
      return {
        ...row,
        kind: row.kind as VisualReferenceKind,
        status: row.status as VisualReferenceStatus,
        createdAt: row.createdAt.toISOString(),
      };
    });
  }

  async verifyVisualReference(
    orgId: string,
    actorSub: string,
    refId: string,
    meta: { width: number; height: number; aspectRatio: string; status: VisualReferenceStatus; mediaKey?: string },
  ): Promise<VisualReferenceRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx
        .update(visualReferences)
        .set({
          width: meta.width,
          height: meta.height,
          aspectRatio: meta.aspectRatio,
          status: meta.status,
          ...(meta.mediaKey ? { mediaKey: meta.mediaKey } : {}),
        })
        // Only an upload that waits for its check can be decided, and only once.
        .where(
          and(eq(visualReferences.orgId, orgId), eq(visualReferences.id, refId), eq(visualReferences.status, "pending_upload")),
        )
        .returning();
      if (!row) return null;
      const record: VisualReferenceRecord = {
        ...row,
        kind: row.kind as VisualReferenceKind,
        status: row.status as VisualReferenceStatus,
        createdAt: row.createdAt.toISOString(),
      };
      if (meta.status === "verified") {
        await tx.insert(searchOutbox).values({
          orgId,
          entityType: "visual_reference",
          entityId: row.id,
          operation: "upsert",
          payload: visualRefSearchPayload(record),
        });
      }
      await insertAudit(tx, {
        orgId,
        action: "visual_reference.verify",
        targetType: "visual_reference",
        targetId: row.id,
        outcome: meta.status === "verified" ? "ok" : "rejected",
        metadata: { actorSub, width: meta.width, height: meta.height },
      });
      return record;
    });
  }

  async deleteVisualReference(
    orgId: string,
    actorSub: string,
    refId: string,
  ): Promise<{ deleted: boolean; mediaKey: string | null }> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [row] = await tx
        .delete(visualReferences)
        .where(and(eq(visualReferences.orgId, orgId), eq(visualReferences.id, refId)))
        .returning();
      if (!row) return { deleted: false, mediaKey: null };
      await tx.insert(searchOutbox).values({
        orgId,
        entityType: "visual_reference",
        entityId: refId,
        operation: "delete",
        payload: {},
      });
      await insertAudit(tx, {
        orgId,
        action: "visual_reference.delete",
        targetType: "visual_reference",
        targetId: refId,
        outcome: "ok",
        metadata: { actorSub },
      });
      return { deleted: true, mediaKey: row.mediaKey };
    });
  }

  async getProductLockReference(orgId: string, productId: string): Promise<VisualReferenceRecord | null> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const [r] = await tx
        .select()
        .from(visualReferences)
        .where(
          and(
            eq(visualReferences.orgId, orgId),
            eq(visualReferences.productId, productId),
            eq(visualReferences.kind, "product_lock"),
            eq(visualReferences.status, "verified"),
          ),
        )
        .orderBy(desc(visualReferences.createdAt))
        .limit(1);
      if (!r) return null;
      return {
        ...r,
        kind: r.kind as VisualReferenceKind,
        status: r.status as VisualReferenceStatus,
        createdAt: r.createdAt.toISOString(),
      };
    });
  }

  async listPendingSearchOutbox(orgId: string, limit = 50): Promise<SearchOutboxRecord[]> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const rows = await tx
        .select()
        .from(searchOutbox)
        .where(and(eq(searchOutbox.orgId, orgId), inArray(searchOutbox.status, ["pending", "failed"])))
        .orderBy(asc(searchOutbox.createdAt))
        .limit(limit);
      return rows.map((r) => ({
        ...r,
        entityType: r.entityType as SearchEntityType,
        operation: r.operation as "upsert" | "delete",
        status: r.status as SearchOutboxRecord["status"],
        createdAt: r.createdAt.toISOString(),
        processedAt: r.processedAt ? r.processedAt.toISOString() : null,
      }));
    });
  }

  async markSearchOutboxStatus(
    orgId: string,
    outboxId: string,
    status: "indexed" | "failed" | "dead_letter",
    lastError: string | null = null,
  ): Promise<void> {
    await withTenantTx(this.db, orgId, async (tx) => {
      await tx
        .update(searchOutbox)
        .set({
          status,
          attempts: sql`${searchOutbox.attempts} + 1`,
          lastError,
          processedAt: status === "failed" ? null : new Date(),
        })
        .where(and(eq(searchOutbox.orgId, orgId), eq(searchOutbox.id, outboxId)));
    });
  }

  async reconcileSearchOutbox(orgId: string, actorSub: string): Promise<{ enqueued: number }> {
    return withTenantTx(this.db, orgId, async (tx) => {
      const brandRows = await tx.select().from(brands).where(eq(brands.orgId, orgId));
      const productRows = await tx.select().from(brandProducts).where(eq(brandProducts.orgId, orgId));
      const factRows = await tx.select().from(brandFacts).where(eq(brandFacts.orgId, orgId));
      const refRows = await tx
        .select()
        .from(visualReferences)
        .where(and(eq(visualReferences.orgId, orgId), eq(visualReferences.status, "verified")));

      const entries: Array<typeof searchOutbox.$inferInsert> = [
        ...brandRows.map((b) => ({
          orgId,
          entityType: "brand",
          entityId: b.id,
          operation: "upsert",
          payload: brandSearchPayload(b),
        })),
        ...productRows.map((p) => ({
          orgId,
          entityType: "product",
          entityId: p.id,
          operation: "upsert",
          payload: productSearchPayload(p),
        })),
        ...factRows.map((f) => ({
          orgId,
          entityType: "fact",
          entityId: f.id,
          operation: "upsert",
          payload: factSearchPayload(f),
        })),
        ...refRows.map((r) => ({
          orgId,
          entityType: "visual_reference",
          entityId: r.id,
          operation: "upsert",
          payload: visualRefSearchPayload({
            ...r,
            kind: r.kind as VisualReferenceKind,
            status: r.status as VisualReferenceStatus,
          }),
        })),
      ];
      if (entries.length > 0) {
        await tx.insert(searchOutbox).values(entries);
      }
      await insertAudit(tx, {
        orgId,
        action: "search.reconcile",
        targetType: "search_outbox",
        targetId: orgId,
        outcome: "ok",
        metadata: { actorSub, enqueued: entries.length },
      });
      return { enqueued: entries.length };
    });
  }

  async searchWorkspace(orgId: string, input: SearchQueryInput, selection?: string[]): Promise<SearchHit[]> {
    const cap = Math.min(200, Math.max(input.limit * 4, 50));
    const qPattern = `%${input.q.trim().replace(/[%_\\]/g, "\\$&")}%`;
    return withTenantTx(this.db, orgId, async (tx) => {
      const bRows = await tx
        .select()
        .from(brands)
        .where(
          and(
            eq(brands.orgId, orgId),
            selection ? inArray(brands.id, selection) : undefined,
            input.brandId ? eq(brands.id, input.brandId) : undefined,
            or(ilike(brands.name, qPattern), ilike(brands.slug, qPattern)),
          ),
        )
        .limit(cap);
      const pRows = await tx
        .select()
        .from(brandProducts)
        .where(
          and(
            eq(brandProducts.orgId, orgId),
            selection ? inArray(brandProducts.brandId, selection) : undefined,
            input.brandId ? eq(brandProducts.brandId, input.brandId) : undefined,
            or(ilike(brandProducts.name, qPattern), ilike(brandProducts.summary, qPattern)),
          ),
        )
        .limit(cap);
      const fRows = await tx
        .select()
        .from(brandFacts)
        .where(
          and(
            eq(brandFacts.orgId, orgId),
            selection ? inArray(brandFacts.brandId, selection) : undefined,
            input.brandId ? eq(brandFacts.brandId, input.brandId) : undefined,
            or(ilike(brandFacts.claim, qPattern), ilike(brandFacts.sourceQuote, qPattern)),
          ),
        )
        .limit(cap);
      const rRows = await tx
        .select()
        .from(visualReferences)
        .where(
          and(
            eq(visualReferences.orgId, orgId),
            eq(visualReferences.status, "verified"),
            selection ? inArray(visualReferences.brandId, selection) : undefined,
            input.brandId ? eq(visualReferences.brandId, input.brandId) : undefined,
            or(ilike(visualReferences.label, qPattern), ilike(visualReferences.kind, qPattern)),
          ),
        )
        .limit(cap);
      const docs: SearchHit[] = [
        ...bRows.map(brandHit),
        ...pRows.map(productHit),
        ...fRows.map(factHit),
        ...rRows.map((r) =>
          visualRefHit({
            ...r,
            kind: r.kind as VisualReferenceKind,
            status: r.status as VisualReferenceStatus,
          }),
        ),
      ];
      return filterHits(docs, input);
    });
  }
}
