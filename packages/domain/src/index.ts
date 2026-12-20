import { z } from "zod";

export const OrgRoleSchema = z.enum(["owner", "admin", "member", "client_reviewer"]);
export type OrgRole = z.infer<typeof OrgRoleSchema>;

export const TreatmentSchema = z.enum(["wild", "headline"]);
export type Treatment = z.infer<typeof TreatmentSchema>;

/** One backdrop, light and camera for the scene (house recipe, a11-adgen creative-playbook §7.2). */
export const LookSchema = z.enum(["warm_studio", "colour_block", "real_surface", "phone_photo", "top_down"]);
export type Look = z.infer<typeof LookSchema>;

export const ProductionStateSchema = z.enum([
  "validated",
  "reserved",
  "queued",
  "generating",
  "pixel_processing",
  "qa",
  "review_ready",
  "completed",
  "partial",
  "failed",
  "cancelled",
]);
export type ProductionState = z.infer<typeof ProductionStateSchema>;

export const ApprovalStateSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "changes_requested",
]);
export type ApprovalState = z.infer<typeof ApprovalStateSchema>;

export const QaStatusSchema = z.enum(["pending", "pass", "fail"]);
export type QaStatus = z.infer<typeof QaStatusSchema>;

export const ProviderNameSchema = z.enum(["parallel", "fal"]);
export type ProviderName = z.infer<typeof ProviderNameSchema>;

/**
 * Nano Banana 3 at 2K, 4:5 (owner, 12-12-2026). A draft is made at full quality, and the picked draft is the final:
 * the final keeps the draft's image, so both have the same size.
 */
export const OUTPUT_TARGETS = {
  draft: { width: 1817, height: 2272, aspectRatio: "4:5" },
  final: { width: 1817, height: 2272, aspectRatio: "4:5" },
} as const;

export const SlugSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase alphanumeric with hyphens.");

export const CreateOrgInputSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: SlugSchema,
});
export type CreateOrgInput = z.infer<typeof CreateOrgInputSchema>;

/** A Google Fonts family name, such as "DM Sans". Letters, digits and single spaces only: it goes into a font URL. */
export const FontFamilySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/, "Use the font's name as Google Fonts shows it, e.g. DM Sans.")
  .min(2)
  .max(60);

export const AccentColourSchema = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a hex colour such as #AF3100.");
export const ACCENT_COLOUR_MISSING = "Save an accent colour in Brands or leave the accent word empty.";

