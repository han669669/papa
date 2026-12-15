import type { CopyCase } from "@papa/domain";
import { boolean, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export const organisations = pgTable("organisations", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  planTier: text("plan_tier").notNull().default("byok"),
  status: text("status").notNull().default("active"),
  closedAt: timestamp("closed_at", { withTimezone: true }),
  closedBy: text("closed_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const accountDeletions = pgTable("account_deletions", {
  userSub: text("user_sub").primaryKey(),
  requestedAt: timestamp("requested_at", { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
});

export const orgMemberships = pgTable(
  "org_memberships",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    userSub: text("user_sub").notNull(),
    email: text("email").notNull(),
    role: text("role").notNull().default("member"),
    allBrands: boolean("all_brands").notNull().default(true),
    status: text("status").notNull().default("active"),
    /** Set when the person is removed or leaves. An invite made before this time cannot bring them back. */
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [unique().on(t.orgId, t.userSub)],
);

export const orgInvites = pgTable("org_invites", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role").notNull().default("member"),
  tokenHash: text("token_hash").notNull().unique(),
  status: text("status").notNull().default("pending"),
  invitedBy: text("invited_by").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
});

export const brands = pgTable("brands", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  fontFamily: text("font_family"),
  accentColour: text("accent_colour"),
  noLogo: boolean("no_logo").notNull().default(false),
  excludedPhrases: jsonb("excluded_phrases").$type<string[]>().notNull().default([]),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
  // Set while the brand is paused: the plan had room for fewer and the Owner kept others. See 0026_brand_pause.sql.
  pausedAt: timestamp("paused_at", { withTimezone: true }),
}, (t) => [uniqueIndex("uq_brands_org_id_id").on(t.orgId, t.id)]);

export const memberBrandAccess = pgTable("member_brand_access", {
  orgId: uuid("org_id").notNull(),
  userSub: text("user_sub").notNull(),
  brandId: uuid("brand_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  primaryKey({ columns: [t.orgId, t.userSub, t.brandId] }),
  index("member_brand_access_brand").on(t.orgId, t.brandId),
  foreignKey({ columns: [t.orgId, t.userSub], foreignColumns: [orgMemberships.orgId, orgMemberships.userSub] }).onDelete("cascade"),
  foreignKey({ columns: [t.orgId, t.brandId], foreignColumns: [brands.orgId, brands.id] }).onDelete("cascade"),
]);

export const brandProducts = pgTable("brand_products", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  brandId: uuid("brand_id").notNull(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  productUrl: text("product_url"),
  summary: text("summary").notNull().default(""),
  // The front label's printed lines, in reading order: see 0033_product_label_text.sql.
  labelText: text("label_text"),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  uniqueIndex("uq_brand_products_org_id_id").on(t.orgId, t.id),
  uniqueIndex("uq_brand_products_org_brand_id").on(t.orgId, t.brandId, t.id),
  foreignKey({
    name: "brand_products_org_brand_id_fk",
    columns: [t.orgId, t.brandId],
    foreignColumns: [brands.orgId, brands.id],
  }).onDelete("cascade"),
]);

export const brandFacts = pgTable("brand_facts", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  brandId: uuid("brand_id").notNull(),
  productId: uuid("product_id"),
  claim: text("claim").notNull(),
  sourceUrl: text("source_url"),
  sourceQuote: text("source_quote"),
  verified: boolean("verified").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  foreignKey({
    name: "brand_facts_org_brand_id_fk",
    columns: [t.orgId, t.brandId],
    foreignColumns: [brands.orgId, brands.id],
  }).onDelete("cascade"),
  // Drizzle cannot specify the column list. Migration 0042 clears only productId, never orgId.
  foreignKey({
    name: "brand_facts_org_product_id_fk",
    columns: [t.orgId, t.productId],
    foreignColumns: [brandProducts.orgId, brandProducts.id],
  }).onDelete("set null"),
]);

export const providerCredentials = pgTable(
  "provider_credentials",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => organisations.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    encryptedKeyB64: text("encrypted_key_b64").notNull(),
    encryptedDataKeyB64: text("encrypted_data_key_b64").notNull(),
    ivB64: text("iv_b64").notNull(),
    authTagB64: text("auth_tag_b64").notNull(),
    keyHint: text("key_hint").notNull(),
    status: text("status").notNull().default("active"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex("uq_provider_credentials_org_provider").on(t.orgId, t.provider)],
);

export const agentGrants = pgTable("agent_grants", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  clientIdUrl: text("client_id_url").notNull(),
  scopeMode: text("scope_mode").notNull().default("owner_equivalent"),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

export const auditEvents = pgTable("audit_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id").notNull(),
  outcome: text("outcome").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const campaigns = pgTable("campaigns", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  brandId: uuid("brand_id").notNull(),
  productId: uuid("product_id").notNull(),
  name: text("name").notNull(),
  targetMarket: text("target_market").notNull(),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  uniqueIndex("uq_campaigns_org_id_id").on(t.orgId, t.id),
  unique().on(t.orgId, t.brandId, t.productId, t.id),
  foreignKey({ columns: [t.orgId, t.brandId], foreignColumns: [brands.orgId, brands.id] }).onDelete("cascade"),
  foreignKey({
    columns: [t.orgId, t.brandId, t.productId],
    foreignColumns: [brandProducts.orgId, brandProducts.brandId, brandProducts.id],
  }).onDelete("cascade"),
]);

export const creativeBatches = pgTable("creative_batches", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  brandId: uuid("brand_id").notNull(),
  productId: uuid("product_id").notNull(),
  treatment: text("treatment").notNull(),
  title: text("title").notNull(),
  headline: text("headline"),
  subline: text("subline"),
  prompt: text("prompt").notNull(),
  look: text("look"),
  verifiedFactIds: jsonb("verified_fact_ids").$type<string[]>().notNull().default([]),
  campaignId: uuid("campaign_id"),
  productionState: text("production_state").notNull().default("validated"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  uniqueIndex("uq_creative_batches_org_id_id").on(t.orgId, t.id),
  foreignKey({
    name: "creative_batches_org_brand_id_fk",
    columns: [t.orgId, t.brandId],
    foreignColumns: [brands.orgId, brands.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "creative_batches_org_product_id_fk",
    columns: [t.orgId, t.productId],
    foreignColumns: [brandProducts.orgId, brandProducts.id],
  }).onDelete("cascade"),
  foreignKey({
    name: "creative_batches_campaign_same_product_fk",
    columns: [t.orgId, t.brandId, t.productId, t.campaignId],
    foreignColumns: [campaigns.orgId, campaigns.brandId, campaigns.productId, campaigns.id],
  }),
]);

export const creatives = pgTable("creatives", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  batchId: uuid("batch_id").notNull(),
  stage: text("stage").notNull().default("draft"),
  treatment: text("treatment").notNull(),
  width: text("width").notNull(),
  height: text("height").notNull(),
  mediaKey: text("media_key"),
  productionState: text("production_state").notNull().default("review_ready"),
  approvalState: text("approval_state").notNull().default("pending"),
  approvalNote: text("approval_note"),
  // The reason chips of a rejection (RejectKind values); empty unless approval_state is rejected.
  rejectKinds: jsonb("reject_kinds").$type<string[]>().notNull().default([]),
  // The plain reason of the last failed render; null unless production_state is failed.
  failureReason: text("failure_reason"),
  qaStatus: text("qa_status").notNull().default("pending"),
  qaDefects: jsonb("qa_defects")
    .$type<Array<{ code: string; severity: string; message: string }>>()
    .notNull()
    .default([]),
  // One refinement round: the revised scene and words of this ad, and the image before the round.
  refinedScene: text("refined_scene"),
  refinedHeadline: text("refined_headline"),
  refinedSubline: text("refined_subline"),
  refinementRound: integer("refinement_round").notNull().default(0),
  previousMediaKey: text("previous_media_key"),
  // On a draft: its number in the brief from 1, and its idea when the brief has ideas. See 0019_drafts_per_brief.sql.
  draftNumber: integer("draft_number"),
  ideaIndex: integer("idea_index"),
  ideaScene: text("idea_scene"),
  ideaHeadline: text("idea_headline"),
  ideaSubline: text("idea_subline"),
  ideaHeadlineCase: text("idea_headline_case").$type<CopyCase>().notNull().default("auto"),
  ideaSublineCase: text("idea_subline_case").$type<CopyCase>().notNull().default("auto"),
  ideaAccentWord: text("idea_accent_word"),
  ideaAccentColour: text("idea_accent_colour"),
  ideaLook: text("idea_look"),
  // On a final only: the draft it was made from, and that draft's refinement round at that moment.
  sourceDraftId: uuid("source_draft_id"),
  sourceRound: integer("source_round"),
  sourceMediaKey: text("source_media_key"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  uniqueIndex("uq_creatives_org_id_id").on(t.orgId, t.id),
  foreignKey({
    name: "creatives_org_batch_id_fk",
    columns: [t.orgId, t.batchId],
    foreignColumns: [creativeBatches.orgId, creativeBatches.id],
  }).onDelete("cascade"),
]);

export const changeRequests = pgTable("change_requests", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  creativeId: uuid("creative_id").notNull(),
  category: text("category").notNull(),
  note: text("note"),
  mediaKey: text("media_key"),
  status: text("status").notNull().default("open"),
  source: text("source").notNull(),
  actor: text("actor").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  resolvedBy: text("resolved_by"),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  foreignKey({ columns: [t.orgId, t.creativeId], foreignColumns: [creatives.orgId, creatives.id] }).onDelete("cascade"),
]);

export const jobs = pgTable("jobs", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  targetId: uuid("target_id").notNull(),
  idempotencyKey: text("idempotency_key").notNull(),
  status: text("status").notNull().default("queued"),
  result: jsonb("result").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const shareLinks = pgTable("share_links", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  batchId: uuid("batch_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  // The token, encrypted with the workspace's KMS envelope, so the link can be copied again. Null for a link
  // made before 0032_share_link_copy.sql.
  tokenEnvelope: jsonb("token_envelope").$type<{
    encryptedKeyB64: string;
    encryptedDataKeyB64: string;
    ivB64: string;
    authTagB64: string;
    keyHint: string;
  }>(),
  label: text("label").notNull(),
  status: text("status").notNull().default("active"),
  canApprove: boolean("can_approve").notNull().default(true),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  foreignKey({
    name: "share_links_org_batch_id_fk",
    columns: [t.orgId, t.batchId],
    foreignColumns: [creativeBatches.orgId, creativeBatches.id],
  }).onDelete("cascade"),
]);

export const exportRequests = pgTable("export_requests", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  scope: text("scope").notNull(),
  batchId: uuid("batch_id"),
  status: text("status").notNull().default("completed"),
  artifactKey: text("artifact_key"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  // Drizzle cannot specify the column list. Migration 0042 clears only batchId, never orgId.
  foreignKey({
    name: "export_requests_org_batch_id_fk",
    columns: [t.orgId, t.batchId],
    foreignColumns: [creativeBatches.orgId, creativeBatches.id],
  }).onDelete("set null"),
]);

export const visualReferences = pgTable("visual_references", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  brandId: uuid("brand_id").notNull(),
  productId: uuid("product_id"),
  kind: text("kind").notNull().default("product_lock"),
  label: text("label").notNull(),
  mediaKey: text("media_key").notNull(),
  contentType: text("content_type").notNull().default("image/png"),
  width: integer("width"),
  height: integer("height"),
  aspectRatio: text("aspect_ratio"),
  status: text("status").notNull().default("pending_upload"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  // Set while the row is deleted and kept for 30 days: see 0017_item_recovery.sql.
  binId: uuid("bin_id"),
}, (t) => [
  foreignKey({
    name: "visual_references_org_brand_id_fk",
    columns: [t.orgId, t.brandId],
    foreignColumns: [brands.orgId, brands.id],
  }).onDelete("cascade"),
  // Drizzle cannot specify the column list. Migration 0042 clears only productId, never orgId.
  foreignKey({
    name: "visual_references_org_product_id_fk",
    columns: [t.orgId, t.productId],
    foreignColumns: [brandProducts.orgId, brandProducts.id],
  }).onDelete("set null"),
]);

export const searchOutbox = pgTable("search_outbox", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  entityType: text("entity_type").notNull(),
  entityId: uuid("entity_id").notNull(),
  operation: text("operation").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
});

/** Belongs to a person, not a workspace: the policy reads app.user_sub. */
export const mfaRecoveryCodes = pgTable(
  "mfa_recovery_codes",
  {
    userSub: text("user_sub").notNull(),
    codeHash: text("code_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userSub, t.codeHash] })],
);

/** One open inbox code per person: the policy reads app.user_sub. */
export const mfaInboxCodes = pgTable("mfa_inbox_codes", {
  userSub: text("user_sub").primaryKey(),
  codeHash: text("code_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  tries: integer("tries").notNull().default(0),
  used: boolean("used").notNull().default(false),
  sends: integer("sends").notNull().default(1),
  windowStart: timestamp("window_start", { withTimezone: true }).defaultNow().notNull(),
});

/** A "This was not me" link, by its hash: the policy reads app.user_sub. */
export const mfaUndoLinks = pgTable(
  "mfa_undo_links",
  {
    userSub: text("user_sub").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.userSub, t.tokenHash] })],
);

/** A device a person proved from their inbox, by the hash of its secret: the policy reads app.user_sub. */
export const trustedDevices = pgTable(
  "trusted_devices",
  {
    userSub: text("user_sub").notNull(),
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.userSub, t.tokenHash] })],
);