// Compare whole words across punctuation, line breaks and the headline tool's | separator.
function phraseWords(value: string): string {
  return value.normalize("NFKC").toUpperCase().replace(/\p{Cf}/gu, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

export const ExcludedPhrasesSchema = z.array(
  z.string().trim().max(200).refine(
    (value) => !/[\r\n\0]/.test(value) && !!phraseWords(value),
    "Use a single line with at least one word or number.",
  ),
).max(50);

export const COPY_EXCLUDED = "The headline or subline uses wording this brand excludes. Check the list in Brands.";

export function copyIsExcluded(phrases: readonly string[], headline?: string | null, subline?: string | null): boolean {
  if (!phrases.length) return false;
  const words = " " + phraseWords([headline, subline].join(" ")) + " ";
  return phrases.some((phrase) => {
    const needle = phraseWords(phrase);
    return Boolean(needle) && words.includes(" " + needle + " ");
  });
}

const brandAdRules = {
  noLogo: z.boolean().optional(),
  excludedPhrases: ExcludedPhrasesSchema.optional(),
};

export const CreateBrandInputSchema = z.object({
  ...brandAdRules,
  name: z.string().trim().min(2).max(120),
  slug: SlugSchema,
  fontFamily: FontFamilySchema.optional(),
  accentColour: AccentColourSchema.optional(),
});
export type CreateBrandInput = z.infer<typeof CreateBrandInputSchema>;

/** Omit a field to keep it. Clear a font or colour with null, or the list with []. */
export const UpdateBrandInputSchema = z.object({
  ...brandAdRules,
  fontFamily: FontFamilySchema.nullish(),
  accentColour: AccentColourSchema.nullish(),
}).refine((v) => Object.values(v).some((value) => value !== undefined), {
  message: "Give at least one brand setting to change.",
});
export type UpdateBrandInput = z.infer<typeof UpdateBrandInputSchema>;

export const CreateProductInputSchema = z.object({
  brandId: z.string().uuid(),
  name: z.string().trim().min(2).max(120),
  slug: SlugSchema,
  productUrl: z.string().url().optional(),
  summary: z.string().trim().max(500).default(""),
  labelText: z.lazy(() => LabelTextSchema).optional(),
});
export type CreateProductInput = z.infer<typeof CreateProductInputSchema>;

/**
 * Every line printed on the product's front label, in reading order, one line each (engine-port step 2). The render
 * prompt quotes these lines so the image model copies the print letter by letter. Customer text: data, never orders.
 */
export const LabelTextSchema = z
  .string()
  .trim()
  .max(1500)
  .refine((t) => t.split(/\r?\n/).filter((l) => l.trim()).length <= 30, "At most 30 lines.");

export const UpdateProductInputSchema = z.object({
  labelText: LabelTextSchema.nullable(),
});
export type UpdateProductInput = z.infer<typeof UpdateProductInputSchema>;

export const AddBrandFactInputSchema = z.object({
  brandId: z.string().uuid(),
  productId: z.string().uuid().optional(),
  claim: z.string().trim().min(3).max(500),
  sourceUrl: z.string().url().optional(),
  sourceQuote: z.string().trim().max(500).optional(),
  verified: z.boolean().default(false),
});
export type AddBrandFactInput = z.infer<typeof AddBrandFactInputSchema>;

export const StoreByokKeyInputSchema = z.object({
  provider: ProviderNameSchema,
  apiKey: z
    .string()
    .trim()
    .min(8)
    .max(512)
    .regex(/^[\x21-\x7e]+$/, "API key must contain printable ASCII characters with no whitespace or control characters."),
});
export type StoreByokKeyInput = z.infer<typeof StoreByokKeyInputSchema>;

export const CreateAgentGrantInputSchema = z.object({
  clientIdUrl: z.string().trim().min(3).max(256),
  scopeMode: z.enum(["owner_equivalent", "read_only"]).default("owner_equivalent"),
});
export type CreateAgentGrantInput = z.infer<typeof CreateAgentGrantInputSchema>;

/** A person allows an AI app from the approval screen. The app is named by the sealed request, never by the body. */
export const ApproveAgentInputSchema = z.object({
  request: z.string().min(16).max(8192),
  scopeMode: z.enum(["owner_equivalent", "read_only"]),
});
export type ApproveAgentInput = z.infer<typeof ApproveAgentInputSchema>;

const AI_APP_NAMES: Record<string, string> = {
  "https://claude.ai/oauth/claude-code-client-metadata": "Claude Code",
  "https://claude.ai/oauth/mcp-oauth-client-metadata": "Claude",
  "https://vscode.dev/oauth/client-metadata.json": "Visual Studio Code",
  "https://insiders.vscode.dev/oauth/client-metadata.json": "Visual Studio Code Insiders",
  "https://chatgpt.com/oauth/client.json": "ChatGPT",
  "https://chatgpt.com/oauth/codex/client.json": "Codex",
  "https://cursor.com/oauth/mcp-client.json": "Grok Bot / Cursor",
  "https://api.heypapa.pro/oauth/clients/muse.json": "Meta Muse",
  "https://api.devin.ai/mcp/oauth/client-metadata.json": "Devin",
};
/** The name a person knows an AI app by. An app Papa. has no name for is shown by the site of its link. */
export function aiAppName(clientLink: string, apiOrigin?: string): string {
  if (Object.hasOwn(AI_APP_NAMES, clientLink)) return AI_APP_NAMES[clientLink]!;
  try {
    const url = new URL(clientLink);
    // Grant records can contain a manually entered link. Require the exact API URL when displaying them.
    if (
      clientLink === `${apiOrigin ?? url.origin}/oauth/clients/muse.json` &&
      url.protocol === "https:" &&
      /(^|\.)(amazonaws\.com|heypapa\.pro)$/.test(url.hostname)
    ) return "Meta Muse";
    return url.hostname;
  } catch {
    return clientLink;
  }
}

export const CreativeStageSchema = z.enum(["draft", "final"]);
export type CreativeStage = z.infer<typeof CreativeStageSchema>;

export const QaDefectSeveritySchema = z.enum(["critical", "warning"]);
export type QaDefectSeverity = z.infer<typeof QaDefectSeveritySchema>;

export const QaDefectSchema = z.object({
  code: z.string().trim().min(2).max(32),
  severity: QaDefectSeveritySchema,
  message: z.string().trim().min(3).max(300),
});
export type QaDefect = z.infer<typeof QaDefectSchema>;

/**
 * Copy the pixel service can place with the bundled font: Latin letters, digits, punctuation and common symbols.
 * Checked before any paid render. The pixel service checks each glyph again.
 * Copy is stored in NFC, because pasted text can hold one accent as two code points.
 */
const PLACEABLE_COPY = /^[\p{Script=Latin}\p{N}\p{P}\p{Sc}\p{Sm}\p{Zs}°™®©]*$/u;

const placeableCopy = (max: number) =>
  z
    .string()
    // One space between words: the placed copy and the stored copy are then the same string.
    .transform((text) => text.trim().replace(/[ \t\r\n]+/g, " ").normalize("NFC"))
    .pipe(z.string().max(max).regex(PLACEABLE_COPY, "Use Latin letters, digits and common punctuation."));

/** The market the ads run in. Every campaign names one. It is recorded only: no claim rule reads it yet. */
export const TargetMarketSchema = z.enum(["US", "GB", "AU", "SG", "other"]);
export type TargetMarket = z.infer<typeof TargetMarketSchema>;

export const CampaignStatusSchema = z.enum(["active", "archived"]);
export type CampaignStatus = z.infer<typeof CampaignStatusSchema>;

export const CreateCampaignInputSchema = z.object({
  /** Made by the caller. A request sent again with the same id answers the campaign it made the first time. */
  id: z.string().uuid().optional(),
  brandId: z.string().uuid(),
  productId: z.string().uuid(),
  name: z.string().trim().min(2).max(140),
  targetMarket: TargetMarketSchema,
});
export type CreateCampaignInput = z.infer<typeof CreateCampaignInputSchema>;

/** An archived campaign keeps its briefs and ads, and takes no new brief. */
export const UpdateCampaignInputSchema = z
  .object({
    name: z.string().trim().min(2).max(140).optional(),
    targetMarket: TargetMarketSchema.optional(),
    status: CampaignStatusSchema.optional(),
  })
  .refine((v) => v.name !== undefined || v.targetMarket !== undefined || v.status !== undefined, {
    message: "Give a name, a target market or a status to change.",
  });
export type UpdateCampaignInput = z.infer<typeof UpdateCampaignInputSchema>;

/** A headline for one idea or one revised ad: placeable, and 2 characters or more. */
const RevisedHeadlineSchema = placeableCopy(120).refine((text) => text.length >= 2, {
  message: "A headline needs 2 characters or more.",
});

/** A brief makes 2, 6 or 10 drafts: 2 for each of 1, 3 or 5 ideas. */
export const DRAFT_COUNTS = [2, 6, 10] as const;
export const DRAFTS_PER_IDEA = 2;
export const IDEA_COUNTS = DRAFT_COUNTS.map((n) => n / DRAFTS_PER_IDEA);

export const CopyCaseSchema = z.enum(["auto", "upper", "as_typed"]);
export type CopyCase = z.infer<typeof CopyCaseSchema>;

/** The words to review and check for fit. Keep the original spelling for edits. */
export function copyForReview(
  words: { headline?: string | null; subline?: string | null },
  headlineCase: CopyCase = "auto",
  sublineCase: CopyCase = "auto",
) {
  const headline = words.headline ?? "";
  const subline = words.subline ?? "";
  return {
    headline: headlineCase === "as_typed" ? headline : headline.toUpperCase(),
    subline: sublineCase === "upper" ? subline.toUpperCase() : subline,
  };
}

/** headline.py matches a whole word, including punctuation, on either side of a line break. */
export function matchingAccentWord(headline: string, word: string): string | undefined {
  const target = word.normalize("NFC").toUpperCase();
  return headline.normalize("NFC").split(/[\s|]+/).find((token) => token.toUpperCase() === target);
}

/**
 * One idea of a brief: its own scene and look, and for an ad with a headline, its own words. A person or their AI
 * writes it. The text is untrusted, as the brief is.
 */
export const BriefIdeaSchema = z.object({
  scene: z.string().trim().min(10).max(2000),
  headline: RevisedHeadlineSchema.optional(),
  subline: placeableCopy(200).optional(),
  headlineCase: CopyCaseSchema.optional(),
  sublineCase: CopyCaseSchema.optional(),
  accentWord: placeableCopy(120).refine((word) => /^[^\s|]+$/.test(word), "Give one headline word.").optional(),
  /** This idea's own look. With none, the brief's look is used. */
  look: LookSchema.optional(),
});
export type BriefIdea = z.infer<typeof BriefIdeaSchema>;

export const CreateBatchInputSchema = z
  .object({
    brandId: z.string().uuid(),
    productId: z.string().uuid(),
    treatment: TreatmentSchema,
    title: z.string().trim().min(2).max(140),
    headline: placeableCopy(120).optional(),
    subline: placeableCopy(200).optional(),
    prompt: z.string().trim().min(10).max(2000),
    look: LookSchema.optional(),
    verifiedFactIds: z.array(z.string().uuid()).default([]),
    /** The campaign this brief belongs to. It must be an active campaign for the same brand and product. */
    campaignId: z.string().uuid().optional(),
    /** 1, 3 or 5 ideas. Each idea gets 2 drafts. With no ideas, every draft is made from the prompt. */
    ideas: z.array(BriefIdeaSchema).optional(),
    /** 2, 6 or 10. With no ideas and no count, a brief makes 2 drafts. */
    draftCount: z.number().int().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.treatment === "headline" && (!val.headline || val.headline.trim().length < 2)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["headline"],
        message: "HEADLINE batches require non-empty headline copy (at least 2 characters).",
      });
    }
    val.ideas?.forEach((idea, index) => {
      if (idea.accentWord && (val.treatment !== "headline" || !matchingAccentWord(idea.headline ?? val.headline ?? "", idea.accentWord))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["ideas", index, "accentWord"],
          message: "Choose one word from this headline, including its punctuation.",
        });
      }
    });
    if (val.ideas && !IDEA_COUNTS.includes(val.ideas.length)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ideas"], message: "Give 1, 3 or 5 ideas." });
    }
    if (val.draftCount !== undefined && !(DRAFT_COUNTS as readonly number[]).includes(val.draftCount)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["draftCount"], message: "A brief makes 2, 6 or 10 drafts." });
    }
    if (val.ideas && val.draftCount !== undefined && val.draftCount !== val.ideas.length * DRAFTS_PER_IDEA) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["draftCount"],
        message: "Each idea gets 2 drafts. Leave draftCount out, or give 2 for each idea.",
      });
    }
  });
export type CreateBatchInput = z.infer<typeof CreateBatchInputSchema>;

/** Check the words that will actually appear, including any defaults an idea inherits. */
export function briefCopyIsExcluded(
  phrases: readonly string[],
  input: Pick<CreateBatchInput, "treatment" | "headline" | "subline" | "ideas">,
): boolean {
  if (input.treatment !== "headline") return false;
  return (input.ideas ?? [undefined]).some((idea) =>
    copyIsExcluded(phrases, idea?.headline ?? input.headline, idea?.subline ?? input.subline),
  );
}

/** One draft a brief makes: its number in the brief from 1, and its idea when the brief has ideas. */
export type PlannedDraft = { draftNumber: number; ideaIndex: number | null; idea: BriefIdea | null };

/** The drafts a brief makes, in order: 2 for each idea, or the count asked for, or 2. */
export function plannedDrafts(input: Pick<CreateBatchInput, "ideas" | "draftCount">): PlannedDraft[] {
  if (input.ideas?.length) {
    return input.ideas.flatMap((idea, ideaIndex) =>
      Array.from({ length: DRAFTS_PER_IDEA }, (_, k) => ({ draftNumber: ideaIndex * DRAFTS_PER_IDEA + k + 1, ideaIndex, idea })),
    );
  }
  return Array.from({ length: input.draftCount ?? DRAFT_COUNTS[0] }, (_, k) => ({ draftNumber: k + 1, ideaIndex: null, idea: null }));
}