/** One row per try of the "lost your phone" form: the policy reads app.recovery_email_hash. */
export const mfaRecoveryAttempts = pgTable("mfa_recovery_attempts", {
  emailHash: text("email_hash").notNull(),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }).defaultNow().notNull(),
});

/** One delete of a brand, a product or an ad. The rows it hides hold its id in bin_id. */
export const deletedItems = pgTable("deleted_items", {
  id: uuid("id").defaultRandom().primaryKey(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  itemId: uuid("item_id").notNull(),
  label: text("label").notNull(),
  deletedBy: text("deleted_by").notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }).defaultNow().notNull(),
});

/** One row per message from Stripe that Papa. has handled. No workspace: the policy reads app.stripe_webhook. */
export const stripeEvents = pgTable("stripe_events", {
  eventId: text("event_id").primaryKey(),
  type: text("type").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
});

/** One row per subscription that started with a free trial. No workspace rule: see 0022_trial_cards.sql. */
export const trialCards = pgTable("trial_cards", {
  subscriptionId: text("subscription_id").primaryKey(),
  cardHash: text("card_hash").notNull(),
  orgId: uuid("org_id").notNull(),
  repeat: boolean("repeat").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

/** An email about the plan that Papa. owes an Owner. See 0029_plan_mail.sql. */
export const planMail = pgTable("plan_mail", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  key: text("key").notNull(),
  facts: jsonb("facts").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  takenAt: timestamp("taken_at", { withTimezone: true }),
  sentAt: timestamp("sent_at", { withTimezone: true }),
});

/** The plan of a workspace as Stripe had it at the last message. See 0020_billing.sql. */
export const orgBilling = pgTable("org_billing", {
  orgId: uuid("org_id")
    .primaryKey()
    .references(() => organisations.id, { onDelete: "cascade" }),
  stripeCustomerId: text("stripe_customer_id").notNull(),
  stripeSubscriptionId: text("stripe_subscription_id").notNull(),
  plan: text("plan").notNull(),
  status: text("status").notNull(),
  extraBrands: integer("extra_brands").notNull().default(0),
  trialEnd: timestamp("trial_end", { withTimezone: true }),
  currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }).notNull(),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  cancelAt: timestamp("cancel_at", { withTimezone: true }),
  // A change that waits for the end of the paid month. All three are set, or none. See 0023_billing_pending.sql.
  pendingPlan: text("pending_plan"),
  pendingExtraBrands: integer("pending_extra_brands"),
  pendingAt: timestamp("pending_at", { withTimezone: true }),
  // When Papa. took the day-3 email of the trial for this workspace. See 0025_trial_mail.sql.
  firstDraftsMailAt: timestamp("first_drafts_mail_at", { withTimezone: true }),
  // The 90 days a read-only workspace is kept, and their two emails. See 0028_read_only_keep.sql.
  readOnlySince: timestamp("read_only_since", { withTimezone: true }),
  readOnlySubscriptionId: text("read_only_subscription_id"),
  readOnlyFirstMailAt: timestamp("read_only_first_mail_at", { withTimezone: true }),
  readOnlyLastMailAt: timestamp("read_only_last_mail_at", { withTimezone: true }),
  readOnlyCheckedAt: timestamp("read_only_checked_at", { withTimezone: true }),
  // The last moment the plan was compared with Stripe. See 0031_plan_check.sql.
  planCheckedAt: timestamp("plan_checked_at", { withTimezone: true }),
  // Stripe's ids of the disputes open on a payment of this workspace. See 0027_dispute.sql.
  openDisputes: text("open_disputes").array().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** A free plan the owner of Papa. gave the workspace by hand. The app only reads it. See 0024_house_plan.sql. */
export const orgHousePlan = pgTable("org_house_plan", {
  orgId: uuid("org_id")
    .primaryKey()
    .references(() => organisations.id, { onDelete: "cascade" }),
  plan: text("plan").notNull(),
  brandLimit: integer("brand_limit"),
  setAt: timestamp("set_at", { withTimezone: true }).defaultNow().notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
});

/** The workspace's customer at Stripe and its last Checkout. It gives no plan. See 0021_billing_setup.sql. */
export const orgBillingSetup = pgTable("org_billing_setup", {
  orgId: uuid("org_id")
    .primaryKey()
    .references(() => organisations.id, { onDelete: "cascade" }),
  stripeCustomerId: text("stripe_customer_id").notNull(),
  checkoutSessionId: text("checkout_session_id"),
  checkoutExpiresAt: timestamp("checkout_expires_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Short-lived, single-use link issued via MCP so an Owner or Admin can add a BYOK key in Settings. See 0044_key_setup_links.sql. */
export const keySetupLinks = pgTable("key_setup_links", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id")
    .notNull()
    .references(() => organisations.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  issuedBySub: text("issued_by_sub").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});