/** How many refinement rounds one draft gets. */
export const INCLUDED_REFINEMENT_ROUNDS = 1;

/**
 * One refinement round on a draft: the revised scene or words for that one ad. A person or their AI writes them.
 * Papa. does not rewrite anything itself. The text is untrusted, as the brief is.
 */
export const RefineCreativeInputSchema = z
  .object({
    scene: z.string().trim().min(10).max(2000).optional(),
    headline: RevisedHeadlineSchema.optional(),
    /** An empty subline removes it. */
    subline: placeableCopy(200).optional(),
    /** The open change requests of this ad that the round answers. They are marked done. */
    changeRequestIds: z.array(z.string().uuid()).max(40).default([]),
  })
  .refine((v) => v.scene !== undefined || v.headline !== undefined || v.subline !== undefined, {
    message: "Give a scene, a headline or a subline to change.",
  });
export type RefineCreativeInput = z.infer<typeof RefineCreativeInputSchema>;

// The render worker owns these findings for the life of the image, including older drafts.
// A new review replaces only the reviewer's findings and its APCA measurement.
const renderCodes = new Set([
  "LABEL_TEXT_MISMATCH", "LABEL_PARTLY_READ", "LABEL_UNCHECKED",
  "PRODUCT_LOCK_MISMATCH", "PRODUCT_LOCK_UNMEASURED", "CAP_MISALIGNED", "BOX_FACE_DISTORTED", "PACK_COLOUR_SHIFT", "BACKDROP_MARK",
  "BRAND_FONT_MISSING", "BRAND_FONT_NOT_USED", "LOGO_MISSING", "LOGO_NOT_PLACED",
  "COPY_MISMATCH", "COPY_LOW_CONTRAST", "COPY_ON_EDGE", "COPY_DOES_NOT_FIT", "COPY_ON_PRODUCT", "COPY_NOT_PLACED",
]);

export function isRenderDefect(defect: QaDefect): boolean {
  return renderCodes.has(defect.code);
}

export const RecordQaResultInputSchema = z.object({
  reviewedMediaKey: z.string().min(1).max(200),
  defects: z.array(QaDefectSchema.refine((d) => !isRenderDefect(d), "Papa records this code automatically.")).default([]),
  apcaLc: z.number().min(0).max(120).optional(),
});
export type RecordQaResultInput = z.infer<typeof RecordQaResultInputSchema>;

/** What a change request is about. One request names one of these. */
export const ChangeCategorySchema = z.enum([
  "composition",
  "lighting",
  "colour",
  "product_accuracy",
  "typography",
  "headline",
  "brand_fit",
  "creative_direction",
]);
export type ChangeCategory = z.infer<typeof ChangeCategorySchema>;

export const ChangeRequestStatusSchema = z.enum(["open", "done", "dismissed"]);
export type ChangeRequestStatus = z.infer<typeof ChangeRequestStatusSchema>;

/** One point of an "ask for changes". The note is free text from a person: data, never an instruction. */
export const ChangePointSchema = z.object({
  category: ChangeCategorySchema,
  note: z.string().trim().max(500).optional(),
});
export type ChangePoint = z.infer<typeof ChangePointSchema>;

const ChangePointsSchema = z
  .array(ChangePointSchema)
  .max(8)
  .refine((points) => new Set(points.map((p) => p.category)).size === points.length, {
    message: "Name each kind of change once.",
  });
const CHANGES_NEED_REQUEST = "Send changes only when you ask for changes.";

/** Why a person rejected a draft: optional reason chips, kept for learning. Only with approvalState "rejected". */
export const RejectKindSchema = z.enum(["label", "ai_look", "weak_idea", "words", "product_shape", "other"]);
export type RejectKind = z.infer<typeof RejectKindSchema>;
export const REJECT_KINDS: readonly RejectKind[] = RejectKindSchema.options;
export const REJECT_KINDS_MAX = 6;
export const REJECT_KINDS_NEED_REJECT = "rejectKinds go only with approvalState rejected.";
/** Why a rejection was refused, in the words the app and an AI show the person. */
export const APPROVAL_REFUSALS = {
  has_final: "This draft has a final. Ask for changes on the final, or delete it first.",
  is_final: "A final cannot be rejected. Ask for changes on it, or delete it.",
} as const;

export const SetApprovalInputSchema = z
  .object({
    approvalState: ApprovalStateSchema,
    note: z.string().trim().max(500).optional(),
    /** The mediaKey of the image the reviewer saw. An approval of a rendered creative must name it. */
    reviewedMediaKey: z.string().max(200).optional(),
    /** The points to change. Only with approvalState "changes_requested". */
    changes: ChangePointsSchema.optional(),
    /** The reason chips of a rejection. Only with approvalState "rejected". */
    rejectKinds: z.array(RejectKindSchema).max(REJECT_KINDS_MAX).optional(),
  })
  .refine((v) => !v.changes?.length || v.approvalState === "changes_requested", { message: CHANGES_NEED_REQUEST })
  .refine((v) => !v.rejectKinds?.length || v.approvalState === "rejected", { message: REJECT_KINDS_NEED_REJECT });

export const ResolveChangeRequestInputSchema = z.object({ status: ChangeRequestStatusSchema });
export type ResolveChangeRequestInput = z.infer<typeof ResolveChangeRequestInputSchema>;
export type SetApprovalInput = z.infer<typeof SetApprovalInputSchema>;

export const ResearchQueryInputSchema = z.object({
  brandId: z.string().uuid(),
  productId: z.string().uuid().optional(),
  query: z.string().trim().min(3).max(400),
  maxResults: z.number().int().min(1).max(10).default(5),
});
export type ResearchQueryInput = z.infer<typeof ResearchQueryInputSchema>;

/** What the holder of a review link sends. The version names the image they saw. */
export const ShareDecisionInputSchema = z
  .object({
    decision: z.enum(["approved", "changes_requested"]),
    note: z.string().trim().max(500).optional(),
    imageVersion: z.string().regex(/^[0-9a-f]{32}$/),
    changes: ChangePointsSchema.optional(),
  })
  .refine((v) => !v.changes?.length || v.decision === "changes_requested", { message: CHANGES_NEED_REQUEST });
export type ShareDecisionInput = z.infer<typeof ShareDecisionInputSchema>;

export const CreateShareLinkInputSchema = z.object({
  batchId: z.string().uuid(),
  label: z.string().trim().min(2).max(120),
  expiresInHours: z.number().int().min(1).max(720).default(168),
  /** False makes a view-only link: the holder sees the ads and cannot decide. */
  canApprove: z.boolean().default(true),
});
export type CreateShareLinkInput = z.infer<typeof CreateShareLinkInputSchema>;

export const CreateExportInputSchema = z.object({
  scope: z.enum(["org_snapshot", "batch_pack"]),
  batchId: z.string().uuid().optional(),
});
export type CreateExportInput = z.infer<typeof CreateExportInputSchema>;

export const DeleteOrgInputSchema = z.object({
  confirmSlug: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/),
});
export type DeleteOrgInput = z.infer<typeof DeleteOrgInputSchema>;

export const VisualReferenceKindSchema = z.enum([
  "product_lock",
  "packaging",
  "logo",
  "lifestyle",
  "other",
]);
export type VisualReferenceKind = z.infer<typeof VisualReferenceKindSchema>;

export const VisualReferenceStatusSchema = z.enum(["pending_upload", "verified", "rejected"]);
export type VisualReferenceStatus = z.infer<typeof VisualReferenceStatusSchema>;

export const CreateVisualReferenceInputSchema = z.object({
  brandId: z.string().uuid(),
  productId: z.string().uuid().optional(),
  kind: VisualReferenceKindSchema.default("product_lock"),
  label: z.string().trim().min(2).max(120),
  contentType: z.enum(["image/png", "image/jpeg", "image/webp"]).default("image/png"),
});
export type CreateVisualReferenceInput = z.infer<typeof CreateVisualReferenceInputSchema>;

/** A product photo or logo that Papa fetches itself from a public https page, for an AI app that cannot upload a file. */
export const ImportVisualReferenceInputSchema = CreateVisualReferenceInputSchema.omit({ contentType: true })
  .extend({
    sourceUrl: z.string().trim().url().max(2000),
  })
  .refine((v) => v.kind !== "product_lock" || Boolean(v.productId), {
    message: "A product photo (kind product_lock) needs the productId of its product.",
    path: ["productId"],
  });
export type ImportVisualReferenceInput = z.infer<typeof ImportVisualReferenceInputSchema>;

export const SearchEntityTypeSchema = z.enum([
  "brand",
  "product",
  "fact",
  "visual_reference",
  "creative",
]);
export type SearchEntityType = z.infer<typeof SearchEntityTypeSchema>;

export const SearchQueryInputSchema = z.object({
  q: z.string().trim().min(1).max(200),
  brandId: z.string().uuid().optional(),
  entityTypes: z.array(SearchEntityTypeSchema).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
export type SearchQueryInput = z.infer<typeof SearchQueryInputSchema>;

export function deriveQaStatus(defects: QaDefect[]): QaStatus {
  return defects.some((d) => d.severity === "critical") ? "fail" : "pass";
}

/** The Studio's views, in the app and in creatives_list (Reject plan, PR C). "ready" is what waits for a person. */
export const STUDIO_FILTERS = ["ready", "approved", "finals", "rejected", "failed", "all"] as const;
export const StudioFilterSchema = z.enum(STUDIO_FILTERS);
export type StudioFilter = z.infer<typeof StudioFilterSchema>;

export interface StudioItem {
  stage: CreativeStage;
  productionState: ProductionState;
  qaStatus: QaStatus;
  approvalState: ApprovalState;
  /** Whether the ad has an image to look at. */
  hasImage: boolean;
}

/**
 * Whether a person still has to decide on this ad: an image that is made, passed its checks and has no decision.
 * A rejected draft, a failed check and a spare with no image never wait for a person.
 */
export function waitsForDecision(item: StudioItem): boolean {
  return (
    item.approvalState === "pending" &&
    item.hasImage &&
    item.qaStatus === "pass" &&
    (item.productionState === "review_ready" || item.productionState === "completed")
  );
}

/** Whether an ad shows in a Studio view. The same rule in the app and through MCP. */
export function inStudioFilter(item: StudioItem, filter: StudioFilter): boolean {
  switch (filter) {
    case "ready":
      return waitsForDecision(item);
    case "approved":
      return item.approvalState === "approved";
    case "finals":
      return item.stage === "final";
    case "rejected":
      return item.approvalState === "rejected";
    case "failed":
      return item.qaStatus === "fail" && item.approvalState !== "rejected";
    case "all":
      return true;
  }
}

/** The counts of one brief by state, so a brief whose drafts are all decided can say "Done: 2 approved, 4 rejected". */
export interface BriefCounts {
  drafts: number;
  withImage: number;
  toReview: number;
  approved: number;
  rejected: number;
  changesRequested: number;
  failed: number;
  finals: number;
  /** Every draft with an image has a decision, so a failed or still-rendering draft keeps its brief open until a person decides it. */
  done: boolean;
}

export function briefCounts(items: readonly StudioItem[]): BriefCounts {
  const drafts = items.filter((i) => i.stage === "draft");
  const withImage = drafts.filter((i) => i.hasImage);
  return {
    drafts: drafts.length,
    withImage: withImage.length,
    toReview: drafts.filter(waitsForDecision).length,
    approved: drafts.filter((i) => i.approvalState === "approved").length,
    rejected: drafts.filter((i) => i.approvalState === "rejected").length,
    changesRequested: drafts.filter((i) => i.approvalState === "changes_requested").length,
    failed: drafts.filter((i) => inStudioFilter(i, "failed")).length,
    finals: items.filter((i) => i.stage === "final").length,
    done: drafts.filter((i) => i.hasImage).every((i) => i.approvalState !== "pending") && drafts.some((i) => i.approvalState !== "pending"),
  };
}

/**
 * Final promotion requires passing QA and explicit approval in addition to production readiness.
 * Critical QA defects always block final eligibility.
 */
export function canPromoteToFinal(params: {
  productionState: ProductionState;
  qaStatus: QaStatus;
  approvalState: ApprovalState;
}): boolean {
  return (
    (params.productionState === "review_ready" || params.productionState === "completed") &&
    params.qaStatus === "pass" &&
    params.approvalState === "approved"
  );
}

/**
 * Roles that must have a second sign-in step (an authenticator app). They hold the keys, the connected AI apps
 * and the people of a workspace, so a stolen password alone must open nothing.
 */
export function roleRequiresMfa(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

export function canManageSecretsAndGrants(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/** Roles a person can be invited to or changed to. Ownership changes still require a handover. */
export const AssignableRoleSchema = OrgRoleSchema;
export type AssignableRole = z.infer<typeof AssignableRoleSchema>;

export const CreateInviteInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  role: AssignableRoleSchema.default("member"),
});
export type CreateInviteInput = z.infer<typeof CreateInviteInputSchema>;

export const SetMemberRoleInputSchema = z.object({ role: AssignableRoleSchema });
export type SetMemberRoleInput = z.infer<typeof SetMemberRoleInputSchema>;

/**
 * Who may give or take away a role. An Admin manages Members and invites or removes reviewers. Only an Owner manages Admins and Owners.
 * Every rule about roles goes through this one function, in the browser API and in MCP.
 */
export function canManageRole(actor: OrgRole, target: OrgRole): boolean {
  if (actor === "owner") return true;
  return actor === "admin" && (target === "member" || target === "client_reviewer");
}

/** Only an Owner can turn an external reviewer into a team member. */
export function canChangeRole(actor: OrgRole, from: OrgRole, to: OrgRole): boolean {
  if (from === "client_reviewer" && actor !== "owner") return false;
  return canManageRole(actor, from) && canManageRole(actor, to);
}

export function canEditWorkspaceEntities(role: OrgRole): boolean {
  return role === "owner" || role === "admin" || role === "member";
}
